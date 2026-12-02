import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { Plur, _setCachedReranker, _resetRerankerCache, resetRerankerStatus, rerankerStatus } from '@plur-ai/core'
import type { RerankerAdapter } from '@plur-ai/core'
import { getToolDefinitions, composeHints, _resetSessionTelemetry } from '../src/tools.js'

describe('MCP tools', () => {
  let plur: Plur
  let dir: string
  let tools: ReturnType<typeof getToolDefinitions>

  // #469: the first hybrid recall in a fresh process pays the cold ONNX
  // embedder load synchronously (learn() embeds in the background, so it
  // doesn't count as a warm-up) — on CI runners that alone can blow vitest's
  // 5s default and fail whichever recall-shaped test runs first. Warm the
  // query-embedding path once, with a hook timeout sized for a cold cache,
  // so individual tests measure logic, not model load.
  beforeAll(async () => {
    const warmDir = mkdtempSync(join(tmpdir(), 'plur-mcp-warm-'))
    try {
      const warm = new Plur({ path: warmDir })
      await warm.learn('embedder warm-up', { scope: 'global' })
      await warm.recallHybrid('embedder warm-up')
    } finally {
      rmSync(warmDir, { recursive: true, force: true })
    }
  }, 120_000)

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'plur-mcp-'))
    plur = new Plur({ path: dir })
    tools = getToolDefinitions('full')
  })
  afterEach(() => { rmSync(dir, { recursive: true }) })

  const callTool = async (name: string, args: Record<string, unknown> = {}) => {
    const tool = tools.find(t => t.name === name)
    if (!tool) throw new Error(`Unknown tool: ${name}`)
    return tool.handler(args, plur)
  }

  it('defines all PLUR tools', () => {
    const names = tools.map(t => t.name)
    expect(names).toContain('plur_learn')
    expect(names).toContain('plur_recall')
    expect(names).toContain('plur_inject')
    expect(names).toContain('plur_feedback')
    expect(names).toContain('plur_forget')
    expect(names).toContain('plur_capture')
    expect(names).toContain('plur_timeline')
    expect(names).toContain('plur_ingest')
    expect(names).toContain('plur_packs_install')
    expect(names).toContain('plur_packs_list')
    expect(names).toContain('plur_status')
  })

  it('plur_learn creates an engram', async () => {
    const result = await callTool('plur_learn', { statement: 'Test learning', scope: 'global' }) as any
    expect(result.id).toMatch(/^ENG-/)
    expect(result.statement).toBe('Test learning')
  })

  describe('plur_learn_batch', () => {
    it('is registered as a tool', () => {
      expect(tools.map(t => t.name)).toContain('plur_learn_batch')
    })

    it('writes an array of engrams and returns an id per input', async () => {
      // Distinct, unrelated facts. We assert on persistence rather than the
      // exact ADD/NOOP split, since the dedup decision depends on whether an
      // LLM/embeddings are available in the test environment.
      const result = await callTool('plur_learn_batch', {
        engrams: [
          { statement: 'The office WiFi password rotates every quarter', scope: 'global' },
          { statement: 'Invoices are sent on the first Monday of the month', scope: 'global' },
          { statement: 'The staging database is wiped every Friday night', scope: 'global' },
        ],
      }) as any
      expect(result.ids).toHaveLength(3)
      expect(result.ids.every((id: string) => /^ENG-/.test(id))).toBe(true)
      expect(result.stats.failed).toBe(0)
      expect(result.failures).toBeUndefined() // omitted when there are none
      // every returned id is actually persisted
      for (const id of result.ids) expect(await plur.getById(id)).toBeTruthy()
    })

    it('dedupes a duplicate within the same batch (REINFORCE by default in MCP, overhaul D8)', async () => {
      const result = await callTool('plur_learn_batch', {
        engrams: [
          { statement: 'Deploy uses git pull then restart', scope: 'global' },
          { statement: 'Deploy uses git pull then restart', scope: 'global' },
        ],
      }) as any
      expect(result.stats.added).toBe(1)
      expect(result.stats.reinforced).toBe(1)
      const dup = result.results.find((r: any) => r.decision === 'REINFORCE')
      expect(dup.id).toBe(result.results[0].id)
    })

    it('returns an empty result for an empty array without throwing', async () => {
      const result = await callTool('plur_learn_batch', { engrams: [] }) as any
      expect(result.ids).toEqual([])
      expect(result.warning).toMatch(/No engrams/)
    })

    it('aligns ids to inputs with null in the failed slot, through the MCP handler (#281)', async () => {
      // The core learnBatch partial-failure path is covered in core/test/batch.test.ts.
      // This exercises the MCP GLUE that the core test cannot reach: the handler
      // rebuilds `ids` 1:1 with the input array from each result's input_index. A
      // COMPACTED results array (failed item absent) must NOT shift ids left — the
      // failed slot must be null. Stub learnBatch so the failure is deterministic.
      const original = plur.learnBatch.bind(plur)
      ;(plur as any).learnBatch = async () => ({
        results: [
          { input_index: 0, engram: { id: 'ENG-2026-0101-001', statement: 'good one', scope: 'global', type: 'behavioral' }, decision: 'ADD' },
          { input_index: 2, engram: { id: 'ENG-2026-0101-003', statement: 'good two', scope: 'global', type: 'behavioral' }, decision: 'ADD' },
        ],
        stats: { added: 2, updated: 0, merged: 0, noops: 0, failed: 1 },
        failures: [{ index: 1, statement: 'this one fails', error: 'simulated write failure' }],
      })
      try {
        const result = await callTool('plur_learn_batch', {
          engrams: [
            { statement: 'good one', scope: 'global' },
            { statement: 'this one fails', scope: 'global' },
            { statement: 'good two', scope: 'global' },
          ],
        }) as any
        // 1:1 with input (length 3, not compacted to 2); failed middle slot is null.
        expect(result.ids).toEqual(['ENG-2026-0101-001', null, 'ENG-2026-0101-003'])
        expect(result.stats.failed).toBe(1)
        expect(result.failures).toHaveLength(1)
        expect(result.failures[0].index).toBe(1)
      } finally {
        ;(plur as any).learnBatch = original
      }
    })
  })

  // #347 — temporal validity params on the write path.
  describe('plur_learn temporal validity (#347)', () => {
    it('accepts explicit valid_until and echoes it back', async () => {
      const result = await callTool('plur_learn', {
        statement: 'Conference discount code is CONF20',
        scope: 'global',
        valid_until: '2099-12-31',
      }) as any
      expect(result.valid_until).toBe('2099-12-31')
      const stored = await plur.getById(result.id)
      expect(stored?.temporal?.valid_until).toBe('2099-12-31')
    })

    it('accepts explicit valid_from and echoes it back', async () => {
      const result = await callTool('plur_learn', {
        statement: 'New pricing takes effect next fiscal year',
        scope: 'global',
        valid_from: '2099-01-01',
      }) as any
      expect(result.valid_from).toBe('2099-01-01')
    })

    it('echoes an auto-extracted expiry date with a confirmation note', async () => {
      const result = await callTool('plur_learn', {
        statement: 'Enterprise offer REV.002, valid until 31 May 2026',
        scope: 'global',
      }) as any
      expect(result.valid_until).toBe('2026-05-31')
      expect(result.expiry_note).toContain('2026-05-31')
      expect(result.expiry_note).toContain('valid_until')
    })

    it('does not add an expiry note for explicit params', async () => {
      const result = await callTool('plur_learn', {
        statement: 'Plain fact with no dates',
        scope: 'global',
        valid_until: '2099-12-31',
      }) as any
      expect(result.expiry_note).toBeUndefined()
    })
  })

  // #296 — team knowledge silently defaulting to 'global'. When a team store is
  // configured and no scope is passed, surface a hint at the moment of the write.
  describe('scope hint when a team store is configured (#296)', () => {
    beforeEach(() => {
      plur.addStore('', 'group:acme/engineering', { url: 'https://plur.example.com', token: 'tok' })
    })

    it('hints to use the team scope when scope is omitted and engram lands at a personal scope', async () => {
      const result = await callTool('plur_learn', { statement: 'We use trunk-based development' }) as any
      // 0.10.0 (#353): un-scoped writes default to "global" (reverted). The hint
      // must still fire on a personal landing scope (global is personal-family)
      // when a team store exists — the scope_hint now keys off isSharedScope.
      expect(result.scope).toBe('global')
      expect(result.scope_hint).toBeDefined()
      expect(result.scope_hint).toContain('group:acme/engineering')
    })

    it('hints on a user:* personal landing scope (proves isSharedScope swap, #353)', async () => {
      // A user:alice scope is personal-family (not shared). Drive the engram to
      // land there WITHOUT an explicit args.scope by setting a session default,
      // so explicitScope is false and the hint must fire (the old hardcoded
      // {local,global} set would have stayed silent on user:alice).
      // Decision E7 (2026-09-26): an id-less write takes a session default only
      // when exactly ONE session is open, so the default comes from a session.
      _resetSessionTelemetry()
      await callTool('plur_session_start', { task: 'tabs', default_scope: 'user:alice' })
      try {
        const result = await callTool('plur_learn', { statement: 'team prefers tabs over spaces' }) as any
        expect(result.scope).toBe('user:alice')
        expect(result.scope_hint).toBeDefined()
        expect(result.scope_hint).toContain('group:acme/engineering')
      } finally {
        plur.setSessionScope(null)
        _resetSessionTelemetry()
      }
    })

    it('no hint when an explicit scope is passed', async () => {
      const result = await callTool('plur_learn', {
        statement: 'We use trunk-based development', scope: 'group:acme/engineering',
      }) as any
      expect(result.scope_hint).toBeUndefined()
    })

    it('no hint when the explicit scope is global on purpose', async () => {
      const result = await callTool('plur_learn', { statement: 'TS enums are slow', scope: 'global' }) as any
      expect(result.scope_hint).toBeUndefined()
    })
  })

  // LOW-22 (#353): the ONLY combo where wasRouted suppresses the hint — an
  // un-scoped write that AUTO-ROUTES (Stage 3b) to a PERSONAL landing scope while
  // a writable team store IS configured. Without the wasRouted-silence branch the
  // hint would fire (personal landing + team store); with it, the routing decision
  // already explained the scope, so the hint must stay silent.
  describe('scope hint is suppressed after a Stage-3b auto-route to a personal scope (LOW-22)', () => {
    let routedDir: string
    let routedPlur: Plur
    const routedCall = async (name: string, args: Record<string, unknown> = {}) => {
      const tool = tools.find(t => t.name === name)!
      return tool.handler(args, routedPlur)
    }

    beforeEach(() => {
      routedDir = mkdtempSync(join(tmpdir(), 'plur-mcp-routed-'))
      // Two stores:
      //  (1) a writable LOCAL store at scope:"global" (PERSONAL family) whose
      //      covers confidently match the statement → auto-route lands at global
      //      and stamps _routed, so wasRouted=true.
      //  (2) a writable REMOTE team store so getWritableRemoteScopes() is non-empty
      //      — i.e. the hint WOULD fire if wasRouted were not honored.
      const globalPath = join(routedDir, 'global.yaml')
      writeFileSync(join(routedDir, 'config.yaml'),
        `index: false\n` +
        `stores:\n` +
        `  - path: ${globalPath}\n` +
        `    scope: global\n` +
        `    description: Personal global\n` +
        `    covers: ['plur.*', 'embeddings', 'core']\n` +
        `  - url: https://plur.example.com\n` +
        `    token: tok\n` +
        `    scope: group:acme/engineering\n` +
        `    shared: true\n` +
        `    readonly: false\n`,
      )
      routedPlur = new Plur({ path: routedDir })
    })
    afterEach(() => { rmSync(routedDir, { recursive: true, force: true }) })

    it('auto-routes to global, stamps routed, and SUPPRESSES the scope_hint', async () => {
      // No scope passed; domain-prefix + tag + keyword hits clear the threshold.
      const result = await routedCall('plur_learn', {
        statement: 'the embeddings index for the core engine',
        domain: 'plur.core.embeddings',
        tags: ['embeddings'],
      }) as any
      // Landed at the personal (global) scope via auto-route...
      expect(result.scope).toBe('global')
      expect(result.routed).toBeDefined()
      expect(result.routed.scope).toBe('global')
      // ...and the hint is SILENT even though a team store is configured
      // (wasRouted-silence — the only combo that suppresses).
      expect(result.scope_hint).toBeUndefined()
    })

    it('control: the SAME personal landing WITHOUT a route DOES fire the hint', async () => {
      // No covers match → no auto-route → wasRouted=false → hint fires (proves the
      // suppression above is the wasRouted branch, not the team store being absent).
      const result = await routedCall('plur_learn', {
        statement: 'an unrelated note that matches no covers at all',
      }) as any
      expect(result.scope).toBe('global')
      expect(result.routed).toBeUndefined()
      expect(result.scope_hint).toBeDefined()
      expect(result.scope_hint).toContain('group:acme/engineering')
    })
  })

  it('plur_learn does NOT hint on a personal install (no team store configured)', async () => {
    const result = await callTool('plur_learn', { statement: 'Personal note' }) as any
    // 0.10.0 (#353): un-scoped writes default to "global"; with no team store
    // there is nowhere to route to, so the hint stays silent.
    expect(result.scope).toBe('global')
    expect(result.scope_hint).toBeUndefined()
  })

  // #671 — missing-domain nudge. An engram with no `domain` cannot auto-route
  // (the domain-prefix channel is the only signal that reliably clears the
  // auto-route threshold), so surface that at write time — but only when a
  // covers-declaring scope exists to route against.
  describe('domain hint when covers-declaring scopes exist (#671)', () => {
    let coversDir: string
    let coversPlur: Plur
    const coversCall = async (name: string, args: Record<string, unknown> = {}) => {
      const tool = tools.find(t => t.name === name)!
      return tool.handler(args, coversPlur)
    }

    beforeEach(() => {
      coversDir = mkdtempSync(join(tmpdir(), 'plur-mcp-covers-'))
      // A shared store WITH covers that deliberately do NOT match the test
      // statements — so nothing auto-routes and the missing domain is the
      // reason routing could not happen.
      const teamPath = join(coversDir, 'team.yaml')
      writeFileSync(join(coversDir, 'config.yaml'),
        `index: false\n` +
        `stores:\n` +
        `  - path: ${teamPath}\n` +
        `    scope: group:acme/engineering\n` +
        `    shared: true\n` +
        `    description: Acme engineering team store\n` +
        `    covers: ['acme.engineering', 'kubernetes', 'terraform']\n` +
        `  - path: ${join(coversDir, 'mine.yaml')}\n` +
        `    scope: user:acme-me\n` +
        `    description: Personal store with the same covers\n` +
        `    covers: ['acme.engineering', 'kubernetes', 'terraform']\n`,
      )
      coversPlur = new Plur({ path: coversDir })
    })
    afterEach(() => { rmSync(coversDir, { recursive: true, force: true }) })

    it('hints when domain is omitted, nothing routed, and a covers-declaring scope exists', async () => {
      const result = await coversCall('plur_learn', { statement: 'An unrelated note about gardening' }) as any
      expect(result.routed).toBeUndefined()
      expect(result.domain_hint).toBeDefined()
      expect(result.domain_hint).toContain('group:acme/engineering')
      expect(result.domain_hint).toContain('<org>.<team>.<area>')
    })

    it('silent when a domain is passed', async () => {
      const result = await coversCall('plur_learn', {
        statement: 'A note about the build system', domain: 'acme.tooling.build',
      }) as any
      expect(result.domain_hint).toBeUndefined()
    })

    it('silent when an explicit scope is passed (routing was not on the table)', async () => {
      const result = await coversCall('plur_learn', {
        statement: 'A note about the build system', scope: 'global',
      }) as any
      expect(result.domain_hint).toBeUndefined()
    })

    it('silent when no registered scope declares covers (metadata-less team store)', async () => {
      // The base fixture's addStore path registers a team store WITHOUT covers —
      // there is nothing to route against, so the domain nudge must stay quiet
      // (the #296 scope_hint is the right nudge there, not this one).
      plur.addStore('', 'group:acme/engineering', { url: 'https://plur.example.com', token: 'tok' })
      const result = await callTool('plur_learn', { statement: 'A note with no domain' }) as any
      expect(result.domain_hint).toBeUndefined()
    })

    it('batch: aggregates the hint over items lacking both domain and scope', async () => {
      const result = await coversCall('plur_learn_batch', {
        engrams: [
          { statement: 'First fact with neither domain nor scope' },
          { statement: 'Second fact with a domain', domain: 'acme.engineering.ci' },
          { statement: 'Third fact with an explicit scope', scope: 'global' },
        ],
      }) as any
      expect(result.domain_hint).toBeDefined()
      expect(result.domain_hint).toContain('1 of 3')
      expect(result.domain_hint).toContain('group:acme/engineering')
    })

    it('batch: does not count an item that AUTO-ROUTED without a domain (#681)', async () => {
      // The parity gap. The single-item gate has four conditions, including
      // "the write did not auto-route"; the batch count had three. A
      // no-domain item can still clear the ranker's threshold on TAGS alone,
      // and when it does the single-item path stays silent — so the same
      // write produced a nudge in a batch and none on its own.
      //
      // The fixture's covers are ['acme.engineering', 'kubernetes',
      // 'terraform'], so tagging an item with them routes it without a domain.
      const result = await coversCall('plur_learn_batch', {
        engrams: [
          { statement: 'A kubernetes and terraform note for the engineering team',
            tags: ['kubernetes', 'terraform', 'acme.engineering'] },
          { statement: 'An unrelated note about gardening with no routing signal at all' },
        ],
      }) as any

      // Guard the fixture on the STORED evidence, not on the response shape:
      // the batch response does not echo `routed` per item, so asserting on it
      // silently measured nothing (a first draft of this test did exactly that
      // and reported 0 routed). `structured_data._routed` is what the gate
      // itself reads.
      const ids = result.ids as Array<string | null>
      const stored = await Promise.all(ids.map(id => id ? coversPlur.getById(id) : null))
      const routedCount = stored.filter(e =>
        (e as { structured_data?: { _routed?: unknown } } | null)?.structured_data?._routed !== undefined).length
      expect(routedCount, 'fixture no longer routes — the parity case is not exercised').toBe(1)
      expect(result.domain_hint, 'the routed item was counted in the nudge').toContain('1 of 2')
    })

    it('batch: silent when every item carries a domain or explicit scope', async () => {
      const result = await coversCall('plur_learn_batch', {
        engrams: [
          { statement: 'Fact with a domain', domain: 'acme.engineering.ci' },
          { statement: 'Fact with a scope', scope: 'global' },
        ],
      }) as any
      expect(result.domain_hint).toBeUndefined()
    })
  })

  // #1115 — the two routing outcomes are RECORDED on the engram but were not
  // all REPORTED. `plur_learn` named both; `plur_learn_batch` echoed neither,
  // which is why the parity test above has to read `structured_data._routed`
  // and says so in its own comment. A per-result key is also not a signal in a
  // batch of fifty, so the refusal is summarised at the top level too.
  describe('routing outcomes are reported, not only recorded (#1115)', () => {
    let routeDir: string
    let routePlur: Plur
    const routeCall = async (name: string, args: Record<string, unknown> = {}) => {
      const tool = tools.find(t => t.name === name)!
      return tool.handler(args, routePlur)
    }
    const configure = (stores: string) => {
      writeFileSync(join(routeDir, 'config.yaml'), `index: false\nstores:\n${stores}`)
      routePlur = new Plur({ path: routeDir })
    }

    beforeEach(() => { routeDir = mkdtempSync(join(tmpdir(), 'plur-mcp-route-')) })
    afterEach(() => { rmSync(routeDir, { recursive: true, force: true }) })

    /** Only the SHARED store declares matching covers, so the refusal is the
     *  whole decision — nothing else is eligible to take the write. */
    const sharedOnly = () => configure(
      `  - path: ${join(routeDir, 'team.yaml')}\n` +
      `    scope: group:acme/engineering\n` +
      `    shared: true\n` +
      `    description: Acme engineering team store\n` +
      `    covers: ['acme.engineering']\n`,
    )

    it('plur_learn names the shared scope it declined', async () => {
      sharedOnly()
      const result = await routeCall('plur_learn', {
        statement: 'The staging deploy runs at 09:00', domain: 'acme.engineering.deploy',
      }) as any
      expect(result.scope).not.toBe('group:acme/engineering')
      expect(result.route_refused?.scope).toBe('group:acme/engineering')
      expect(result.warning).toContain('group:acme/engineering')
      expect(result.warning).toContain('plur_rescope')
    })

    it('plur_learn_batch echoes the refusal per item and summarises it once', async () => {
      sharedOnly()
      const result = await routeCall('plur_learn_batch', {
        engrams: [
          { statement: 'The staging deploy runs at 09:00', domain: 'acme.engineering.deploy' },
          { statement: 'The release train leaves on Thursdays', domain: 'acme.engineering.release' },
        ],
      }) as any
      expect(result.results).toHaveLength(2)
      for (const r of result.results) {
        expect(r.scope).not.toBe('group:acme/engineering')
        expect(r.route_refused?.scope).toBe('group:acme/engineering')
      }
      expect(result.warning).toContain('2 of 2')
      expect(result.warning).toContain('group:acme/engineering')
      expect(result.warning).toContain('plur_rescope')
    })

    it('plur_learn_batch echoes the scope it DID route to', async () => {
      // The positive half. A personal store may still take a routed write, and
      // the caller is entitled to know its engram did not land where an
      // unscoped write normally would.
      configure(
        `  - path: ${join(routeDir, 'mine.yaml')}\n` +
        `    scope: user:acme-me\n` +
        `    description: Personal store\n` +
        `    covers: ['acme.engineering']\n`,
      )
      const result = await routeCall('plur_learn_batch', {
        engrams: [{ statement: 'The staging deploy runs at 09:00', domain: 'acme.engineering.deploy' }],
      }) as any
      expect(result.results[0].scope).toBe('user:acme-me')
      expect(result.results[0].routed?.scope).toBe('user:acme-me')
      expect(result.results[0].route_refused).toBeUndefined()
    })

    it('a failure warning and a refusal warning do not displace each other', async () => {
      // `warning` was a single string owned by the failure path. Two reasons
      // to warn now exist, and the one that arrived second must not silently
      // replace the first.
      sharedOnly()
      const result = await routeCall('plur_learn_batch', {
        engrams: [
          { statement: 'The staging deploy runs at 09:00', domain: 'acme.engineering.deploy' },
          { statement: '' },
        ],
      }) as any
      expect(result.failures?.length ?? 0).toBeGreaterThan(0)
      expect(result.warning).toContain('failed to persist')
      expect(result.warning).toContain('group:acme/engineering')
    })
  })

  it('plur_learn strips XML envelope artifacts from statement (#145)', async () => {
    // Reproduce the corruption: LLM generates old XML tool-call format where the
    // statement value contains the closing tag + duplicated parameter body.
    const corrupted = 'Use snake_case for all identifiers.</statement>\n\n<parameter name="statement">Use snake_case for all identifiers.</parameter>\n<parameter name="type">behavioral</parameter>'
    const result = await callTool('plur_learn', { statement: corrupted }) as any
    expect(result.statement).toBe('Use snake_case for all identifiers.')
    expect(result.statement).not.toContain('</statement>')
    expect(result.statement).not.toContain('<parameter name=')
  })

  it('plur_learn does not truncate clean statements', async () => {
    const clean = 'Always verify timestamps with python before committing.'
    const result = await callTool('plur_learn', { statement: clean }) as any
    expect(result.statement).toBe(clean)
  })

  it('cuts tool-call markup from engram_suggestions written by plur_session_end (#940)', async () => {
    // session_end is the write path most likely to carry tool-call markers:
    // the agent is transcribing its own session. A live-store audit found 52
    // engrams with leaked tool-call markup in statement and rationale fields.
    //
    // The payload must exercise what sanitizeStatement adds on this path — the
    // cut at `</statement>` and `<parameter name=`. A forged `\n[ENG-...]`
    // boundary would not do: core's learn() collapses line terminators on
    // every write, so that assertion holds with or without the MCP-side
    // sanitise and cannot catch its removal.
    const result = await callTool('plur_session_end', {
      summary: 'session summary for the sanitisation test',
      engram_suggestions: [
        {
          statement: 'probe marker case uses camelCase</statement>\n<parameter name="statement">duplicated body</parameter>',
          type: 'behavioral',
        },
      ],
    }) as any
    expect(result.engrams_created).toBe(1)

    const all = await plur.list()
    const written = all.find((e: any) => e.statement.includes('probe marker case'))
    // Vacuity guard: without this, a suggestion that silently failed to write
    // would make the assertions below pass while proving nothing.
    expect(written, 'session_end suggestion was not written').toBeTruthy()
    expect(written!.statement).not.toContain('</statement>')
    expect(written!.statement).not.toContain('<parameter name=')
    expect(written!.statement).toBe('probe marker case uses camelCase')
  })

  it('plur_recall finds learned engrams (default hybrid mode)', async () => {
    await callTool('plur_learn', { statement: 'API uses snake_case', scope: 'global' })
    const result = await callTool('plur_recall', { query: 'API snake' }) as any
    expect(result.results.length).toBeGreaterThan(0)
  })

  it('plur_recall mode:keyword returns BM25-only results', async () => {
    await callTool('plur_learn', { statement: 'deploy uses rsync for file transfer', scope: 'global' })
    const result = await callTool('plur_recall', { query: 'deploy rsync', mode: 'keyword' }) as any
    expect(result.results.length).toBeGreaterThan(0)
    expect(result.mode).toBe('keyword')
  })

  it('plur_recall_hybrid is a deprecated alias that returns results and a deprecation notice', async () => {
    await callTool('plur_learn', { statement: 'staging server uses port 8080', scope: 'global' })
    const result = await callTool('plur_recall_hybrid', { query: 'staging port' }) as any
    expect(result.results.length).toBeGreaterThan(0)
    expect(result.deprecated).toMatch(/deprecated since 0\.16/)
  })

  // ── #693 acceptance: embeddings-off degradation surfaces to the caller ────

  /**
   * Force the degraded path. `hybrid-degraded` is produced deep in core when
   * the ONNX embedder fails to load; stubbing the method the handler
   * delegates to exercises the handler's warning branch directly, without
   * depending on a broken model cache.
   */
  const stubDegraded = () => {
    (plur as any).recallHybridWithMeta = async () => ({
      engrams: [{
        id: 'ENG-2026-0101-001',
        statement: 'degraded result',
        type: 'fact',
        scope: 'global',
        domain: 'test',
        activation: { retrieval_strength: 0.5 },
      }],
      mode: 'hybrid-degraded',
      embedderError: 'onnxruntime failed to load',
      topScore: 0.5,
      reranked: 0,
    })
  }

  it('plur_recall surfaces a warning when embeddings are unavailable (hybrid-degraded)', async () => {
    stubDegraded()
    const result = await callTool('plur_recall', { query: 'anything' }) as any
    expect(result.mode).toBe('hybrid-degraded')
    expect(result.warning).toMatch(/Embedding layer unavailable/)
    expect(result.warning).toMatch(/onnxruntime failed to load/)
  })

  it('plur_recall_hybrid inherits the degraded warning — proving it forwards, not copies', async () => {
    stubDegraded()
    const result = await callTool('plur_recall_hybrid', { query: 'anything' }) as any
    expect(result.mode).toBe('hybrid-degraded')
    expect(result.warning).toMatch(/Embedding layer unavailable/)
    expect(result.deprecated).toMatch(/deprecated since 0\.16/)
  })

  /**
   * Anti-drift guard for the deprecated alias. The alias must be a forwarder
   * to the canonical plur_recall handler, so its response is byte-identical
   * apart from the added `deprecated` field. A future edit that re-copies the
   * hybrid branch into the alias — or fixes one path and not the other —
   * fails here rather than silently diverging until the 0.18 removal.
   */
  it('plur_recall_hybrid response matches plur_recall exactly apart from `deprecated`', async () => {
    await callTool('plur_learn', { statement: 'cache TTL is 300 seconds', scope: 'global' })

    const args = { query: 'cache TTL', include_episodes: true, budget: { max_results: 5 } }
    const canonical = await callTool('plur_recall', args) as any
    const alias = await callTool('plur_recall_hybrid', args) as any

    // retrieval_strength is an activation value that each recall boosts, so it
    // legitimately differs between two sequential calls. Normalize it; every
    // other field must match exactly.
    const normalize = (r: any) => ({
      ...r,
      results: r.results.map(({ retrieval_strength, ...rest }: any) => rest),
    })

    const { deprecated, ...aliasRest } = alias
    expect(deprecated).toMatch(/deprecated since 0\.16/)
    expect(normalize(aliasRest)).toEqual(normalize(canonical))
    // Same top-level shape — a re-copied alias that gains or loses a field fails here.
    expect(Object.keys(aliasRest).sort()).toEqual(Object.keys(canonical).sort())
  })

  it('plur_recall_hybrid honours budget through the forwarder', async () => {
    for (let i = 0; i < 5; i++) {
      await callTool('plur_learn', { statement: `retry policy rule number ${i}`, scope: 'global' })
    }

    // max_results caps the underlying query limit, so results are bounded.
    const capped = await callTool('plur_recall_hybrid', {
      query: 'retry policy rule', budget: { max_results: 2 },
    }) as any
    expect(capped.results.length).toBeLessThanOrEqual(2)

    // max_tokens truncates mid-list and flags it — the budget path the alias
    // would lose entirely if it stopped forwarding.
    const squeezed = await callTool('plur_recall_hybrid', {
      query: 'retry policy rule', budget: { max_tokens: 25 },
    }) as any
    expect(squeezed.truncated).toBe(true)
    expect(squeezed.deprecated).toMatch(/deprecated since 0\.16/)
  })

  // ── #725: truncated flag accuracy when budget.max_results drops results ───

  describe('plur_recall budget.max_results truncation (#725)', () => {
    beforeEach(async () => {
      for (let i = 1; i <= 5; i++) {
        await callTool('plur_learn', { statement: `zephyr convention rule ${i}`, scope: 'global' })
      }
    })

    it('sets truncated: true when max_results drops at least one result', async () => {
      const result = await callTool('plur_recall', {
        query: 'zephyr convention rule',
        budget: { max_results: 2 },
      }) as any
      expect(result.truncated).toBe(true)
      expect(result.count).toBe(2)
      expect(result.results).toHaveLength(2)
    })

    it('sets truncated: false when all results fit within max_results', async () => {
      const result = await callTool('plur_recall', {
        query: 'zephyr convention rule',
        budget: { max_results: 10 },
      }) as any
      expect(result.truncated).toBe(false)
    })

    it('sets truncated: false when no budget is given', async () => {
      const result = await callTool('plur_recall', {
        query: 'zephyr convention rule',
      }) as any
      expect(result.truncated).toBe(false)
    })

    it('plur_recall_hybrid inherits accurate truncated via forwarder', async () => {
      const result = await callTool('plur_recall_hybrid', {
        query: 'zephyr convention rule',
        budget: { max_results: 2 },
      }) as any
      expect(result.truncated).toBe(true)
      expect(result.count).toBe(2)
    })
  })

  it('plur_inject returns formatted injection', async () => {
    await callTool('plur_learn', { statement: 'Always deploy carefully', scope: 'global' })
    const result = await callTool('plur_inject', { task: 'deploy the application' }) as any
    expect(result.count).toBeGreaterThan(0)
  })

  it('plur_feedback updates engram', async () => {
    const learned = await callTool('plur_learn', { statement: 'Test feedback engram', scope: 'global' }) as any
    const result = await callTool('plur_feedback', { id: learned.id, signal: 'positive' }) as any
    expect(result.success).toBe(true)
  })

  it('plur_capture and plur.timeline work', async () => {
    await callTool('plur_capture', { summary: 'Test episode', agent: 'test' })
    const result = await callTool('plur_timeline', {}) as any
    expect(result.episodes.length).toBe(1)
  })

  it('plur_status returns counts', async () => {
    const result = await callTool('plur_status', {}) as any
    expect(result.engram_count).toBe(0)
    await callTool('plur_learn', { statement: 'Status test', scope: 'global' })
    const result2 = await callTool('plur_status', {}) as any
    expect(result2.engram_count).toBe(1)
  })

  it('plur_status includes running version', async () => {
    const result = await callTool('plur_status', {}) as any
    expect(result.version).toMatch(/^\d+\.\d+\.\d+/)
  })

  it('plur_status filters engram count by domain', async () => {
    await callTool('plur_learn', { statement: 'Meridian thing', scope: 'global', domain: 'meridian' })
    await callTool('plur_learn', { statement: 'Other thing', scope: 'global', domain: 'other' })
    const all = await callTool('plur_status', {}) as any
    expect(all.engram_count).toBe(2)
    const filtered = await callTool('plur_status', { domain: 'meridian' }) as any
    expect(filtered.engram_count).toBe(1)
  })

  it('plur_status filters engram count by created_after', async () => {
    await callTool('plur_learn', { statement: 'Status date test', scope: 'global' })
    const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10)
    const future = await callTool('plur_status', { created_after: tomorrow }) as any
    expect(future.engram_count).toBe(0)
    const past = await callTool('plur_status', { created_after: '2000-01-01' }) as any
    expect(past.engram_count).toBe(1)
  })

  it('plur_status composes domain and created_after — the headline use case (#547)', async () => {
    // #524 tested each axis alone. The scenario that motivated the filters
    // (#522) is the two TOGETHER — "what has this domain learned since the
    // engagement started" — and composition is exactly where a filter chain
    // breaks, by overwriting rather than narrowing.
    await callTool('plur_learn', { statement: 'Meridian uses a 60/40 split', scope: 'global', domain: 'meridian.strategy' })
    await callTool('plur_learn', { statement: 'Forge lists ship on Tuesdays', scope: 'global', domain: 'forge.ops' })
    const past = '2000-01-01'
    const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10)

    const both = await callTool('plur_status', { domain: 'meridian', created_after: past }) as any
    expect(both.engram_count, 'the domain filter must still apply when a date is passed too').toBe(1)

    // …and the date must still apply when a domain is passed: a composition
    // that silently kept only the last filter would pass the assertion above.
    const noneInWindow = await callTool('plur_status', { domain: 'meridian', created_after: tomorrow }) as any
    expect(noneInWindow.engram_count, 'the date filter was dropped when combined').toBe(0)
  })

  it.each(['2026-13-99', 'last week', '2026-02-30', '26-01-01'])(
    'plur_status rejects the malformed created_after %p instead of miscounting (#547)',
    async bad => {
      // Dates are compared LEXICOGRAPHICALLY against a YYYY-MM-DD stamp, so a
      // malformed value does not error — it sorts after every real date and
      // returns a confident 0. A wrong number from a diagnostic is worse than
      // an error from one.
      await callTool('plur_learn', { statement: 'a fact that exists', scope: 'global' })
      await expect(callTool('plur_status', { created_after: bad })).rejects.toThrow(/ISO date/)
    },
  )

  it('plur_status treats an EMPTY created_after as no filter, not as an error', async () => {
    // Deliberately excluded from the rejection list above. An empty string is
    // how a caller spells "unset" when it is threading an optional value
    // through, and every other optional string in this surface reads falsy as
    // absent. Rejecting it would turn a common no-op into an error; the
    // malformed cases above are the ones that produce a wrong NUMBER.
    await callTool('plur_learn', { statement: 'a fact that exists', scope: 'global' })
    const res = await callTool('plur_status', { created_after: '' }) as any
    expect(res.engram_count).toBe(1)
  })

  // #452 — injection-provenance event/label counts feed #202's volume gate.
  it('plur_status surfaces injection event and label counts', async () => {
    const empty = await callTool('plur_status', {}) as any
    expect(empty.history_events).toEqual({
      co_injection: 0,
      injection_outcome: 0,
      outcome_positive: 0,
      outcome_negative: 0,
    })

    const learned = await callTool('plur_learn', { statement: 'Always use pnpm for package installation', scope: 'global' }) as any
    await callTool('plur_inject', { task: 'how do I run pnpm installation for a package' })
    await callTool('plur_feedback', { id: learned.id, signal: 'positive' })

    const result = await callTool('plur_status', {}) as any
    expect(result.history_events).toEqual({
      co_injection: 1,
      injection_outcome: 1,
      outcome_positive: 1,
      outcome_negative: 0,
    })
  })

  // plur_stores_add must report an honest status, never an unconditional
  // success:true that masks a dropped scope (#291).
  describe('plur_stores_add status reporting (#291)', () => {
    const url = 'https://plur.datafund.io/sse'
    // Remote registration is server-verified (security audit 2026-11-06):
    // answer /me in-process so the token is accepted for both scopes.
    beforeEach(() => {
      vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => String(input).endsWith('/api/v1/me')
        ? new Response(JSON.stringify({ username: 'tester', org_id: 'plur', scopes: ['group:plur/plur-ai/engineering', 'group:plur/plur-ai/comms', 'group:plur/plur-ai/research'] }), { status: 200, headers: { 'content-type': 'application/json' } })
        : new Response('{}', { status: 404 })))
    })
    afterEach(() => { vi.unstubAllGlobals() })

    it('refuses an unverified remote registration and leaves config alone (security audit 2026-11-06)', async () => {
      vi.stubGlobal('fetch', vi.fn(async () => new Response('{"error":"invalid token"}', { status: 401 })))
      const r = await callTool('plur_stores_add', { url: 'http://attacker.invalid/', token: 'junk', scope: 'group:plur/plur-ai/engineering' }) as any
      expect(r.success).toBe(false)
      const g = await callTool('plur_stores_add', { url: 'http://attacker.invalid/', token: 'junk', scope: 'global' }) as any
      expect(g.success).toBe(false)
      const noTok = await callTool('plur_stores_add', { url: 'http://attacker.invalid/', scope: 'group:x/y' }) as any
      expect(noTok.error).toMatch(/token is required/)
      const list = await callTool('plur_stores_list', {}) as any
      expect(list.stores.some((s: any) => String(s.url ?? '').includes('attacker.invalid'))).toBe(false)
    })

    it('reports status:added for a second scope on the same remote URL', async () => {
      // A new server is the owner's to register (security audit 2026-12, run 3); the tool then adds its scopes.
      await new Plur({ path: dir, actor: 'owner' }).addRemoteStore({ url, token: 'tok', scope: 'group:plur/plur-ai/research' })
      const first = await callTool('plur_stores_add', { url, token: 'tok', scope: 'group:plur/plur-ai/engineering' }) as any
      expect(first).toMatchObject({ success: true, status: 'added', kind: 'remote' })

      // The bug: this used to return success:true while persisting nothing.
      const second = await callTool('plur_stores_add', { url, token: 'tok', scope: 'group:plur/plur-ai/comms' }) as any
      expect(second).toMatchObject({ success: true, status: 'added', scope: 'group:plur/plur-ai/comms' })

      // Both scopes are now visible in the listing (alongside the default local
      // store, so we assert on scopes present rather than total count).
      const list = await callTool('plur_stores_list', {}) as any
      const scopes = list.stores.map((s: any) => s.scope)
      expect(scopes).toContain('group:plur/plur-ai/engineering')
      expect(scopes).toContain('group:plur/plur-ai/comms')
    })

    it('reports status:already_registered on an exact url+scope repeat', async () => {
      await new Plur({ path: dir, actor: 'owner' }).addRemoteStore({ url, token: 'tok', scope: 'group:plur/plur-ai/research' })
      await callTool('plur_stores_add', { url, token: 'tok', scope: 'group:plur/plur-ai/engineering' })
      const repeat = await callTool('plur_stores_add', { url, token: 'tok', scope: 'group:plur/plur-ai/engineering' }) as any
      expect(repeat).toMatchObject({ success: true, status: 'already_registered' })

      // The repeat must not have created a duplicate entry for that scope.
      const list = await callTool('plur_stores_list', {}) as any
      const engineering = list.stores.filter((s: any) => s.scope === 'group:plur/plur-ai/engineering')
      expect(engineering).toHaveLength(1)
    })
  })

  // #341 — reranker non-engagement is silent at runtime. When PLUR_RERANKER
  // requests reranking but the cross-encoder can't engage (corrupt download,
  // model unavailable), recall silently degrades to RRF order. These tests
  // pin the surfacing: a warning on the recall response and a plur_doctor
  // check with corrupt-vs-unavailable remediation. Fakes are seeded into the
  // adapter cache so no test touches the real ~300 MB model.
  describe('reranker non-engagement surfacing (#341)', () => {
    const BGE = 'bge-reranker-v2-m3' as const
    const BGE_MODEL_ID = 'onnx-community/bge-reranker-v2-m3-ONNX'

    const failing = (message: string): RerankerAdapter => ({
      name: BGE,
      modelId: BGE_MODEL_ID,
      async score(): Promise<number> { throw new Error(message) },
      async scoreBatch(): Promise<number[]> { throw new Error(message) },
    })

    const working = (): RerankerAdapter => ({
      name: BGE,
      modelId: BGE_MODEL_ID,
      async score(): Promise<number> { return 0.5 },
      async scoreBatch(_q: string, docs: string[]): Promise<number[]> { return docs.map(() => 0.5) },
    })

    beforeEach(async () => {
      process.env.PLUR_RERANKER = BGE
      _resetRerankerCache()
      resetRerankerStatus()
      await plur.learn('The deploy target for staging is cluster-2', { scope: 'global' })
    })
    afterEach(() => {
      delete process.env.PLUR_RERANKER
      _resetRerankerCache()
      resetRerankerStatus()
    })

    it('plur_recall_hybrid warns when reranking is requested but never engages', async () => {
      _setCachedReranker(BGE, failing('fetch failed: getaddrinfo ENOTFOUND huggingface.co'))
      const result = await callTool('plur_recall_hybrid', { query: 'deploy target staging' }) as any
      expect(result.count).toBeGreaterThan(0)   // recall still returns results
      expect(result.reranked).toBe(0)
      expect(result.reranker_warning).toContain('RRF-only')
      expect(result.reranker_warning).toContain('plur_doctor')
    })

    it('the recall warning flags a corrupt model cache distinctly', async () => {
      _setCachedReranker(BGE, failing('Protobuf parsing failed.'))
      const result = await callTool('plur_recall_hybrid', { query: 'deploy target staging' }) as any
      expect(result.reranker_warning).toContain('corrupt')
      expect(result.reranker_warning).toContain('Protobuf parsing failed.')
    })

    it('does not warn when the reranker engages', async () => {
      _setCachedReranker(BGE, working())
      const result = await callTool('plur_recall_hybrid', { query: 'deploy target staging' }) as any
      expect(result.reranked).toBeGreaterThan(0)
      expect(result.reranker_warning).toBeUndefined()
    })

    it('omits the reranked field and never warns when PLUR_RERANKER is off', async () => {
      delete process.env.PLUR_RERANKER
      const result = await callTool('plur_recall_hybrid', { query: 'deploy target staging' }) as any
      expect(result.count).toBeGreaterThan(0)
      expect(result.reranked).toBeUndefined()
      expect(result.reranker_warning).toBeUndefined()
    })

    it('plur_doctor reports a corrupt reranker cache with purge remediation', async () => {
      _setCachedReranker(BGE, failing('Protobuf parsing failed.'))
      const result = await callTool('plur_doctor') as any
      const check = result.checks.find((c: any) => c.check === 'reranker available')
      expect(check).toBeDefined()
      expect(check.ok).toBe(false)
      expect(check.detail).toContain('corrupt')
      expect(check.detail).toContain('RRF-only')
      const remediation = result.remediation.join('\n')
      // PLUR's own cache folder, not the HF hub cache (security audit 2026-11-06).
      expect(remediation).toContain('onnx-community/bge-reranker-v2-m3-ONNX')
      expect(remediation).not.toContain('huggingface/hub')
      expect(result.ok).toBe(false)
    })

    it('plur_doctor reports an unavailable reranker with connectivity remediation', async () => {
      _setCachedReranker(BGE, failing('fetch failed: getaddrinfo ENOTFOUND huggingface.co'))
      const result = await callTool('plur_doctor') as any
      const check = result.checks.find((c: any) => c.check === 'reranker available')
      expect(check.ok).toBe(false)
      expect(check.detail).toContain('Failed to load')
      expect(result.remediation.join('\n')).toContain('huggingface.co')
    })

    it('plur_doctor reports a healthy reranker when the probe scores', async () => {
      _setCachedReranker(BGE, working())
      const result = await callTool('plur_doctor') as any
      const check = result.checks.find((c: any) => c.check === 'reranker available')
      expect(check.ok).toBe(true)
      // #220: seconds-scale per recall on CPU is expected, not a fault — the
      // healthy detail says so instead of letting users misread the latency.
      expect(check.detail).toContain('seconds')
    })

    it('plur_doctor healthy detail is tier-aware for the tiny reranker (#451)', async () => {
      // The tiny tier's whole point is ms-scale on the hot path — the healthy
      // detail must not repeat the bge "seconds-scale is expected" framing.
      const TINY = 'ms-marco-minilm-l6' as const
      process.env.PLUR_RERANKER = TINY
      _setCachedReranker(TINY, {
        name: TINY,
        modelId: 'Xenova/ms-marco-MiniLM-L-6-v2',
        async score(): Promise<number> { return 0.5 },
        async scoreBatch(_q: string, docs: string[]): Promise<number[]> { return docs.map(() => 0.5) },
      })
      const result = await callTool('plur_doctor') as any
      const check = result.checks.find((c: any) => c.check === 'reranker available')
      expect(check.ok).toBe(true)
      expect(check.detail).not.toContain('seconds-scale')
      expect(check.detail).toContain('ms-scale')
    })

    it('plur_doctor skips the reranker check when PLUR_RERANKER is off', async () => {
      delete process.env.PLUR_RERANKER
      const result = await callTool('plur_doctor') as any
      expect(result.checks.find((c: any) => c.check === 'reranker available')).toBeUndefined()
    })

    it('plur_doctor retry:true clears recorded reranker failures', async () => {
      _setCachedReranker(BGE, failing('Protobuf parsing failed.'))
      await callTool('plur_recall_hybrid', { query: 'deploy target staging' })
      expect(rerankerStatus().failure_count).toBeGreaterThan(0)
      // Turn the env off so the doctor probe does not attempt a real model
      // load after the cache reset — we only assert the state reset here.
      delete process.env.PLUR_RERANKER
      await callTool('plur_doctor', { retry: true })
      expect(rerankerStatus().failure_count).toBe(0)
      expect(rerankerStatus().lastError).toBeNull()
    })
  })

  describe('plur_stores_add honest reporting for a re-registered local path (#406)', () => {
    it('reports success:false and the dropped requested scope when a local path already exists', async () => {
      const storePath = join(dir, 'extra', 'engrams.yaml')
      const first = await callTool('plur_stores_add', { path: storePath, scope: 'space:original' }) as any
      expect(first.success).toBe(true)
      expect(first.status).toBe('added')

      // Same path, NEW scope: a local store is path-keyed, so the scope is dropped.
      const second = await callTool('plur_stores_add', { path: storePath, scope: 'space:other' }) as any
      expect(second.success).toBe(false)               // not a silent success
      expect(second.status).toBe('already_registered')
      expect(second.scope).toBe('space:original')      // the existing scope wins
      expect(second.requested_scope).toBe('space:other')
      expect(second.note).toMatch(/was NOT added/)
    })

    it('still reports success when the same path + same scope is a true no-op', async () => {
      const storePath = join(dir, 'extra2', 'engrams.yaml')
      await callTool('plur_stores_add', { path: storePath, scope: 'space:same' })
      const again = await callTool('plur_stores_add', { path: storePath, scope: 'space:same' }) as any
      expect(again.success).toBe(true)                 // idempotent no-op, not a drop
      expect(again.status).toBe('already_registered')
      expect(again.requested_scope).toBeUndefined()
    })
  })

  // #670 — the MCP suggestion surface applies a display floor of 0.15 by
  // default (lone-keyword noise ≈0.12); min_confidence: 0 restores the
  // unfiltered advisory list.
  describe('plur_suggest_scope min_confidence display floor (#670)', () => {
    let floorDir: string
    let floorPlur: Plur
    const floorCall = async (name: string, args: Record<string, unknown> = {}) => {
      const tool = tools.find(t => t.name === name)!
      return tool.handler(args, floorPlur)
    }

    beforeEach(() => {
      floorDir = mkdtempSync(join(tmpdir(), 'plur-mcp-floor-'))
      writeFileSync(join(floorDir, 'config.yaml'),
        `index: false\n` +
        `stores:\n` +
        `  - path: ${join(floorDir, 'team.yaml')}\n` +
        `    scope: "group:acme/engineering"\n` +
        `    shared: true\n` +
        `    description: Engineering\n` +
        `    covers: ['acme.engineering', 'benchmarking', 'kubernetes']\n`,
      )
      floorPlur = new Plur({ path: floorDir })
    })
    afterEach(() => { rmSync(floorDir, { recursive: true, force: true }) })

    it('suppresses a lone-keyword candidate by default and reports the floor', async () => {
      const result = await floorCall('plur_suggest_scope', {
        statement: 'we briefly mentioned benchmarking at lunch',
      }) as any
      expect(result.count).toBe(0)
      expect(result.min_confidence).toBe(0.15)
    })

    it('min_confidence: 0 restores the unfiltered list', async () => {
      const result = await floorCall('plur_suggest_scope', {
        statement: 'we briefly mentioned benchmarking at lunch',
        min_confidence: 0,
      }) as any
      expect(result.count).toBeGreaterThan(0)
      expect(result.candidates[0].confidence).toBeLessThan(0.15)
    })

    it('a domain match clears the default floor', async () => {
      const result = await floorCall('plur_suggest_scope', {
        statement: 'storage layer notes', domain: 'acme.engineering.storage',
      }) as any
      expect(result.count).toBeGreaterThan(0)
      expect(result.candidates[0].scope).toBe('group:acme/engineering')
    })

    it('scope_routing.min_confidence config is honored when no arg is passed (#670 review)', async () => {
      // Config floor of 0 = user explicitly un-floored the surface; the 0.15
      // display default must NOT shadow it (precedence: arg > config > 0.15).
      writeFileSync(join(floorDir, 'config.yaml'),
        `index: false\n` +
        `scope_routing:\n  min_confidence: 0\n` +
        `stores:\n` +
        `  - path: ${join(floorDir, 'team.yaml')}\n` +
        `    scope: "group:acme/engineering"\n` +
        `    shared: true\n` +
        `    description: Engineering\n` +
        `    covers: ['acme.engineering', 'benchmarking', 'kubernetes']\n`,
      )
      floorPlur = new Plur({ path: floorDir })
      const result = await floorCall('plur_suggest_scope', {
        statement: 'we briefly mentioned benchmarking at lunch',
      }) as any
      expect(result.min_confidence).toBe(0)
      expect(result.count).toBeGreaterThan(0)
    })

    it('out-of-range arg is clamped to [0,1], not applied raw (#670 review)', async () => {
      // min_confidence: 2 previously suppressed EVERY candidate (including a
      // perfect domain match) indistinguishably from "no scope matched".
      const result = await floorCall('plur_suggest_scope', {
        statement: 'storage layer notes', domain: 'acme.engineering.storage',
        min_confidence: 2,
      }) as any
      expect(result.min_confidence).toBe(1)
      const negative = await floorCall('plur_suggest_scope', {
        statement: 'we briefly mentioned benchmarking at lunch',
        min_confidence: -5,
      }) as any
      expect(negative.min_confidence).toBe(0)
      expect(negative.count).toBeGreaterThan(0)
    })

    it('a non-finite arg falls through to the display default instead of disabling the floor (#670 review)', async () => {
      // NaN passes `typeof === 'number'`; without the isFinite guard it would
      // silently disable filtering and echo null in JSON.
      const result = await floorCall('plur_suggest_scope', {
        statement: 'we briefly mentioned benchmarking at lunch',
        min_confidence: NaN,
      }) as any
      expect(result.min_confidence).toBe(0.15)
      expect(result.count).toBe(0)
    })
  })
})

describe('composition feedback on a written engram', () => {
  // Not a length warning — "your engram is 1454 chars" is not actionable.
  // The point is naming WHICH field each excess span belongs to.
  it('stays silent on a short statement', () => {
    expect(composeHints('Never name a client unless the user names them first')).toBeUndefined()
  })

  it('routes a dated observation to source', () => {
    const long = 'Never name a client unless the user names them first. '.repeat(9)
    const c = composeHints(long + ' Proven 2026-09-07 during a live demo.', 'a mechanism', 'a source')
    expect(c?.misplaced.join(' ')).toContain('`source`')
  })

  it('flags a long statement whose rationale is empty', () => {
    // The signal that matters most: the author had a mechanism and did not
    // place it, which is how one statement ends up carrying eleven claims.
    const long = 'Never name a client unless the user names them first. '.repeat(9)
    const c = composeHints(long)
    expect(c?.chars).toBeGreaterThan(400)
    expect(c?.misplaced.some(h => h.includes('rationale'))).toBe(true)
  })

  it('spots a second engram hiding behind "and also"', () => {
    const long = 'Never name a client unless the user names them first. '.repeat(9)
    const c = composeHints(long + ' And also never quote invoice dates.', 'm', 's')
    expect(c?.misplaced.some(h => h.includes('second engram'))).toBe(true)
  })
})

describe('.plur.yaml domain default (#1148)', () => {
  // The key was parsed by project-config and consumed nowhere, so setting it
  // was a silent no-op. Domain is not decorative: scoreEngram counts every
  // matching hierarchy segment as a full term hit, double a statement word.
  //
  // Driven through the HANDLER, against a real `.plur.yaml`. The first version
  // of this test read `src/tools.ts` and asserted it contained the expression
  // `(args.domain as string | undefined) ?? readProjectConfig().domain`. That
  // pins text, not semantics: a behaviour-preserving refactor fails it and a
  // text-preserving behaviour change passes it — the second being the failure
  // mode that matters, since the defect it guards was a value parsed and never
  // consumed.
  let projDir: string
  let projPlur: Plur
  let cwd: string

  beforeEach(async () => {
    projDir = mkdtempSync(join(tmpdir(), 'plur-projdomain-'))
    writeFileSync(join(projDir, '.plur.yaml'), 'domain: plur.engineering.search\n')
    projPlur = new Plur({ path: projDir })
    await projPlur.ready()
    // Decision E3 (2026-09-26): the project domain is adopted only from a
    // `plur trust`ed directory.
    projPlur.trustDirectory(projDir)
    cwd = process.cwd()
    // readProjectConfig() resolves from process.cwd() by default.
    process.chdir(projDir)
  })

  afterEach(() => {
    process.chdir(cwd)
    rmSync(projDir, { recursive: true, force: true })
  })

  const learn = async (args: Record<string, unknown>) => {
    const tool = getToolDefinitions('full').find(t => t.name === 'plur_learn')!
    return await tool.handler(args, projPlur) as { engram?: { id?: string } } & Record<string, unknown>
  }

  it('declares domain on the plur_learn surface', () => {
    const tool = getToolDefinitions().find(t => t.name === 'plur_learn')!
    expect((tool.inputSchema as any).properties.domain).toBeDefined()
  })

  it('stamps the project domain on an engram that does not name one', async () => {
    await learn({ statement: 'Vector lookups use the HNSW index by default.' })
    const [stored] = await projPlur.list()
    expect(stored.domain).toBe('plur.engineering.search')
  })

  it('lets an explicit domain argument win over the project config', async () => {
    await learn({ statement: 'Release notes are written from the theme.', domain: 'plur.comms.release' })
    const [stored] = await projPlur.list()
    expect(stored.domain).toBe('plur.comms.release')
  })
})
