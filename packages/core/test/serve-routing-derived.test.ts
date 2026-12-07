/** Text kept beside a memory (contradictions, history, profile, packs, a shared repository) follows the serving rule. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { execFileSync } from 'child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { generateProfile, getProfileForInjection, Plur } from '../src/index.js'
import { sync } from '../src/sync.js'

const SECRET_WORDS = 'the cellar key hangs behind the clock'
const SAID = `At the inn ${SECRET_WORDS}`

describe('derived text follows the serving rule', () => {
  let dir: string
  let plur: Plur
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'plur-route-derived-'))
    writeFileSync(join(dir, 'config.yaml'), 'embeddings:\n  enabled: false\nindex: false\n')
    plur = new Plur({ path: dir, autoDiscover: false })
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  const contradiction = async () => {
    const a = await plur.learn(SAID, { scope: 'global' })
    const b = await plur.learn('At the inn the cellar key is at reception', { scope: 'global' })
    const { records } = await plur.recordTensions([{
      id_a: a.id, id_b: b.id, statement_a: a.statement, statement_b: b.statement,
      confidence: 0.9, reason: `one says ${SECRET_WORDS}`,
    }])
    plur.confirmTension(records[0].id)
    return { a, b, tension: records[0].id }
  }

  it('a confirmed contradiction with a forgotten side injects none of the forgotten text', async () => {
    const { a, b, tension } = await contradiction()
    const before = await plur.inject('where is the cellar key at the inn')
    expect(before.warnings?.join(' '), 'precondition: the contradiction warns while both stand').toContain(tension)
    await plur.forget(a.id, 'x', { force: true })
    const after = await plur.inject('where is the cellar key at the inn')
    expect(after.injected_ids).toContain(b.id)
    expect(JSON.stringify(after)).not.toContain(SECRET_WORDS)
  })

  it('a contradiction shown to a caller does not quote a forgotten side, nor the reason that can quote it', async () => {
    const { a, b } = await contradiction()
    const [whole] = await plur.tensionsForDisplay(plur.listTensions())
    expect(whole.statement_a).toBe(SAID)
    await plur.forget(a.id, 'x', { force: true })
    const [shown] = await plur.tensionsForDisplay(plur.listTensions())
    expect(JSON.stringify(shown)).not.toContain(SECRET_WORDS)
    expect(shown).toMatchObject({ engram_a: a.id, statement_b: b.statement })
  })

  it('a memory that is gone from the store counts as forgotten; an unread team memory does not', async () => {
    const e = await plur.learn('Kettles are descaled monthly', { scope: 'global' })
    expect([...await plur.forgottenAmong([e.id, 'ENG-2020-01-01-001'])]).toEqual(['ENG-2020-01-01-001'])
  })

  it('no history event returned for a forgotten memory carries its statement', async () => {
    const e = await plur.learn(SAID, { scope: 'global' })
    await plur.learn(SAID, { scope: 'global' })
    // As 0.24 wrote it.
    ;(plur as unknown as { _appendHistory(e: unknown): void })._appendHistory({
      event: 'engram_duplicate_absorbed', engram_id: e.id, timestamp: new Date().toISOString(), data: { incoming_preview: SAID },
    })
    expect(JSON.stringify(plur.getEngramHistory(e.id)), 'precondition: an event keeps the text').toContain(SECRET_WORDS)
    await plur.forget(e.id, 'moved out', { force: true })
    const events = plur.getEngramHistory(e.id)
    expect(JSON.stringify(events)).not.toContain(SECRET_WORDS)
    expect(events.map(x => x.event)).toContain('engram_duplicate_absorbed')
    expect(JSON.stringify(events), 'the reason for the forget is kept').toContain('moved out')
  })

  it('the history of a replaced memory does not quote a forgotten replacement', async () => {
    const old = await plur.learn('At the inn breakfast is at eight', { scope: 'global' })
    const r = await plur.learnAsync(SAID, {
      scope: 'global', llm: async () => JSON.stringify({ decision: 'UPDATE', target_id: old.id, reason: 'x' }),
    } as never)
    // As 0.24 wrote it.
    ;(plur as unknown as { _appendHistory(e: unknown): void })._appendHistory({
      event: 'engram_updated', engram_id: old.id, timestamp: new Date().toISOString(),
      data: { superseded_by: r.engram.id, new_statement: SAID },
    })
    expect(JSON.stringify(plur.getEngramHistory(old.id))).toContain(SECRET_WORDS)
    await plur.forget(r.engram.id, 'x', { force: true })
    expect(JSON.stringify(plur.getEngramHistory(old.id))).not.toContain(SECRET_WORDS)
  })

  it('a cached profile built from a forgotten memory is dropped', async () => {
    const e = await plur.learn(SAID, { scope: 'global' })
    await generateProfile(await plur.list(), async () => `You know ${SECRET_WORDS}.`, dir)
    expect(getProfileForInjection(dir)).toContain(SECRET_WORDS)
    await plur.forget(e.id, 'x', { force: true })
    expect(getProfileForInjection(dir)).toBeNull()
  })

  it('forgetting a memory the profile was not built from keeps the cache', async () => {
    await plur.learn('Kettles are descaled monthly', { scope: 'global' })
    await generateProfile(await plur.list(), async () => 'You descale kettles.', dir)
    const other = await plur.learn(SAID, { scope: 'global' })
    await plur.forget(other.id, 'x', { force: true })
    expect(getProfileForInjection(dir)).toBe('You descale kettles.')
  })

  it('receipt and pinned list name no forgotten statement', async () => {
    const e = await plur.learn(SAID, { scope: 'global', pinned: true })
    await plur.inject('where is the cellar key at the inn', { session_id: 's1' } as never)
    await plur.forget(e.id, 'x', { force: true })
    expect(JSON.stringify([await plur.receipt(), await plur.listPinned()])).not.toContain(SECRET_WORDS)
  })

  it('a pack ships no draft, no replaced and no forgotten memory', async () => {
    const pub = { scope: 'global', visibility: 'public' } as const
    await plur.learn('Ovens preheat for ten minutes', pub)
    await plur.learn('Draft: ovens may be gas', { ...pub, commitment: 'draft' })
    const old = await plur.learn('Ovens preheat for five minutes', pub)
    await plur.learn('Ovens preheat for twelve minutes on Sundays', { ...pub, supersedes: [old.id] })
    const gone = await plur.learn(SAID, pub)
    const rows = await plur.list({ include_replaced: true })
    await plur.forget(gone.id, 'x', { force: true })
    const out = join(dir, 'out-pack')
    const result = plur.exportPack([...rows.filter(e => e.id !== gone.id), (await plur.rowForChange(gone.id))!], out,
      { name: 'ovens', version: '1.0.0', license: 'cc0-1.0' })
    const shipped = readFileSync(join(out, 'engrams.yaml'), 'utf8')
    expect(shipped).toContain('for ten minutes')
    expect(shipped).toContain('twelve minutes')
    expect(shipped).not.toMatch(/may be gas|five minutes|cellar key/)
    expect(result.engram_count).toBe(2)
    expect(result.not_served?.map(x => x.reason).sort()).toEqual(['awaiting_review', 'forgotten', 'replaced'])
  })

  describe('sync', () => {
    let bare: string
    beforeEach(() => { bare = mkdtempSync(join(tmpdir(), 'plur-route-bare-')); execFileSync('git', ['init', '--bare', '-q'], { cwd: bare }) })
    afterEach(() => rmSync(bare, { recursive: true, force: true }))
    const pushed = (file = 'engrams.yaml') => execFileSync('git', ['show', `HEAD:${file}`], { cwd: dir, encoding: 'utf8' })
    const team = { scope: 'group:inn/staff', visibility: 'public' } as const

    it('a shared repository receives no forgotten memory; this machine keeps the row', async () => {
      const gone = await plur.learn(SAID, team)
      const kept = await plur.learn('At the inn the bell rings at noon', team)
      await plur.forget(gone.id, 'x', { force: true })
      await sync(dir, bare, { remoteType: 'shared' })
      expect(pushed()).toContain(kept.id)
      expect(pushed()).not.toContain(SECRET_WORDS)
      expect(readFileSync(join(dir, 'engrams.yaml'), 'utf8')).toContain(gone.id)
    })

    it('a forget reaches a teammate whose copy changed meanwhile, and does not come back', async () => {
      const gone = await plur.learn(SAID, team)
      await plur.learn('At the inn the bell rings at noon', team)
      await sync(dir, bare, { remoteType: 'shared' })
      const mate = mkdtempSync(join(tmpdir(), 'plur-route-mate-'))
      try {
        execFileSync('git', ['clone', '-q', bare, mate], { stdio: 'ignore' })
        const other = new Plur({ path: mate, autoDiscover: false })
        await other.feedback(gone.id, 'positive')
        await plur.forget(gone.id, 'x', { force: true })
        await sync(dir, undefined, { remoteType: 'shared' })
        await sync(mate, undefined, { remoteType: 'shared' })
        await sync(dir, undefined, { remoteType: 'shared' })
        for (const d of [dir, mate]) {
          const p = new Plur({ path: d, autoDiscover: false })
          expect((await p.list()).map(e => e.statement).join(' '), d).not.toContain(SECRET_WORDS)
          expect((await p.list()).map(e => e.statement).join(' '), d).toContain('bell rings')
        }
        expect(pushed()).not.toContain(SECRET_WORDS)
      } finally { rmSync(mate, { recursive: true, force: true }) }
    })

    it('a personal repository keeps the retired row, so a forget reaches the second device', async () => {
      const gone = await plur.learn(SAID, { scope: 'global' })
      await plur.forget(gone.id, 'x', { force: true })
      await sync(dir, bare, { remoteType: 'personal' })
      expect(pushed()).toContain(gone.id)
      expect(pushed()).toContain('status: retired')
    })
  })
})
