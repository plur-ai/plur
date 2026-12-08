/** Three leaks from the owner's audit: PLUR widening a private memory, a personal search sent to a team server, an unknown visibility stored. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import yaml from 'js-yaml'
import { Plur } from '../src/index.js'
import type { LearnContext } from '../src/types.js'
import { StubServer } from './helpers/stub-server.js'

let dir: string, plur: Plur
const open = (stores: unknown[] = []) => {
  writeFileSync(join(dir, 'config.yaml'), yaml.dump({ index: false, embeddings: { enabled: false }, stores }))
  return new Plur({ path: dir, autoDiscover: false })
}
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'plur-owner-audit-')); plur = open() })
afterEach(() => { plur.close(); rmSync(dir, { recursive: true, force: true }) })

const S = 'The okapi contract ends in March'
const SAVERS: Array<[string, (scope: string, c: LearnContext) => Promise<unknown>]> = [
  ['learn', (scope, c) => plur.learn(S, { ...c, scope })],
  ['learnRouted', (scope, c) => plur.learnRouted(S, { ...c, scope })],
  ['learnAsync', (scope, c) => plur.learnAsync(S, { ...c, scope } as never)],
  ['learnBatch', (scope, c) => plur.learnBatch([{ statement: S, context: { ...c, scope } }] as never)],
]
const scopes = async () => (await plur.list({})).filter(e => e.statement === S).map(e => e.scope).sort()

describe('PLUR does not widen a memory that was held back', () => {
  const HELD: Array<[string, LearnContext]> = [
    ['private', { visibility: 'private' }],
    ['draft', { commitment: 'draft' } as LearnContext],
    ['for named readers', { readers: { mode: 'named', principals: ['user:ann'] }, attribution: { asserted_by: 'user:ann' } } as LearnContext],
  ]
  for (const [saver, save] of SAVERS) {
    it.each(HELD)(`${saver}: one saved as %s keeps its scope however often it is repeated`, async (_name, held) => {
      await save('project:alpha', held)
      // Repeated the same way, then without the mark, from shared and personal scopes.
      for (const scope of ['project:beta', 'project:gamma', 'project:delta']) await save(scope, held)
      for (const scope of ['user:me', 'local', 'user:other']) await save(scope, {})
      // The file, not a search: a memory for named readers is not listed here.
      const stored = yaml.load(readFileSync(join(dir, 'engrams.yaml'), 'utf8')) as { engrams: Array<{ statement: string; scope: string }> }
      const rows = stored.engrams.filter(e => e.statement === S)
      expect(rows.map(e => e.scope)).not.toContain('global')
      expect(rows.filter(e => e.scope === 'project:alpha')).toHaveLength(1)
      expect((await plur.inject('okapi contract March', { scope: 'project:other' })).constraints ?? '').not.toContain('project:alpha')
    })
    it(`${saver}: a private save does not widen the same text saved earlier without the mark`, async () => {
      await save('project:alpha', {})
      for (const scope of ['user:a', 'user:b', 'local']) await save(scope, { visibility: 'private' })
      expect(await scopes()).toEqual(['project:alpha', 'user:a'])
    })
  }
  it('repeating a memory as private in its own scope marks it', async () => {
    await plur.learn(S, { scope: 'project:alpha' })
    await plur.learn(S, { scope: 'project:alpha', visibility: 'private' })
    for (const scope of ['user:a', 'user:b']) await plur.learn(S, { scope })
    expect(await scopes()).toEqual(['project:alpha', 'user:a'])
    expect((await plur.list({ scope: 'project:alpha' })).find(e => e.scope === 'project:alpha')?.visibility).toBe('private')
  })
  it('control: an ordinary memory repeated elsewhere still becomes global', async () => {
    await plur.learn(S, { scope: 'project:alpha' })
    for (const scope of ['user:a', 'user:b']) await plur.learn(S, { scope })
    expect(await scopes()).toEqual(['global'])
  })
})

describe('a search in a personal scope is not sent to a team server', () => {
  it('whatever the store says about dialling, on every read path; without a scope it is', async () => {
    const stub = new StubServer('fixture-token')
    const { url, token } = await stub.start()
    plur.close()
    plur = open([{ url, token, scope: 'group:acme/eng', dial: 'always' }])
    const remote_project = { url, token, scopes: ['group:acme/eng'] }
    try {
      for (const scope of ['local', 'global', 'user:me', 'agent:helper', 'GLOBAL']) {
        for (const extra of [{}, { remote_project }]) {
          await plur.recallWithMeta('okapi contract', { scope, ...extra })
          await plur.recallHybridWithMeta('okapi contract', { scope, ...extra })
          await plur.injectHybrid('okapi contract', { scope, ...extra })
        }
        await plur.inject('okapi contract', { scope })
        await plur.similaritySearch('okapi contract', { scope })
      }
      expect(stub.recallCalls).toBe(0)
      await plur.recallHybridWithMeta('okapi contract')
      await plur.recallHybridWithMeta('okapi contract', { scope: 'group:acme/eng' })
      expect(stub.recallCalls).toBe(2)
    } finally { await stub.stop() }
  })
  it('nor when both name the same organisation: only your own store for that scope is asked', () => {
    plur.close()
    const team = { url: 'http://127.0.0.1:9/team', token: 't', scope: 'group:acme/eng' }
    const other = { url: 'http://127.0.0.1:9/team', token: 't', scope: 'user:acme:ann' }
    const own = { url: 'http://127.0.0.1:9/team', token: 't', scope: 'user:acme:bob' }
    const asked = (stores: unknown[], scope: string) => { plur = open(stores); const s = plur._remoteRecallHosts({ scope }).flatMap(h => h.scopes); plur.close(); return s }
    for (const scope of ['user:acme:bob', 'user:acme/bob', 'agent:acme:helper']) expect(asked([team, other], scope), scope).toEqual([])
    expect(asked([team, other, own], 'user:acme:bob')).toEqual(['user:acme:bob'])
    expect(asked([team], 'group:acme/ops')).toEqual(['group:acme/eng'])
  })
})

describe('an unknown visibility', () => {
  it.each(SAVERS)('%s refuses it and stores nothing', async (_name, save) => {
    for (const visibility of ['shared', 'team', '', null]) {
      const out = await save('global', { visibility } as never).then(r => JSON.stringify(r), e => String(e))
      expect(out).toMatch(/visibility must be private, public or template/)
    }
    expect(await plur.list({})).toEqual([])
  })
  it('an update to one is refused, and the memory is still there at the next load', async () => {
    const row = await plur.learn(S, { scope: 'global' })
    await expect(plur.updateEngram({ ...row, visibility: 'shared' } as never)).rejects.toThrow(/visibility must be/)
    plur.close(); plur = open()
    expect(await scopes()).toEqual(['global'])
  })
})
