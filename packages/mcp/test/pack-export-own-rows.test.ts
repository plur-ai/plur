/** A pack holds this machine's own memories: none of an installed pack, none in `local`, and a team server's only when its scope is named. */
import { afterEach, beforeEach, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Plur } from '@plur-ai/core'
import { StubServer } from '../../core/test/helpers/stub-server.js'
import { getToolDefinitions } from '../src/tools.js'

const TEAM = 'team:eng'
let home: string, plur: Plur, stub: StubServer, was: string | undefined
beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'plur-own-rows-')); was = process.env.HOME; process.env.HOME = home; process.env.USERPROFILE = home
  stub = new StubServer('k')
  const { url } = await stub.start()
  stub.seedEngram({ id: 'ENG-SRV-001', scope: TEAM, status: 'active', data: { statement: 'A TEAMMATE wrote this', visibility: 'public' } })
  const root = join(home, '.plur')
  plur = new Plur({ path: root, autoDiscover: false })
  await plur.learn('SOMEBODY ELSE packed this', { scope: 'global', visibility: 'public' })
  plur.exportPack(await plur.list(), join(home, 'theirs'), { name: 'theirs', version: '1.0.0', license: 'cc0-1.0' })
  plur.installPack(join(home, 'theirs'), { acceptGlobal: true })
  for (const e of await plur.list()) if (!(e as any)._pack) await plur.forget(e.id, 'x', { force: true })
  await plur.learn('MINE for everybody', { scope: 'global', visibility: 'public' })
  await plur.learn('ONLY HERE by scope', { scope: 'local', visibility: 'public' })
  writeFileSync(join(root, 'config.yaml'), JSON.stringify({ index: false, embeddings: { enabled: false }, stores: [{ url, token: 'k', scope: TEAM, shared: true }] }))
  plur.close(); plur = new Plur({ path: root, autoDiscover: false })
  await (plur as any)._resolveRemoteStoreForScope(TEAM).load()
})
afterEach(async () => { plur.close(); await stub.stop(); process.env.HOME = was; delete process.env.USERPROFILE; rmSync(home, { recursive: true, force: true }) })

const exported = async (filter_scope?: string) => {
  const tool = getToolDefinitions('full').find(t => t.name === 'plur_packs_export')!
  await tool.handler({ name: 'mine', license: 'cc0-1.0', ...(filter_scope ? { filter_scope } : {}) }, plur)
  const text = readFileSync(join(home, 'plur-packs', 'mine', 'engrams.yaml'), 'utf8')
  return ['TEAMMATE', 'SOMEBODY ELSE', 'MINE', 'ONLY HERE'].filter(w => text.includes(w))
}
it.each([undefined, 'global'])('scope %s: only my own', async scope => { expect(await exported(scope)).toEqual(['MINE']) })
it('the team scope named: its rows, and still no pack or local ones', async () => {
  expect(await exported(TEAM)).toContain('TEAMMATE')
  expect(await exported(TEAM)).not.toEqual(expect.arrayContaining(['SOMEBODY ELSE']))
  expect(await exported(TEAM)).not.toEqual(expect.arrayContaining(['ONLY HERE']))
})
it('nothing of its own: refused', async () => {
  for (const e of await plur.list()) if (e.statement.startsWith('MINE')) await plur.forget(e.id, 'x', { force: true })
  await expect(exported()).rejects.toThrow(/Nothing to export/)
})
