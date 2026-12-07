/**
 * Session manifests since 0.25 (schema v2): the hash also covers the pin and
 * the validity dates; ratings and use do not move it; manifests made by 0.23
 * and 0.24 (schema v1) verify under the rule they were made with.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createHash } from 'crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Plur, buildSessionManifest, verifySessionManifest, type SessionManifest } from '../src/index.js'
import { sortKeysDeep } from '../src/history.js'
import type { Engram } from '../src/schemas/engram.js'

/** The 0.23/0.24 hash, written out so that a change to the shipped one shows up here. */
const hash024 = (e: Record<string, unknown>): string => {
  const picked: Record<string, unknown> = {}
  for (const f of ['statement', 'rationale', 'type', 'scope', 'domain', 'commitment', 'tags', 'provenance', 'attribution', 'claim_class', 'polarity']) {
    const v = e[f]
    if (v !== undefined && v !== null && !(Array.isArray(v) && v.length === 0)) picked[f] = v
  }
  return createHash('sha256').update(JSON.stringify(sortKeysDeep(picked))).digest('hex')
}

describe('session manifest hashes', () => {
  let dir: string, plur: Plur, e: Engram, manifest: SessionManifest
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'plur-manifest-'))
    writeFileSync(join(dir, 'config.yaml'), 'index: false\nembeddings:\n  enabled: false\n')
    plur = new Plur({ path: dir })
    e = await plur.learn('Deploys go out on Tuesday', { scope: 'project:app', session_id: 's1', valid_until: '2099-01-01' })
    manifest = buildSessionManifest({ root: dir, sessionId: 's1', actor: 'x', engrams: [e] })
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))
  const check = (m: SessionManifest, row: unknown) => verifySessionManifest(m, [row as Engram]).results[0].status

  it('a change of scope, pin, lock or validity dates is CHANGED', () => {
    expect(manifest.schema).toBe('plur/session-manifest/v2')
    expect(check(manifest, e)).toBe('MATCH')
    for (const edit of [
      { scope: 'global' }, { pinned: true }, { commitment: 'locked' }, { commitment: 'draft' },
      { status: 'retired' }, { summary: 'Deploys go out on Friday' }, { contraindications: ['not before a holiday'] }, { structured_data: { body: 'changed' } },
      { temporal: { ...e.temporal, valid_until: '2020-01-01' } }, { temporal: { ...e.temporal, valid_from: '2098-01-01' } },
    ]) expect(check(manifest, { ...e, ...edit }), JSON.stringify(edit)).toBe('CHANGED')
  })

  it('ratings, use and an explicit "not pinned" leave it a MATCH', async () => {
    for (let i = 0; i < 3; i++) await plur.feedback(e.id, 'positive')
    await plur.feedback(e.id, 'negative')
    await plur.recall('deploys tuesday')
    const now = (await plur.rowForChange(e.id))!
    expect(now.commitment, 'precondition: the ratings moved the commitment').toBe('decided')
    expect(check(manifest, now)).toBe('MATCH')
    expect(check(manifest, { ...now, pinned: false })).toBe('MATCH')
    // PLUR's own bookkeeping, and a status only PLUR's upkeep sets.
    expect(check(manifest, { ...now, structured_data: { _outbox: { attempts: 1 }, meta: { confidence: 1 } } })).toBe('MATCH')
    expect(check(manifest, { ...now, status: 'dormant' })).toBe('MATCH')
    expect(check(manifest, { ...now, contraindications: [] })).toBe('MATCH')
  })

  it('a 0.24 manifest still verifies, by its own rule', () => {
    const old = { ...manifest, schema: 'plur/session-manifest/v1', engrams: [{ id: e.id, role: 'written', record_hash: hash024(e as never) }] } as unknown as SessionManifest
    expect(check(old, e)).toBe('MATCH')
    expect(check(old, { ...e, pinned: true }), 'the old rule does not cover the pin').toBe('MATCH')
    expect(check(old, { ...e, statement: 'Deploys go out on Friday' })).toBe('CHANGED')
    // A hash is judged by the rule its manifest names, not by whichever fits.
    expect(check({ ...manifest, engrams: old.engrams }, e)).toBe('CHANGED')
    expect(() => verifySessionManifest({ ...manifest, schema: 'plur/session-manifest/v9' } as never, [e])).toThrow(/not a PLUR session manifest/)
  })
})
