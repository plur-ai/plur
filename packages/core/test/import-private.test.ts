/** An imported row that says `private` keeps the mark; a file cannot make a memory public. */
import { afterEach, beforeEach, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Plur } from '../src/index.js'
import { importFrom } from '../../ext-importers/src/index.js'
import { backgroundPushesSettled } from './helpers/background-pushes.js'
import { recordingStubServer, type RecordingStubServer } from './recording-stub-server.js'

const TEAM = 'group:test'
let dir: string, stub: RecordingStubServer, plur: Plur
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'plur-import-private-'))
  stub = recordingStubServer('import-fixture-key')
  const { url } = await stub.start()
  writeFileSync(join(dir, 'config.yaml'), JSON.stringify({ index: false, embeddings: { enabled: false }, stores: [{ url, token: 'import-fixture-key', scope: TEAM }] }))
  plur = new Plur({ path: dir, autoDiscover: false })
})
afterEach(async () => { plur.close(); await stub.stop(); rmSync(dir, { recursive: true, force: true }) })

it('a private row imported into a team scope stays here; the others are sent', async () => {
  const path = join(dir, 'rows.json')
  writeFileSync(path, JSON.stringify([
    { statement: 'A private zebra fact', visibility: 'private' },
    { statement: 'An ordinary lion fact' },
    { statement: 'A public tiger fact', visibility: 'public' },
  ]))
  await importFrom(plur, { from: 'generic', path, scope: TEAM } as never)
  await backgroundPushesSettled(dir)
  expect(stub.appendStatements.sort()).toEqual(['A public tiger fact', 'An ordinary lion fact'])
  const rows = await plur.list()
  expect(rows.find(e => e.statement.includes('zebra'))).toMatchObject({ visibility: 'private' })
  expect(rows.find(e => e.statement.includes('tiger'))?.visibility).not.toBe('public')
})
