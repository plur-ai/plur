/**
 * One clock: `new Plur({ now })`.
 *
 * The engine reads the time through one function. Given a fixed instant it
 * stamps that instant on what it writes, and decay and validity are evaluated
 * against it, so a test can move time without waiting and without faking
 * `Date`. Locks, backups and deadlines keep real time: see
 * clock-real-time.test.ts.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import * as yaml from 'js-yaml'
import { Plur } from '../src/index.js'
import { resolveClock } from '../src/clock.js'
import { evaluationInstant } from '../src/validity.js'
import { readHistory } from '../src/history.js'
import { decayedStrength } from '../src/decay.js'
import { fadedStrength } from '../src/feedback-order.js'
import { scoreEngram } from '../src/inject.js'
import { EngramSchema } from '../src/schemas/engram.js'
import { changeJournalPath } from '../src/change-journal.js'
import { fuseLegs } from '../src/hybrid-search.js'
import { applyIntentRouting } from '../src/intent/apply.js'
import { PIN_AUDIT_PROPOSAL_KIND, PIN_AUDIT_PROPOSAL_VERSION, type PinAuditProposal } from '../src/pin-audit.js'

const DAY_MS = 86_400_000
/** A fixed instant well in the past, so nothing here can pass by coincidence with today. */
const T0 = '2021-03-04T05:06:07.000Z'
const T0_MS = Date.parse(T0)

let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'plur-clock-')) })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

describe('resolveClock', () => {
  it('reads real time when nothing is given', () => {
    const before = Date.now()
    const at = resolveClock()().getTime()
    expect(at).toBeGreaterThanOrEqual(before)
    expect(at).toBeLessThanOrEqual(Date.now())
  })

  it('reads real time for an empty string', () => {
    const before = Date.now()
    const at = resolveClock('')().getTime()
    expect(at).toBeGreaterThanOrEqual(before)
    expect(at).toBeLessThanOrEqual(Date.now())
  })

  it('a string or a Date is that instant on every reading', () => {
    for (const fixed of [T0, new Date(T0)]) {
      const clock = resolveClock(fixed)
      expect(clock().toISOString()).toBe(T0)
      expect(clock().toISOString()).toBe(T0)
    }
  })

  it('a reading cannot be changed through the Date it returned or the Date it was given', () => {
    const given = new Date(T0)
    const clock = resolveClock(given)
    clock().setUTCFullYear(1999)
    given.setUTCFullYear(1999)
    expect(clock().toISOString()).toBe(T0)
  })

  it('a date-only string is the start of that day in UTC, and a time with no zone is UTC', () => {
    expect(resolveClock('2021-03-04')().toISOString()).toBe('2021-03-04T00:00:00.000Z')
    expect(resolveClock('2021-03-04T05:06:07')().toISOString()).toBe(T0)
    expect(resolveClock('2021-03-04T07:06:07+02:00')().toISOString()).toBe(T0)
  })

  it('a function is called on every reading', () => {
    let ms = T0_MS
    const clock = resolveClock(() => new Date(ms))
    expect(clock().getTime()).toBe(T0_MS)
    ms += DAY_MS
    expect(clock().getTime()).toBe(T0_MS + DAY_MS)
  })

  it.each(['not-a-date', '2021-99-99', '1', 'March 4 2021'])('refuses %j with a RangeError that names it', (bad) => {
    expect(() => resolveClock(bad)).toThrow(RangeError)
    expect(() => resolveClock(bad)).toThrow(bad)
  })

  it('refuses an invalid Date', () => {
    expect(() => resolveClock(new Date('nope'))).toThrow(RangeError)
  })
})

describe('the empty time string means now (one rule for the option and evaluationInstant)', () => {
  it("new Plur({ now: '' }) stamps real time", async () => {
    const plur = new Plur({ path: dir, now: '' })
    const before = Date.now()
    const engram = await plur.learn('The deploy runbook lives in the ops wiki', { scope: 'global' })
    const stamped = Date.parse(engram.created_at!)
    expect(stamped).toBeGreaterThanOrEqual(before)
    expect(stamped).toBeLessThanOrEqual(Date.now())
  })

  it("evaluationInstant('') is the present moment", () => {
    const before = Date.now()
    const at = evaluationInstant('')
    expect(at).toBeGreaterThanOrEqual(before)
    expect(at).toBeLessThanOrEqual(Date.now())
  })

  it("new Plur({ now: 'not-a-date' }) throws a RangeError naming the value", () => {
    expect(() => new Plur({ path: dir, now: 'not-a-date' })).toThrow(RangeError)
    expect(() => new Plur({ path: dir, now: 'not-a-date' })).toThrow(/not-a-date/)
  })
})

describe('learn at a fixed now', () => {
  it('stamps that instant on the memory and its history event, and the id carries that date', async () => {
    const plur = new Plur({ path: dir, now: T0 })
    const engram = await plur.learn('The deploy runbook lives in the ops wiki', { scope: 'global' })

    expect(engram.id).toMatch(/^ENG-2021-03-04-\d{3}$/)
    expect(engram.created_at).toBe(T0)
    expect(engram.updated_at).toBe(T0)
    expect(engram.activation.last_accessed).toBe('2021-03-04')
    expect((engram as { sources?: Array<{ stored_at: string }> }).sources?.[0].stored_at).toBe(T0)

    const stored = await plur.getById(engram.id)
    expect(stored?.created_at).toBe(T0)

    const events = readHistory(dir, '2021-03')
    const created = events.filter(e => e.event === 'engram_created')
    expect(created).toHaveLength(1)
    expect(created[0].engram_id).toBe(engram.id)
    expect(created[0].timestamp).toBe(T0)
  })

  it('two memories on the same clock day take consecutive ids of that day', async () => {
    const plur = new Plur({ path: dir, now: T0 })
    const a = await plur.learn('The deploy runbook lives in the ops wiki', { scope: 'global' })
    const b = await plur.learn('The staging database lives on host bravo', { scope: 'global' })
    expect([a.id, b.id]).toEqual(['ENG-2021-03-04-001', 'ENG-2021-03-04-002'])
  })

  it('a rating, an update and a forget are stamped by the clock as it moves', async () => {
    let ms = T0_MS
    const plur = new Plur({ path: dir, now: () => new Date(ms) })
    const engram = await plur.learn('The deploy runbook lives in the ops wiki', { scope: 'global' })

    ms = T0_MS + 3 * DAY_MS
    await plur.feedback(engram.id, 'positive')
    expect((await plur.getById(engram.id))?.activation.last_accessed).toBe('2021-03-07')

    ms = T0_MS + 5 * DAY_MS
    await plur.forget(engram.id, 'moved')
    const retired = (await plur.list()).find(e => e.id === engram.id)
    expect(retired).toBeUndefined()

    const events = readHistory(dir, '2021-03')
    expect(events.map(e => [e.event, e.timestamp])).toEqual([
      ['engram_created', T0],
      ['feedback_received', new Date(T0_MS + 3 * DAY_MS).toISOString()],
      ['engram_retired', new Date(T0_MS + 5 * DAY_MS).toISOString()],
    ])
    const raw = yaml.load(readFileSync(join(dir, 'engrams.yaml'), 'utf8')) as { engrams: Array<{ updated_at: string }> }
    expect(raw.engrams[0].updated_at).toBe(new Date(T0_MS + 5 * DAY_MS).toISOString())
  })

  it('a recall refreshes last_accessed to the clock day', async () => {
    let ms = T0_MS
    const plur = new Plur({ path: dir, now: () => new Date(ms) })
    const engram = await plur.learn('The deploy runbook lives in the ops wiki', { scope: 'global' })
    ms = T0_MS + 10 * DAY_MS
    const found = await plur.recall('deploy runbook')
    expect(found.map(e => e.id)).toContain(engram.id)
    expect((await plur.getById(engram.id))?.activation.last_accessed).toBe('2021-03-14')
  })
})

describe('changes made through the change journal are stamped by the clock', () => {
  it('a journalled change carries the clock in its id, its begin and committed lines, and the rows it stamps', async () => {
    const plur = new Plur({ path: dir, now: T0, autoDiscover: false })
    const engram = await plur.learn('Use pnpm, not npm, in this repository', { scope: 'global' })
    const change = plur.beginChange('test.edit')
    expect(change.id).toMatch(/^CHG-20210304T050607Z-/)
    const record = await change.apply(tx => { tx.put({ ...tx.get(engram.id)!, tags: ['touched'] }) })
    expect(record.at).toBe(T0)
    const lines = readFileSync(changeJournalPath(dir), 'utf8').trim().split('\n').map(l => JSON.parse(l) as { state: string; at: string })
    expect(lines.map(l => [l.state, l.at])).toEqual([['begun', T0], ['committed', T0]])
  })

  it('applying a pin audit stamps updated_at with the clock', async () => {
    let ms = T0_MS
    const plur = new Plur({ path: dir, now: () => new Date(ms), autoDiscover: false, actor: 'owner' })
    const pin = await plur.learn('Deploy the docs site from the docs branch only', { scope: 'global', pinned: true })
    expect((await plur.getById(pin.id))?.pinned).toBe(true)
    ms = T0_MS + 2 * DAY_MS
    const proposal: PinAuditProposal = {
      kind: PIN_AUDIT_PROPOSAL_KIND, version: PIN_AUDIT_PROPOSAL_VERSION, created_at: new Date(ms).toISOString(), unanswered: [],
      items: [{ id: pin.id, statement: pin.statement, cost: 10, prohibition: false, classification: 'situational', action: 'unpin' }],
    }
    const res = await plur.applyPinAudit(proposal, { actor: 'owner' })
    expect(res.outcomes.map(o => o.status)).toEqual(['applied'])
    const after = (await plur.getById(pin.id))!
    expect(after.pinned).toBeUndefined()
    expect(after.updated_at).toBe(new Date(T0_MS + 2 * DAY_MS).toISOString())
  })
})

// --- Decay ---

const PROMPT = 'deploy the billing service rollout'
const WORDS = new Set(PROMPT.split(/\W+/).filter(w => w.length > 2))

const mk = (id: string, statement: string, strength: number, lastAccessed: string, commitment: string) =>
  EngramSchema.parse({
    id, statement, type: 'behavioral', scope: 'global', status: 'active', version: 2, tags: [],
    commitment,
    ...(commitment === 'locked' ? { locked_reason: 'test', locked_at: '2020-01-01T00:00:00.000Z' } : {}),
    temporal: { learned_at: '2020-01-01T00:00:00.000Z' },
    activation: { retrieval_strength: strength, storage_strength: 1, frequency: 0, last_accessed: lastAccessed },
  })

/** An unused memory at 0.9, and a locked one at 0.7 that does not fade: the yardstick. */
function seedDecayStore(): { fading: string; locked: string } {
  const fading = mk('ENG-2021-03-04-001', 'Deploy the billing service rollout using plan alpha', 0.9, T0, 'decided')
  const locked = mk('ENG-2021-03-04-002', 'Deploy the billing service rollout using plan bravo', 0.7, T0, 'locked')
  writeFileSync(join(dir, 'engrams.yaml'), yaml.dump({ engrams: [fading, locked] }))
  return { fading: fading.id, locked: locked.id }
}

async function injectedOrder(plur: Plur): Promise<string[]> {
  return (await plur.inject(PROMPT, { scope: 'global' })).injected_ids
}

describe('decay follows the clock', () => {
  it('a memory unused for N clock days has the strength the decay formula gives for N days', () => {
    const engram = mk('ENG-2021-03-04-001', 'Deploy the billing service rollout using plan alpha', 0.9, T0, 'decided')
    for (const days of [0, 1, 30, 60, 180]) {
      const at = new Date(T0_MS + days * DAY_MS)
      expect(fadedStrength(engram, at)).toBeCloseTo(decayedStrength(0.9, days), 12)
      const score = (now: Date) => scoreEngram(engram as never, PROMPT, WORDS, [], undefined, false, undefined, now)
      expect(score(at) / score(new Date(T0_MS))).toBeCloseTo(decayedStrength(0.9, days) / 0.9, 12)
    }
  })

  it('with the clock frozen at the last use, the memory keeps its strength however much real time has passed', async () => {
    const ids = seedDecayStore()
    // Years of real time lie between T0 and today. On real time the unused
    // 0.9 would have faded to the floor and the locked 0.7 would lead.
    const plur = new Plur({ path: dir, now: T0 })
    const order = await injectedOrder(plur)
    expect(order).toEqual(expect.arrayContaining([ids.fading, ids.locked]))
    expect(order.indexOf(ids.fading)).toBeLessThan(order.indexOf(ids.locked))
  })

  it('with the clock moved 60 days on and no real time passing, the unused memory has faded behind the locked one', async () => {
    const ids = seedDecayStore()
    const plur = new Plur({ path: dir, now: new Date(T0_MS + 60 * DAY_MS) })
    const order = await injectedOrder(plur)
    expect(order).toEqual(expect.arrayContaining([ids.fading, ids.locked]))
    // 0.05 + 0.85·e^(−0.05·60) ≈ 0.092, against a locked 0.7.
    expect(decayedStrength(0.9, 60)).toBeLessThan(0.7)
    expect(order.indexOf(ids.locked)).toBeLessThan(order.indexOf(ids.fading))
  })
})

describe('recency in recall ranking follows the time it is given', () => {
  it('equal matches are ordered by strength as faded at that time', () => {
    const fading = mk('ENG-2021-03-04-001', 'Deploy the billing service rollout using plan alpha', 0.9, T0, 'decided')
    const locked = mk('ENG-2021-03-04-002', 'Deploy the billing service rollout using plan bravo', 0.7, T0, 'locked')
    const hits = [locked, fading].map(engram => ({ engram, score: 3, coverage: 1 }))
    const order = (now: Date) => fuseLegs(hits, [], 60, now).map(f => f.engram.id)
    expect(order(new Date(T0_MS))).toEqual([fading.id, locked.id])
    expect(order(new Date(T0_MS + 60 * DAY_MS))).toEqual([locked.id, fading.id])
  })

  it('the recency boost of intent routing is measured to that time', () => {
    const profile = { bm25Weight: 1, vectorWeight: 1, recencyBoost: 1.5, episodeBoost: 1, entityBoost: 1 }
    const old = new Date(T0_MS - 400 * DAY_MS).toISOString()
    const candidates = Array.from({ length: 10 }, (_, i) =>
      mk(`ENG-2021-03-04-0${10 + i}`, `Ranked statement number ${i}`, 0.7, i === 1 ? T0 : old, 'decided'))
    const ids = candidates.map(e => e.id)
    // Used a moment ago by that clock: the second candidate overtakes the first.
    expect(applyIntentRouting(candidates, profile, new Date(T0_MS)).map(e => e.id).slice(0, 2)).toEqual([ids[1], ids[0]])
    // 400 days on, it is as stale as the rest and the order stands.
    expect(applyIntentRouting(candidates, profile, new Date(T0_MS + 400 * DAY_MS)).map(e => e.id)).toEqual(ids)
  })
})

// --- Validity ---

describe('validity windows follow the clock', () => {
  const STATEMENT = 'The conference discount code is SPRING for the checkout page'
  const served = async (plur: Plur) => ({
    list: (await plur.list()).some(e => e.statement === STATEMENT),
    recall: (await plur.recall('conference discount code')).some(e => e.statement === STATEMENT),
    inject: (await plur.inject('conference discount code checkout', { scope: 'global' })).count > 0,
  })

  it('a memory valid until D is served before D and not after, with no real time passing', async () => {
    let ms = Date.parse('2021-06-01T12:00:00.000Z')
    const plur = new Plur({ path: dir, now: () => new Date(ms) })
    await plur.learn(STATEMENT, { scope: 'global', valid_until: '2021-06-30' })

    expect(await served(plur)).toEqual({ list: true, recall: true, inject: true })

    // The last instant of D itself: a date-only expiry is valid through its day.
    ms = Date.parse('2021-06-30T23:59:59.000Z')
    expect(await served(plur)).toEqual({ list: true, recall: true, inject: true })

    ms = Date.parse('2021-07-01T00:00:01.000Z')
    expect(await served(plur)).toEqual({ list: false, recall: false, inject: false })
  })

  it('a memory valid from D is not served before D and is served from D on', async () => {
    let ms = Date.parse('2021-06-01T12:00:00.000Z')
    const plur = new Plur({ path: dir, now: () => new Date(ms) })
    await plur.learn(STATEMENT, { scope: 'global', valid_from: '2021-06-15' })

    expect(await served(plur)).toEqual({ list: false, recall: false, inject: false })
    ms = Date.parse('2021-06-15T00:00:00.000Z')
    expect(await served(plur)).toEqual({ list: true, recall: true, inject: true })
  })
})
