/**
 * What a repeated statement may do to the memory it matches in another scope.
 * A personal save leaves a team's memory alone and is kept as its own (#1287).
 * An automatic capture credits nothing (#1496). A draft is counted, not moved
 * or copied (#1460). Saves in shared scopes end in one global memory (#1329).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Plur } from '../src/index.js'
import { storeRows } from './queued-rows.js'

const TEAM = 'group:example/eng', X = 'Run migrations before deploys'
let root: string, plur: Plur
const open = (stores: object[] = []) => {
  plur?.close()
  writeFileSync(join(root, 'config.yaml'), JSON.stringify({ index: false, embeddings: { enabled: false }, stores }))
  plur = new Plur({ path: root, autoDiscover: false })
}
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'plur-recurrence-')); open() })
afterEach(() => { plur.close(); rmSync(root, { recursive: true, force: true }) })
const rows = () => storeRows(root).filter(r => r.statement === X)
const scopes = () => rows().map(r => r.scope).sort()

describe('a personal save over a team\'s memory', () => {
  it.each(['learn', 'learnRouted'] as const)('%s: a shared store file stays as it is, and the save is kept', async how => {
    const team = join(root, 'team'); mkdirSync(team)
    const t = new Plur({ path: team, autoDiscover: false }); await t.learn(X, { scope: TEAM }); t.close()
    const file = join(team, 'engrams.yaml'), before = readFileSync(file, 'utf8')
    open([{ path: file, scope: TEAM, shared: true, readonly: false }])
    for (const scope of ['user:a', 'local', 'user:b']) {
      const e = await plur[how](X, { scope, session_id: 'my-session' } as never)
      expect(e.scope).not.toBe(TEAM)
    }
    expect(readFileSync(file, 'utf8')).toBe(before)
    expect(scopes()).toEqual(['user:a'])
  })

  it('a queued team save stays as it is', async () => {
    open([{ url: 'http://127.0.0.1:9', token: 'k', scope: TEAM }])
    const queued = await plur.learnRouted(X, { scope: TEAM })
    await plur.learn(X, { scope: 'user:a' })
    await plur.learn(X, { scope: 'user:b' })
    expect(scopes()).toEqual([TEAM, 'user:a'])
    const row = rows().find(r => r.id === queued.id)!
    expect(row.recurrence_count ?? 0).toBe(0)
    expect(JSON.stringify(row.sources ?? [])).not.toContain('user:')
  })
})

describe('an automatic capture', () => {
  const capture = { claim_class: 'inferred', source: 'claude:auto-capture' } as const
  it('credits nothing and widens nothing', async () => {
    const mine = await plur.learn(X, { scope: 'project:alpha', commitment: 'leaning' })
    await plur.learn(X, capture)
    await plur.learn(X, { ...capture, scope: 'local' })
    const row = rows().find(r => r.id === mine.id)!
    expect(row).toMatchObject({ scope: 'project:alpha', commitment: 'leaning' })
    expect(row.recurrence_count ?? 0).toBe(0)
  })

  it('of what a global memory already says adds no second one', async () => {
    const mine = await plur.learn(X, { scope: 'global' })
    expect((await plur.learn(X, { ...capture, scope: 'local' })).id).toBe(mine.id)
    expect(rows()).toHaveLength(1)
    expect(rows()[0].recurrence_count ?? 0).toBe(0)
  })
})

describe('a draft', () => {
  it('is counted, and keeps its scope', async () => {
    const draft = await plur.learn(X, { scope: 'project:a', commitment: 'draft' })
    await plur.learn(X, { scope: 'local' })
    await plur.learn(X, { scope: 'user:alice' })
    expect(rows()).toHaveLength(1)
    expect(rows()[0]).toMatchObject({ id: draft.id, scope: 'project:a', commitment: 'draft', recurrence_count: 2 })
  })

  it('waiting for a team is not copied to global', async () => {
    open([{ url: 'http://127.0.0.1:9', token: 'k', scope: TEAM }])
    await plur.learnRouted(X, { scope: TEAM, commitment: 'draft' })
    await plur.learn(X, { scope: 'project:a' })
    await plur.learn(X, { scope: 'project:b' })
    expect(scopes()).not.toContain('global')
  })
})

it('the same text in six shared scopes ends in one global memory', async () => {
  for (const p of 'abcdef') await plur.learn(X, { scope: `project:${p}` })
  expect(scopes().filter(s => s === 'global')).toHaveLength(1)
})
