/** Forget by content (#2021): a dry run first, only what is confirmed, and it does not come back. */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { isLockedMemoryError, Plur } from '../src/index.js'
import { loadSuppressions } from '../src/suppression-store.js'

const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })
const open = (dir = mkdtempSync(join(tmpdir(), 'plur-forget-content-'))): Plur & { dir: string } => {
  dirs.push(dir)
  writeFileSync(join(dir, 'config.yaml'), 'embeddings:\n  enabled: false\nindex: false\n')
  return Object.assign(new Plur({ path: dir, autoDiscover: false }), { dir })
}
const g = { scope: 'global' }
const VALUE = '555-0123'

async function rosa(plur: Plur) {
  return {
    plain: await plur.learn('Rosa\'s phone number is 555-0123', g),
    spoken: await plur.learn('Her number is five-five-five, oh-one-two-three', g),
    detail: await plur.learn('Pickup is at noon; call Rosa on 555 0123 if late', { ...g }),
    hidden: await plur.learn('Rosa takes calls in the afternoon', { ...g, rationale: 'she answered at 555.0123' }),
    otherNumber: await plur.learn('Rosa\'s phone number at work is 555-0199', g),
    longer: await plur.learn('The order reference is 95550123', g),
  }
}
const carriers = (m: Awaited<ReturnType<typeof rosa>>) => [m.plain.id, m.spoken.id, m.detail.id, m.hidden.id].sort()

describe('forget by content', () => {
  it('is a dry run by default: lists what carries the value, and changes nothing', async () => {
    const plur = open()
    const m = await rosa(plur)
    const r = await plur.forgetMatching(VALUE)
    expect(r.matches.map(x => x.id).sort()).toEqual(carriers(m))
    expect(r.matches.every(x => x.match === 'exact')).toBe(true)
    expect(r.suppression).toBeUndefined()
    expect((await plur.getById(m.plain.id))?.status).toBe('active')
    expect((await plur.learn('Rosa again: 555-0123', g)).id).toBeTruthy()
  })

  it('a match by a sentence needs the same number: the same name with another number is not listed', async () => {
    const plur = open()
    const m = await rosa(plur)
    const r = await plur.forgetMatching('Rosa\'s phone number is 555-0123')
    expect(r.matches.map(x => x.id).sort()).toEqual(carriers(m))
    expect(r.matches.find(x => x.id === m.plain.id)?.match).toBe('exact')
    expect(r.matches.find(x => x.id === m.spoken.id)?.match).toBe('near')
  })

  it('retires what is confirmed, all the copies of it, and the value cannot be saved again in any form or field', async () => {
    const plur = open()
    const m = await rosa(plur)
    const again = await plur.learn('Rosa\'s phone number is 555-0123', g)
    expect(again.id).toBe(m.plain.id)
    const r = await plur.forgetMatching(VALUE, { ids: carriers(m) })
    expect(r.forgotten.sort()).toEqual(carriers(m))
    expect((await plur.recall('Rosa phone number 555 0123')).map(e => e.id)).not.toEqual(expect.arrayContaining([m.plain.id]))
    for (const text of ['Rosa can be reached at 555 0123', 'RING 5550123', 'it is five five five oh one two three']) {
      await expect(plur.learn(text, g), text).rejects.toMatchObject({ code: 'suppressed' })
    }
    await expect(plur.learn('Ring Rosa', { ...g, rationale: '555-0123' })).rejects.toMatchObject({ code: 'suppressed' })
    await expect(plur.updateEngram({ ...(await plur.getById(m.otherNumber.id))!, statement: 'Rosa: 555-0123' })).rejects.toMatchObject({ code: 'suppressed' })
    expect(() => plur.capture('Rosa called from 555-0123')).toThrow(/forgotten/)
    // Other facts are untouched.
    expect((await plur.learn('Rosa\'s new number is 555-0456', g)).status).toBe('active')
    expect((await plur.getById(m.longer.id))?.status).toBe('active')
  })

  it('the refusal says how to lift it and repeats none of the text', async () => {
    const plur = open()
    await rosa(plur)
    const { suppression } = await plur.forgetMatching(VALUE, { ids: [] })
    const err = await plur.learn('Rosa can be reached at 555 0123', g).then(() => new Error('saved'), e => e as Error)
    expect(err.message).toContain(suppression!)
    expect(err.message).toContain('lift')
    expect(err.message).not.toMatch(/0123/)
  })

  it('a forgotten statement is refused word for word, and flagged when only its order changed', async () => {
    const plur = open()
    const a = await plur.learn('The spare key is under the blue flowerpot', g)
    await plur.forgetMatching('under the blue flowerpot', { ids: [a.id] })
    await expect(plur.learn('the spare key is under the blue flowerpot!', g)).rejects.toMatchObject({ code: 'suppressed' })
    const near = plur.admitWrite({ operation: 'learn', statement: 'under the flowerpot the blue spare key is' })
    expect(near).toMatchObject({ ok: true, changes: [{ kind: 'close_to_forgotten' }] })
  })

  it('keeps fingerprints, not the text, and an ordinary forget keeps nothing', async () => {
    const plur = open()
    const m = await rosa(plur)
    await plur.forget(m.longer.id, undefined, { force: true })
    expect(plur.suppressions()).toEqual([])
    expect((await plur.learn('The order reference is 95550123', g)).status).toBe('active')
    await plur.forgetMatching(VALUE, { ids: [m.plain.id] })
    const stored = readFileSync(join(plur.dir, 'suppressions.yaml'), 'utf8') + readFileSync(join(plur.dir, 'suppressions.key'), 'utf8')
    expect(stored).not.toMatch(/0123|rosa|phone/i)
    const events = plur.getEngramHistory(m.plain.id).map(e => JSON.stringify(e.data)).join('\n')
    expect(events).toContain('SUP-')
  })

  it('what the owner chose to keep stays readable; a copy arriving from elsewhere is not given', async () => {
    const plur = open()
    const m = await rosa(plur)
    await plur.forgetMatching(VALUE, { ids: [m.plain.id] })
    expect((await plur.list()).map(e => e.id)).toContain(m.detail.id)
    // As a sync from another device would add it.
    const store = (plur as unknown as { _primaryStore: { load(): Promise<any[]>; save(r: any[]): Promise<void> } })._primaryStore
    const rows = await store.load()
    const copy = { ...structuredClone(rows.find(e => e.id === m.detail.id)), id: 'ENG-2026-01-01-777', statement: 'Rosa answers on 555-0123' }
    await store.save([...rows, copy])
    const fresh = open(plur.dir)
    expect((await fresh.list()).map(e => e.id)).not.toContain(copy.id)
    expect((await fresh.recall('Rosa answers')).map(e => e.id)).not.toContain(copy.id)
    expect((await fresh.inject('Rosa answers')).injected_ids).not.toContain(copy.id)
    expect(await fresh.getByIds([copy.id])).toEqual([])
  })

  it('lifting it allows the value again', async () => {
    const plur = open()
    const m = await rosa(plur)
    const { suppression } = await plur.forgetMatching(VALUE, { ids: carriers(m) })
    expect(plur.suppressions()).toMatchObject([{ id: suppression, status: 'active' }])
    plur.liftSuppression(suppression!)
    expect((await plur.learn('Rosa can be reached at 555 0123', g)).status).toBe('active')
    expect(loadSuppressions(join(plur.dir, 'suppressions.yaml'))[0]).toMatchObject({ status: 'lifted', marks: [] })
  })

  it('a locked memory needs the owner, and then nothing at all was changed', async () => {
    const plur = open()
    const m = await rosa(plur)
    const locked = await plur.learn('Emergency contact: 555-0123', { ...g, commitment: 'locked' })
    const ids = [m.plain.id, locked.id]
    const err = await plur.forgetMatching(VALUE, { ids }).catch(e => e)
    expect(isLockedMemoryError(err)).toBe(true)
    expect((await plur.getById(m.plain.id))?.status).toBe('active')
    expect(plur.suppressions()).toEqual([])
    expect((await plur.forgetMatching(VALUE, { ids, ownerConfirmed: true })).forgotten.sort()).toEqual([...ids].sort())
  })

  it('refuses an id that is not one of the matches, and a value too short to mean one thing', async () => {
    const plur = open()
    const m = await rosa(plur)
    await expect(plur.forgetMatching(VALUE, { ids: [m.otherNumber.id] })).rejects.toThrow(/not among the matches/)
    await expect(plur.forgetMatching('a-1')).rejects.toThrow(/at least 4/)
  })

  it('an unreadable list refuses saves instead of letting everything back in', async () => {
    const plur = open()
    const m = await rosa(plur)
    await plur.forgetMatching(VALUE, { ids: [m.plain.id] })
    writeFileSync(join(plur.dir, 'suppressions.yaml'), 'nonsense: [')
    await expect(plur.learn('Anything at all', g)).rejects.toThrow(/suppressions\.yaml/)
  })

  describe('without the owner, only something specific and at most 10 memories', () => {
    const needsOwner = { code: 'owner-needed' }
    it('refuses common and single words, short numbers and "with the", and changes nothing', async () => {
      const plur = open()
      const a = await plur.learn('Walk with the dog and John at 4417', g)
      for (const value of ['with', 'John', 'with the', '4417', 'the dog']) {
        const err = await plur.forgetMatching(value, { ids: [a.id] }).catch(e => e)
        expect(err, value).toMatchObject(needsOwner)
        expect(err.message, value).toMatch(/1 memory .*refused on this machine/s)
      }
      for (const value of ['John', 'John John']) await expect(plur.forgetMatching(value, { ids: [] })).rejects.toMatchObject(needsOwner)
      expect(plur.suppressions()).toEqual([])
      expect((await plur.getById(a.id))?.status).toBe('active')
      expect((await plur.forgetMatching('John', { ids: [a.id], ownerConfirmed: true })).forgotten).toEqual([a.id])
    })

    it('refuses more than 10, also in portions', async () => {
      const plur = open()
      const ids: string[] = []
      for (let n = 0; n < 11; n++) ids.push((await plur.learn(`Visit ${'abcdefghijk'[n]} to the marble fountain`, g)).id)
      for (const some of [ids, ids.slice(0, 2)]) await expect(plur.forgetMatching('marble fountain', { ids: some })).rejects.toMatchObject(needsOwner)
      expect(plur.suppressions()).toEqual([])
      expect((await plur.forgetMatching('marble fountain', { ids, ownerConfirmed: true })).forgotten).toHaveLength(11)
    })

    it('counts memories the agent may not see, does not say how many, and leaves them alone when it goes ahead', async () => {
      const plur = open(); const dir = plur.dir
      const agent = (name: string) => new Plur({ path: dir, autoDiscover: false, requester: { agent: name } })
      const save = (n: number) => plur.learn(`Visit ${n} ${'abcdefghijklmnopqrst'[n]} to the marble fountain`, { scope: 'agent:alpha' })
      const mine = await plur.learn('The marble fountain leaks', { scope: 'agent:beta' })
      const theirs: string[] = []
      for (let n = 0; n < 9; n++) theirs.push((await save(n)).id)
      // 10 in all: allowed, and only beta's own is touched.
      const beta = agent('beta')
      expect((await beta.forgetMatching('marble fountain')).matches.map(m => m.id)).toEqual([mine.id])
      const done = await beta.forgetMatching('marble fountain', { ids: [mine.id] })
      expect(done.forgotten).toEqual([mine.id])
      expect((await agent('alpha').list()).map(e => e.id).sort()).toEqual([...theirs].sort())
      expect(JSON.stringify([done, beta.suppressions()])).not.toMatch(new RegExp(theirs.join('|')))
      await expect(agent('alpha').learn('A marble fountain again', g)).rejects.toMatchObject({ code: 'suppressed' })
      plur.liftSuppression(done.suppression!)

      const again = await plur.learn('A new marble fountain', { scope: 'agent:beta' })
      for (let n = 9; n < 20; n++) await save(n)
      for (const ids of [[again.id], []]) {
        const err = await agent('beta').forgetMatching('marble fountain', { ids }).catch(e => e)
        expect(err).toMatchObject(needsOwner)
        expect(err.message).toContain('more than you may forget at once')
        expect(err.message).not.toMatch(/\b(?:20|21)\b/)
      }
      expect((await agent('alpha').list()).length).toBe(20)
    })

    it('the preview and the answer say both effects', async () => {
      const plur = open()
      const a = await plur.learn('The marble fountain leaks', g)
      const preview = await plur.forgetMatching('marble fountain')
      expect(preview.effect).toMatch(/1 memory .*refused on this machine/s)
      const done = await plur.forgetMatching('marble fountain', { ids: [a.id] })
      expect(done.effect).toMatch(/1 memory .*refused on this machine/s)
      expect(done.effect).toContain(`--lift ${done.suppression}`)
    })
  })
})
