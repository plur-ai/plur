/** A memory held back because its record is invalid is listed with the reason (#990); a scope whose server describes it and whose entry here does not is found (#1173). */
import { afterEach, beforeEach, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Plur } from '../src/index.js'
import { storeRows, writeStoreRows } from './queued-rows.js'

let root: string, plur: Plur
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'plur-quarantine-')); plur = new Plur({ path: root, autoDiscover: false }) })
afterEach(() => { plur.close(); rmSync(root, { recursive: true, force: true }) })

it('names the id, the file and the field, and nothing when all are valid', async () => {
  const e = await plur.learn('A fact whose record breaks')
  await plur.learn('A fact that stays')
  expect(await plur.quarantinedEngrams()).toEqual([])
  writeStoreRows(root, storeRows(root).map(r => r.id === e.id ? { ...r, status: 'not-a-status' } : r))
  const fresh = new Plur({ path: root, autoDiscover: false })
  expect(await fresh.quarantinedEngrams()).toEqual([{ id: e.id, file: join(root, 'engrams.yaml'), reason: expect.stringMatching(/^status: /) }])
  fresh.close()
})

it('scopes without the covers their server sends', () => {
  const url = 'https://plur.example.com'
  writeFileSync(join(root, 'config.yaml'), JSON.stringify({ stores: [
    { url, token: 't', scope: 'group:a/empty' }, { url, token: 't', scope: 'group:a/has', covers: ['x'] }, { url, token: 't', scope: 'group:a/none' }] }))
  const p = new Plur({ path: root, autoDiscover: false })
  const metadata = [{ scope: 'group:a/empty', covers: ['deploy'] }, { scope: 'group:a/has', covers: ['y'] }, { scope: 'group:a/none' }, { scope: 'group:a/unregistered', covers: ['z'] }]
  const d = [{ url, ok: true, authorized: [], registered: [], unregistered: [], metadata }] as never
  expect(p.scopesMissingCovers(d)).toEqual(['group:a/empty'])
  p.persistScopeMetadata(d)
  expect(p.scopesMissingCovers(d)).toEqual([])
  p.close()
})
