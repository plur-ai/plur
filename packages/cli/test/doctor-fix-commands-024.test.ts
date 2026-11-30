/**
 * 0.24 owner request: `plur doctor` puts every command to run on its own line
 * (no backticks), so it copies cleanly; queued team writes are grouped by
 * reason with each scope once; repeated event names are listed once; and a
 * "Commands to run" block at the end collects them.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

type Report = Parameters<typeof import('../src/commands/doctor.js')['printText']>[0]

function report(extra: Partial<Report> = {}): Report {
  return {
    configs: [{ label: 'Claude Code (global)', path: '/tmp/settings.json', exists: true, hasPlurMcp: true, hasDatacoreMcp: false, hasPlurHooks: true }],
    hooksInstalled: true,
    mcpRegistered: true,
    claudeCodeMcp: { registered: true, scope: 'user', path: '/tmp/.claude.json', legacySettingsEntry: false },
    datacoreCollision: false,
    staleNpxHooks: false,
    staleNpxMcp: false,
    brokenNodeMcp: [],
    hookShim: { valid: true, shimPath: '/tmp/shim' },
    mcpShim: { valid: true, shimPath: '/tmp/mcp-shim' },
    handshake: { ok: true, serverName: 'plur-mcp', serverVersion: '0.24.0', toolCount: 15 },
    cursorHandshake: null,
    embedder: { available: true, loaded: true, lastError: null, modelLoaded: true, disabled: false, disabledReason: null },
    cursorProjectDetected: false,
    cursorWired: false,
    codexDetected: false,
    codexWired: false,
    codexCmdShimMcp: false,
    windowsHookFallback: [],
    agyDetected: false,
    agyWired: false,
    pgliteGemmaReembedNeeded: false,
    pgliteOrphan: null,
    staleContentHashes: 0,
    ignoredDuplicateStores: [],
    skippedProjectStores: [],
    tokenEnvUnset: [],
    tokenEnvFound: [],
    opencode: null,
    overall: 'fail',
    ...extra,
  } as Report
}

const NEXT = (s: string) => `register a writable store for ${s} in config.yaml (\`plur stores list\` shows what is registered), then \`plur outbox --flush\`; or move it with \`plur rescope <id> --to <other scope>\``
const REASON = (s: string) => `no writable store is registered for ${s}`

describe('plur doctor: commands to run are easy to copy', () => {
  let out: string[]
  let spy: ReturnType<typeof vi.spyOn>
  let errSpy: ReturnType<typeof vi.spyOn>
  beforeEach(() => {
    out = []
    spy = vi.spyOn(process.stdout, 'write').mockImplementation(((c: unknown) => { out.push(String(c)); return true }) as never)
    errSpy = vi.spyOn(process.stderr, 'write').mockImplementation(((c: unknown) => { out.push(String(c)); return true }) as never)
  })
  afterEach(() => { spy.mockRestore(); errSpy.mockRestore() })

  async function print(r: Report): Promise<string> {
    const { printText } = await import('../src/commands/doctor.js')
    printText(r, { quiet: false })
    return out.join('')
  }

  it('groups queued writes by reason, each scope once, commands on their own lines', async () => {
    const text = await print(report({
      outbox: {
        ok: false, pending: 14, retrying: 0, needs_action: 14,
        scopes: [
          { scope: 'group:a/one', count: 1, reason: REASON('group:a/one'), next_step: NEXT('group:a/one') },
          { scope: 'group:a/two', count: 13, reason: REASON('group:a/two'), next_step: NEXT('group:a/two') },
        ],
      },
    } as Partial<Report>))
    expect(text).toContain('Will not deliver (no writable store is registered):')
    expect(text).toMatch(/^ {4}13 {2}group:a\/two$/m)
    expect(text).toMatch(/^ {4} 1 {2}group:a\/one$/m)
    expect(text.match(/Next: /g)).toHaveLength(1)
    expect(text).not.toMatch(/Next: .*`/)
    expect(text).toContain('  Next: register a writable store in config.yaml, then flush the outbox; or move the writes to another scope:')
    for (const c of ['plur stores list', 'plur outbox --flush', 'plur rescope <id> --to <other scope>', 'plur outbox']) {
      expect(text).toMatch(new RegExp(`^ {6}${c.replace(/[<>]/g, m => m)}$`, 'm'))
    }
  })

  it('lists a repeated event once and gives plur init its own line', async () => {
    const text = await print(report({
      staleEventTimeouts: [
        { path: '/a', event: 'skill', timeout: 10 }, { path: '/b', event: 'skill', timeout: 10 },
        { path: '/a', event: 'agent', timeout: 10 }, { path: '/b', event: 'agent', timeout: 10 },
      ],
    } as Partial<Report>))
    expect(text).toContain('skill (10s), agent (10s).')
    expect(text).not.toContain('skill (10s), agent (10s), skill')
    expect(text).toMatch(/^ {6}plur init$/m)
  })

  it('ends with every command in one block when something needs fixing', async () => {
    const text = await print(report({
      staleEventTimeouts: [{ path: '/a', event: 'skill', timeout: 10 }],
      pinOverflow: { count: 3, overflow_count: 2, total_cost: 900, share: 400, budget: 800, overflow_ids: ['A', 'B'] },
    } as Partial<Report>))
    const block = text.slice(text.lastIndexOf('Commands to run:'))
    expect(block).toMatch(/^ {4}plur init$/m)
    expect(block).toMatch(/^ {4}plur pin$/m)
    expect(block).toMatch(/^ {4}plur pin audit$/m)
    // The warning sentence does not repeat the command that has its own line.
    expect(text).toMatch(/^⚠ {2}2 of 3 pinned engrams .*are not loaded\.$/m)
  })

  it('prints no command block when every check passes', async () => {
    const text = await print(report({ overall: 'ok' } as Partial<Report>))
    expect(text).not.toContain('Commands to run:')
  })
})
