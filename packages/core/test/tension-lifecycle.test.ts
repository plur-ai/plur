import { describe, it, expect, beforeEach, afterEach, vi, assert } from 'vitest'
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { Plur } from '../src/index.js'
import { getCandidatePairs, scanForTensions, type TensionPair } from '../src/tensions.js'
import { generateTensionId, tensionPairKey, categorizeTension, saveTensions, loadTensions } from '../src/tension-store.js'
import { readHistory } from '../src/history.js'
import type { Engram } from '../src/schemas/engram.js'

/**
 * Tension lifecycle (#181): persistence, suppress-list, confirm/dismiss/
 * resolve, injection warnings, lock-escalation gate. Directly implements the
 * must-have items 1–4 of the #213 audit.
 */

function pairOf(a: { id: string; statement: string }, b: { id: string; statement: string }, extra?: Partial<TensionPair>): TensionPair {
  return {
    id_a: a.id,
    id_b: b.id,
    statement_a: a.statement,
    statement_b: b.statement,
    confidence: 0.9,
    reason: 'Mutually exclusive claims.',
    ...extra,
  }
}

describe('tension persistence (#181)', () => {
  let dir: string
  let plur: Plur

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'plur-tension-lc-'))
    plur = new Plur({ path: dir })
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('recordTensions persists records to tensions.yaml and survives a fresh instance', async () => {
    const a = await plur.learn('plur cli version is 0.3.0')
    const b = await plur.learn('plur cli version is 0.8.2')
    const { records, new_count } = await plur.recordTensions([pairOf(a, b)])

    expect(new_count).toBe(1)
    expect(records[0].id).toMatch(/^T-\d{4}-\d{4}-\d{3}$/)
    expect(records[0].status).toBe('detected')
    expect(existsSync(join(dir, 'tensions.yaml'))).toBe(true)

    const plur2 = new Plur({ path: dir })
    const reloaded = plur2.listTensions()
    expect(reloaded).toHaveLength(1)
    expect(reloaded[0].id).toBe(records[0].id)
    expect(reloaded[0].statement_a).toBe(a.statement)
  })

  it('does not duplicate an already-recorded pair (either direction)', async () => {
    const a = await plur.learn('plur cli version is 0.3.0')
    const b = await plur.learn('plur cli version is 0.8.2')
    const first = await plur.recordTensions([pairOf(a, b)])
    expect(first.new_count).toBe(1)

    // Same pair again — and reversed
    const again = await plur.recordTensions([pairOf(a, b), pairOf(b, a)])
    expect(again.new_count).toBe(0)
    expect(again.existing_count).toBe(2)
    expect(plur.listTensions()).toHaveLength(1)
  })

  it('emits the contradiction_detected history event on new records (audit C5)', async () => {
    const a = await plur.learn('plur cli version is 0.3.0')
    const b = await plur.learn('plur cli version is 0.8.2')
    await plur.recordTensions([pairOf(a, b)])

    const month = new Date().toISOString().slice(0, 7)
    const events = readHistory(dir, month).filter(e => e.event === 'contradiction_detected')
    expect(events).toHaveLength(1)
    expect(events[0].engram_id).toBe(a.id)
    expect((events[0].data as any).engram_b).toBe(b.id)
    expect((events[0].data as any).tension_id).toMatch(/^T-/)
  })

  it('status().tension_count counts unresolved persisted records (audit C2)', async () => {
    const a = await plur.learn('plur cli version is 0.3.0')
    const b = await plur.learn('plur cli version is 0.8.2')
    expect((await plur.status()).tension_count).toBe(0)

    const { records } = await plur.recordTensions([pairOf(a, b)])
    expect((await plur.status()).tension_count).toBe(1)

    plur.dismissTension(records[0].id)
    expect((await plur.status()).tension_count).toBe(0)
  })

  it('listTensions filters by status', async () => {
    const a = await plur.learn('plur cli version is 0.3.0')
    const b = await plur.learn('plur cli version is 0.8.2')
    const c = await plur.learn('plur uses yaml storage')
    const d = await plur.learn('plur uses json storage')
    const { records } = await plur.recordTensions([pairOf(a, b), pairOf(c, d)])
    plur.dismissTension(records[1].id)

    expect(plur.listTensions({ status: ['detected'] })).toHaveLength(1)
    expect(plur.listTensions({ status: ['dismissed'] })).toHaveLength(1)
    expect(plur.listTensions()).toHaveLength(2)
  })
})

describe('tension id + category helpers (#181)', () => {
  it('generateTensionId numbers per day', () => {
    const now = new Date('2026-07-03T10:00:00Z')
    expect(generateTensionId([], now)).toBe('T-2026-0703-001')
    const existing = [
      { id: 'T-2026-0703-002' }, { id: 'T-2026-0702-009' },
    ] as any
    expect(generateTensionId(existing, now)).toBe('T-2026-0703-003')
  })

  it('tensionPairKey is order-independent', () => {
    expect(tensionPairKey('B', 'A')).toBe(tensionPairKey('A', 'B'))
  })

  it('categorize: "(not X)" pattern → superseded', () => {
    expect(categorizeTension('war analysis uses 9 agents (not 5)', 'war analysis uses 5 agents')).toBe('superseded')
  })

  it('categorize: different recorded dates → temporal', () => {
    const a = { id: 'ENG-2026-0407-001', temporal: { learned_at: '2026-04-07' } } as unknown as Engram
    const b = { id: 'ENG-2026-0413-002', temporal: { learned_at: '2026-04-13' } } as unknown as Engram
    expect(categorizeTension('ceasefire holds', 'ceasefire collapsed', a, b)).toBe('temporal')
  })

  it('categorize: same-day or undatable → factual', () => {
    const a = { id: 'ENG-2026-0407-001' } as unknown as Engram
    const b = { id: 'ENG-2026-0407-002' } as unknown as Engram
    expect(categorizeTension('cli is v1', 'cli is v2', a, b)).toBe('factual')
    expect(categorizeTension('cli is v1', 'cli is v2')).toBe('factual')
  })
})

describe('scan suppression via recorded pairs (#181)', () => {
  let dir: string
  let plur: Plur

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'plur-tension-sup-'))
    plur = new Plur({ path: dir })
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('recorded pairs are excluded from future scans (no LLM call)', async () => {
    const a = await plur.learn('plur cli version is 0.3.0')
    const b = await plur.learn('plur cli version is 0.8.2')
    await plur.recordTensions([pairOf(a, b)])

    const llm = vi.fn(async () => 'CONTRADICTS: yes\nCONFIDENCE: 1.0\nREASON: versions differ.')
    const result = await scanForTensions(await plur.list(), llm, {
      exclude_pairs: new Set(plur.suppressedTensionPairKeys()),
    })
    expect(result.pairs_checked).toBe(0)
    expect(llm).not.toHaveBeenCalled()
  })

  it('dismissed pairs stay suppressed', async () => {
    const a = await plur.learn('plur cli version is 0.3.0')
    const b = await plur.learn('plur cli version is 0.8.2')
    const { records } = await plur.recordTensions([pairOf(a, b)])
    plur.dismissTension(records[0].id)

    expect(plur.suppressedTensionPairKeys()).toContain(tensionPairKey(a.id, b.id))
  })

  it('relations.conflicts no longer exempts a pair from judging (audit C1)', () => {
    // Importer-written conflict suspects must reach the LLM judge.
    const mk = (id: string, statement: string, conflicts: string[] = []): Engram => ({
      id, statement,
      version: 2, status: 'active', consolidated: false, type: 'behavioral',
      scope: 'global', visibility: 'private',
      activation: { retrieval_strength: 0.7, storage_strength: 1, frequency: 0, last_accessed: '2026-07-01' },
      feedback_signals: { positive: 0, negative: 0, neutral: 0 },
      knowledge_type: { memory_class: 'semantic', cognitive_level: 'remember' },
      knowledge_anchors: [], associations: [], derivation_count: 1, tags: [],
      content_hash: id, commitment: 'leaning', engram_version: 1, episode_ids: [], polarity: null,
      ...(conflicts.length > 0 ? { relations: { broader: [], narrower: [], related: [], conflicts } } : {}),
    } as unknown as Engram)

    const a = mk('E1', 'plur search uses BM25.', ['E2'])
    const b = mk('E2', 'plur search uses embeddings.')
    expect(getCandidatePairs([a, b])).toHaveLength(1)

    // …but a recorded pair IS excluded:
    expect(getCandidatePairs([a, b], { exclude_pairs: new Set([tensionPairKey('E1', 'E2')]) })).toHaveLength(0)
  })
})

describe('confirm / dismiss / resolve (#181)', () => {
  let dir: string
  let plur: Plur

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'plur-tension-res-'))
    plur = new Plur({ path: dir })
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  async function seed(): Promise<{ id: string; a: Engram; b: Engram }> {
    const a = await plur.learn('plur cli version is 0.3.0')
    const b = await plur.learn('plur cli version is 0.8.2')
    const { records } = await plur.recordTensions([pairOf(a, b)])
    return { id: records[0].id, a: a as Engram, b: b as Engram }
  }

  it('confirm marks a detected tension confirmed', async () => {
    const { id } = await seed()
    const record = plur.confirmTension(id)
    expect(record.status).toBe('confirmed')
    expect(plur.listTensions({ status: ['confirmed'] })).toHaveLength(1)
  })

  it('dismiss works from detected and confirmed', async () => {
    const { id } = await seed()
    plur.confirmTension(id)
    const record = plur.dismissTension(id)
    expect(record.status).toBe('dismissed')
  })

  it('resolve picks a winner, retires the loser, stamps the record', async () => {
    const { id, a, b } = await seed()
    const { record, retired_id } = await plur.resolveTension(id, b.id)

    expect(record.status).toBe('resolved')
    expect(record.resolved_by).toBe(b.id)
    expect(record.resolved_at).toBeTruthy()
    expect(retired_id).toBe(a.id)

    const loser = await new Plur({ path: dir }).rowForChange(a.id)
    expect(loser?.status).toBe('retired')
    expect(loser?.rationale).toContain(id)
    // Winner untouched
    expect((await plur.getById(b.id))?.status).toBe('active')
  })

  it('resolve retires a multiply-learned loser outright (no reference-count games)', async () => {
    const a = await plur.learn('plur cli version is 0.3.0')
    await plur.learn('plur cli version is 0.3.0', { scope: 'project:other' }) // bump write_count
    const b = await plur.learn('plur cli version is 0.8.2')
    const aStored = await plur.getById(a.id)
    assert(aStored !== null, 'seed engram a was not stored')
    const { records } = await plur.recordTensions([pairOf(aStored, b)])

    await plur.resolveTension(records[0].id, b.id)
    expect((await plur.rowForChange(a.id))?.status).toBe('retired')
  })

  it('resolve rejects a winner outside the pair', async () => {
    const { id } = await seed()
    const c = await plur.learn('unrelated statement about storage')
    await expect(plur.resolveTension(id, c.id)).rejects.toThrow(/not part of tension/)
  })

  it('terminal states are enforced', async () => {
    const { id, b } = await seed()
    await plur.resolveTension(id, b.id)
    expect(() => plur.confirmTension(id)).toThrow(/already resolved/)
    expect(() => plur.dismissTension(id)).toThrow(/already resolved/)
    await expect(plur.resolveTension(id, b.id)).rejects.toThrow(/already resolved/)
  })

  it('unknown tension ids throw', () => {
    expect(() => plur.confirmTension('T-0000-0000-001')).toThrow(/not found/)
  })
})

describe('injection warnings (#181, audit item 4)', () => {
  let dir: string
  let plur: Plur

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'plur-tension-inj-'))
    plur = new Plur({ path: dir })
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('confirmed tension warns when either side injects', async () => {
    // pinned → bypasses the relevance gate, so injection is deterministic
    const a = await plur.learn('use tabs for indentation in this repo', { pinned: true })
    const b = await plur.learn('completely unrelated fact about databases')
    const { records } = await plur.recordTensions([pairOf(a, b)])
    plur.confirmTension(records[0].id)

    const result = await plur.inject('anything at all')
    expect(result.injected_ids).toContain(a.id)
    expect(result.warnings).toBeDefined()
    expect(result.warnings![0]).toContain(records[0].id)
    expect(result.warnings![0]).toMatch(/contradicts/)
  })

  it('detected tension warns only when BOTH sides inject', async () => {
    const a = await plur.learn('use tabs for indentation in this repo', { pinned: true })
    const b = await plur.learn('completely unrelated fact about databases')
    await plur.recordTensions([pairOf(a, b)])

    const oneSide = await plur.inject('anything at all')
    expect(oneSide.injected_ids).toContain(a.id)
    expect(oneSide.warnings).toBeUndefined()

    // Pin the other side too — now both inject and the warning fires
    const bStored = await plur.getById(b.id)
    assert(bStored !== null, 'seed engram b was not stored')
    await plur.updateEngram({ ...bStored, pinned: true })
    const bothSides = await plur.inject('anything at all')
    expect(bothSides.injected_ids).toEqual(expect.arrayContaining([a.id, b.id]))
    expect(bothSides.warnings).toBeDefined()
    expect(bothSides.warnings![0]).toMatch(/Tension T-/)
  })

  it('resolved and dismissed tensions never warn', async () => {
    const a = await plur.learn('use tabs for indentation in this repo', { pinned: true })
    const b = await plur.learn('use spaces for indentation in this repo', { pinned: true })
    const { records } = await plur.recordTensions([pairOf(a, b)])
    plur.dismissTension(records[0].id)

    const result = await plur.inject('anything at all')
    expect(result.warnings).toBeUndefined()
  })
})

describe('lock-escalation gate (#181, audit item 3)', () => {
  let dir: string
  let plur: Plur

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'plur-tension-lock-'))
    plur = new Plur({ path: dir })
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  const STMT = 'deploy platform is fly.io for all services'

  /** Drive cross-scope recurrence to the point where the NEXT hit would lock. */
  async function escalateToDecided(): Promise<Engram> {
    await plur.learn(STMT, { scope: 'project:a' })            // create (leaning)
    // Personal saves drive the ladder: since decision A1 (2026-09-29) a shared
    // save is credited, never absorbed, so `project:b`/`project:c` saves would
    // each write their own engram and return it.
    await plur.learn(STMT, { scope: 'user:b' })               // recurrence 1 — no escalation
    const e = await plur.learn(STMT, { scope: 'user:c' })     // recurrence 2 — leaning → decided
    expect((await plur.getById(e.id) as any).commitment).toBe('decided')
    return e as Engram
  }

  it('without a tension, the next cross-scope hit locks (baseline #176 behavior)', async () => {
    const e = await escalateToDecided()
    // A personal save: since #1268 a shared save only credits the (now global)
    // engram and never locks it, which would mask what these tests measure.
    await plur.learn(STMT, { scope: 'local' })                // recurrence 3 — decided → locked
    expect((await plur.getById(e.id) as any).commitment).toBe('locked')
  })

  it('an unresolved tension blocks the decided → locked step', async () => {
    const e = await escalateToDecided()
    const rival = await plur.learn('deploy platform is render.com for all services')
    const eStored = await plur.getById(e.id)
    assert(eStored !== null, 'escalated engram was not stored')
    await plur.recordTensions([pairOf(eStored, rival)])

    await plur.learn(STMT, { scope: 'local' })                // recurrence 3 — capped (personal save, #1268)
    expect((await plur.getById(e.id) as any).commitment).toBe('decided')
  })

  it('resolving the tension re-opens the path to locked', async () => {
    const e = await escalateToDecided()
    const rival = await plur.learn('deploy platform is render.com for all services')
    const eStored = await plur.getById(e.id)
    assert(eStored !== null, 'escalated engram was not stored')
    const { records } = await plur.recordTensions([pairOf(eStored, rival)])

    await plur.learn(STMT, { scope: 'local' })                // blocked (personal save, #1268)
    expect((await plur.getById(e.id) as any).commitment).toBe('decided')

    await plur.resolveTension(records[0].id, e.id)            // engram wins
    await plur.learn(STMT, { scope: 'user:e' })               // next hit locks
    expect((await plur.getById(e.id) as any).commitment).toBe('locked')
  })
})

describe('concurrent resolution cannot retire both engrams (#813, audit finding 5)', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'plur-tension-race-')) })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

  it('lets exactly one opposite-winner resolution win, and the winner stays active', async () => {
    // Before the fix, validation was a PRE-LOCK read via listTensions() and the
    // retire and the tension update were separate critical sections with no
    // revalidation. Two concurrent calls picking opposite winners both read
    // "unresolved", each retired the other's choice, and the last tension write
    // merely chose which of two RETIRED engrams was labelled the winner.
    // Reproduced: calls-succeeded=2, active-engrams=0, winner RETIRED.
    const plur = new Plur({ path: dir, autoDiscover: false })
    const a = await plur.learn('deploys happen on fridays', { scope: 'local' })
    const b = await plur.learn('deploys never happen on fridays', { scope: 'local' })

    saveTensions(join(dir, 'tensions.yaml'), [{
      id: 'T-2026-0802-001',
      engram_a: a.id, engram_b: b.id,
      statement_a: a.statement, statement_b: b.statement,
      confidence: 0.9, reason: 'test', detected_at: new Date().toISOString(),
      status: 'detected', resolved_by: null, resolved_at: null, category: 'factual',
    } as never])

    const results = await Promise.allSettled([
      plur.resolveTension('T-2026-0802-001', a.id),
      plur.resolveTension('T-2026-0802-001', b.id),
    ])
    const succeeded = results.filter(r => r.status === 'fulfilled').length
    expect(succeeded, 'both opposite-winner resolutions succeeded').toBe(1)

    const active = (await plur.list()).filter(e => (e.id === a.id || e.id === b.id) && e.status === 'active')
    expect(active, 'both engrams were retired').toHaveLength(1)

    const record = loadTensions(join(dir, 'tensions.yaml'))[0]
    expect(record.status).toBe('resolved')
    expect(active[0].id, 'the recorded winner is not the engram that survived').toBe(record.resolved_by)
  }, 30_000)

  it('carries quarantined tension records through an unrelated mutation', async () => {
    // _mutateTension loaded valid-only and saved without the quarantined set,
    // which would have deleted schema-invalid records on any confirm/dismiss.
    const plur = new Plur({ path: dir, autoDiscover: false })
    const a = await plur.learn('one statement', { scope: 'local' })
    const b = await plur.learn('another statement', { scope: 'local' })
    const path = join(dir, 'tensions.yaml')
    saveTensions(path, [{
      id: 'T-2026-0802-002',
      engram_a: a.id, engram_b: b.id,
      statement_a: a.statement, statement_b: b.statement,
      confidence: 0.9, reason: 'test', detected_at: new Date().toISOString(),
      status: 'detected', resolved_by: null, resolved_at: null, category: 'factual',
    } as never], [{ id: 'T-BROKEN', nonsense: true }])

    plur.confirmTension('T-2026-0802-002')

    const raw = readFileSync(path, 'utf8')
    expect(raw, 'the quarantined record was deleted by an unrelated mutation').toContain('T-BROKEN')
  })
})
