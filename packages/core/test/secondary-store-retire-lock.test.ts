/**
 * Retiring an engram in a SECONDARY store must hold that store's lock.
 *
 * `forget()` and `_retireEngramForResolution()` both do load -> mutate ->
 * `_writeEngrams`, and `_writeEngrams` replaces the WHOLE file. Neither took
 * the secondary store's lock, so two processes acting on one shared team store
 * did not merely lose an update — whichever wrote second dropped every change
 * the other had committed in between.
 *
 * Same defect already fixed for `feedback()` and `_recordCrossScopeRecurrence()`.
 * These two sites were missed, and a brace-accurate scan of every
 * `_writeEngrams` call site is what found them: a line-proximity scan reports
 * them as locked, because each sits ~40 lines below the lock belonging to its
 * own method's PRIMARY branch.
 *
 * Two sites in that file are deliberately NOT locked and must stay that way —
 * `_recordDuplicate` and `_recordCrossScopeRecurrence` write to the primary
 * store and every caller already holds that lock. `withAsyncLock` is not
 * reentrant, so "fixing" them would deadlock rather than protect anything.
 *
 * Note for anyone extending this file: `learn()` writes ONLY to the primary
 * store. A secondary store is populated on disk and reached by namespaced id,
 * which is why the fixtures below write YAML directly.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import yaml from 'js-yaml'
import { Plur } from '../src/index.js'
import { storePrefix } from '../src/engrams.js'
import { existsSync as regExists, readFileSync as regRead, writeFileSync as regWrite } from 'fs'
import { basename as regBasename, dirname as regDirname, join as regJoin } from 'path'
import regYaml from 'js-yaml'

/**
 * #2093: only a pack the registry lists is loaded. The packs here are placed
 * by hand to reach the loader's own checks, so each gets the registry row an
 * install writes: a registered pack whose files changed on disk afterwards.
 */
function registerPlacedPack(packDir: string, name: string = regBasename(packDir), dir: string | undefined = regBasename(packDir)): void {
  const reg = regJoin(regDirname(packDir), 'registry.yaml')
  const doc = (regExists(reg) ? regYaml.load(regRead(reg, 'utf8')) : null) as { packs: Array<Record<string, unknown>> } | null
  const packs = (doc?.packs ?? []).filter(r => r.dir !== dir || dir === undefined)
  packs.push({ name, ...(dir !== undefined ? { dir } : {}), installed_at: '2026-01-01T00:00:00.000Z', source: packDir, integrity: 'sha256:0' })
  regWrite(reg, regYaml.dump({ packs }))
}


const TIMEOUT = 60_000
const SCOPE = 'datafund'

function makeEngram(id: string, statement: string) {
  return {
    id, version: 2, status: 'active', consolidated: false, type: 'behavioral',
    scope: 'global', visibility: 'private', statement,
    activation: { retrieval_strength: 0.7, storage_strength: 1.0, frequency: 0, last_accessed: '2026-07-28' },
    feedback_signals: { positive: 0, negative: 0, neutral: 0 },
    associations: [], derivation_count: 1, tags: [], pack: null, abstract: null,
    derived_from: null, reference_count: 1, sources: [],
  }
}

describe('secondary-store retire holds the secondary lock', () => {
  let dirA: string
  let dirB: string
  let storeDir: string
  let storePath: string
  const ids = ['ENG-2026-0728-001', 'ENG-2026-0728-002', 'ENG-2026-0728-003', 'ENG-2026-0728-004']
  // Namespaced form: the store prefix is injected INTO the id
  // (ENG-DFD-2026-...), it is not a `scope:` prefix. Derived rather than
  // hardcoded so a change to storePrefix() fails here loudly.
  const ns = (id: string) => id.replace(/^ENG-/, `ENG-${storePrefix(SCOPE)}-`)

  /** Two Plur instances with DIFFERENT primary paths sharing one secondary store. */
  function makePair() {
    const cfg = yaml.dump({ stores: [{ path: storePath, scope: SCOPE, readonly: false }], index: false })
    writeFileSync(join(dirA, 'config.yaml'), cfg)
    writeFileSync(join(dirB, 'config.yaml'), cfg)
    return [new Plur({ path: dirA }), new Plur({ path: dirB })] as const
  }

  const readStore = () => (yaml.load(readFileSync(storePath, 'utf8')) as { engrams: Array<Record<string, unknown>> }).engrams

  beforeEach(() => {
    dirA = mkdtempSync(join(tmpdir(), 'plur-sec-a-'))
    dirB = mkdtempSync(join(tmpdir(), 'plur-sec-b-'))
    storeDir = mkdtempSync(join(tmpdir(), 'plur-sec-store-'))
    storePath = join(storeDir, 'team.yaml')
    writeFileSync(storePath, yaml.dump({ engrams: ids.map((id, i) => makeEngram(id, `team convention number ${i}`)) }))
    writeFileSync(join(dirA, 'engrams.yaml'), 'engrams: []\n')
    writeFileSync(join(dirB, 'engrams.yaml'), 'engrams: []\n')
  })

  afterEach(() => {
    for (const d of [dirA, dirB, storeDir]) if (d) rmSync(d, { recursive: true, force: true })
  })

  it('two concurrent forgets of DIFFERENT engrams both land', async () => {
    // The core of it. Unlocked, both load the same snapshot and both write the
    // whole file back, so the second write erases the first retirement.
    const [p1, p2] = makePair()
    await p1.ready()
    await p2.ready()

    await Promise.all([p1.forget(ns(ids[0]), 'a'), p2.forget(ns(ids[1]), 'b')])

    const after = readStore()
    const retired = after.filter(e => e.status === 'retired').map(e => e.id)
    expect(
      retired.sort(),
      'one of the two concurrent retires was erased by the other whole-file write',
    ).toEqual([ids[0], ids[1]])
  }, TIMEOUT)

  it('a concurrent forget and feedback do not erase each other', async () => {
    // Cross-method: `feedback()` on a secondary store was locked already,
    // `forget()` was not — so the lock only helped if BOTH sides took it.
    const [p1, p2] = makePair()
    await p1.ready()
    await p2.ready()

    await Promise.all([p1.forget(ns(ids[0]), 'obsolete'), p2.feedback(ns(ids[2]), 'positive')])

    const after = readStore()
    const forgotten = after.find(e => e.id === ids[0])
    const rated = after.find(e => e.id === ids[2]) as { feedback_signals?: { positive?: number } }
    expect(forgotten?.status, 'the retire was lost').toBe('retired')
    expect(rated?.feedback_signals?.positive, 'the feedback increment was lost').toBe(1)
  }, TIMEOUT)

  it('nothing unrelated is dropped from the store', async () => {
    const [p1, p2] = makePair()
    await p1.ready()
    await p2.ready()
    await Promise.all([p1.forget(ns(ids[0]), 'a'), p2.forget(ns(ids[1]), 'b')])
    expect(
      readStore().map(e => e.id).sort(),
      'engrams nobody touched disappeared — the whole-file replace ran on a stale snapshot',
    ).toEqual([...ids].sort())
  }, TIMEOUT)

  it('a single forget still works — the lock must not skip the write', async () => {
    // Guards against "take the lock and do nothing" satisfying everything above.
    const [p1] = makePair()
    await p1.ready()
    await p1.forget(ns(ids[0]), 'obsolete')
    expect(readStore().find(e => e.id === ids[0])?.status).toBe('retired')
  }, TIMEOUT)
})

/**
 * The same defect in installed PACKS.
 *
 * `_feedbackPack` did load -> mutate -> `packStore.save(engrams)` with no lock,
 * and `save()` replaces the whole pack file. Packs are shared by every agent on
 * the machine, so this is exactly the concurrency it misses: two processes
 * rating different engrams in one pack, and whichever writes second drops the
 * other's increment.
 */
describe('pack feedback holds the pack file lock', () => {
  let dirA: string
  let dirB: string
  const ids = ['ENG-2026-0728-701', 'ENG-2026-0728-702']

  function installPack(dir: string, packHome: string) {
    const packDir = join(packHome, 'packs', 'teampack')
    mkdirSync(packDir, { recursive: true })
    writeFileSync(join(packDir, 'SKILL.md'), '---\nname: teampack\nversion: "1.0"\n---\n')
    registerPlacedPack(packDir)
    writeFileSync(join(packDir, 'engrams.yaml'),
      yaml.dump({ engrams: ids.map((id, i) => makeEngram(id, `pack convention ${i}`)) }))
    return join(packDir, 'engrams.yaml')
  }

  let packFile: string
  let shared: string

  beforeEach(() => {
    shared = mkdtempSync(join(tmpdir(), 'plur-packshare-'))
    dirA = shared
    dirB = shared // one PLUR_PATH: packs live under it and are shared
    writeFileSync(join(shared, 'engrams.yaml'), 'engrams: []\n')
    packFile = installPack(shared, shared)
  })

  afterEach(() => { if (shared) rmSync(shared, { recursive: true, force: true }) })

  it('two concurrent feedbacks on different pack engrams both land', async () => {
    const p1 = new Plur({ path: dirA })
    const p2 = new Plur({ path: dirB })
    await p1.ready()
    await p2.ready()

    await Promise.all([p1.feedback(ids[0], 'positive'), p2.feedback(ids[1], 'positive')])

    const projFile = join(shared, 'packs', 'projected-engrams.yaml')
    const after = (yaml.load(readFileSync(projFile, 'utf8')) as { engrams: Array<Record<string, any>> }).engrams
    expect(
      after.map(e => e.feedback_signals?.positive ?? 0),
      'one increment was erased by the other whole-file write',
    ).toEqual([1, 1])
    // Pack artifact stays immutable on disk (#1023)
    const artifact = (yaml.load(readFileSync(packFile, 'utf8')) as { engrams: Array<Record<string, any>> }).engrams
    expect(artifact.map(e => e.feedback_signals?.positive ?? 0)).toEqual([0, 0])
  }, TIMEOUT)

  it('a single pack feedback still persists — the lock must not skip the write', async () => {
    const p1 = new Plur({ path: dirA })
    await p1.ready()
    await p1.feedback(ids[0], 'positive')
    const rated = await p1.getById(ids[0])
    expect(rated?.feedback_signals?.positive).toBe(1)
    const artifact = (yaml.load(readFileSync(packFile, 'utf8')) as { engrams: Array<Record<string, any>> }).engrams
    expect(artifact.find(e => e.id === ids[0])?.feedback_signals?.positive ?? 0).toBe(0)
  }, TIMEOUT)
})
