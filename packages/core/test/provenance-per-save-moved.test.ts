/**
 * A record on every save is the plur-provenance extension's work, not core's.
 * Someone who still has `provenance.generate: always` is told by doctor.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FileProvenanceStore, perSaveRecordsProblem, Plur, setExtensionEnabled, type PlurExtension } from '../src/index.js'
import { approveFake, installFake } from './extensions/installed-fixture.js'

let dir: string
const config = (generate: string) => writeFileSync(join(dir, 'config.yaml'), `embeddings:\n  enabled: false\nprovenance:\n  generate: ${generate}\n`)
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'plur-prov-moved-')); config('always') })
afterEach(() => { delete process.env.PLUR_EXTENSIONS; rmSync(dir, { recursive: true, force: true }) })

describe('provenance.generate: always without the extension', () => {
  it('writes no record when a memory is saved', async () => {
    const plur = new Plur({ path: dir, autoDiscover: false })
    const e = await plur.learn('Deploys run on Tuesdays', { scope: 'global' })
    await new Promise(r => setTimeout(r, 150))
    expect(existsSync(join(dir, 'provenance'))).toBe(false)
    expect(await plur.writeProvenance(e.id), 'asking for one record still works').toContain(e.id)
  })

  it('an afterWrite extension is told about a learn, an update and a forget, and can keep the records', async () => {
    const store = new FileProvenanceStore(dir)
    const keeper: PlurExtension = {
      apiVersion: 1, name: 'keeper', version: '1.0.0',
      hooks: { async afterWrite(event) { await store.put(event.engram.id, { operation: event.operation }) } },
    }
    const plur = new Plur({ path: dir, autoDiscover: false, extensions: [keeper] })
    const e = await plur.learn('Deploys run on Tuesdays', { scope: 'global' })
    await plur.extensionsSettled()
    await plur.updateEngram({ ...(await plur.getById(e.id))!, statement: 'Deploys run on Wednesdays' })
    await plur.extensionsSettled()
    await plur.forget(e.id)
    await plur.extensionsSettled()
    const seen = await Promise.all((await store.list(e.id)).map(r => store.get(r) as Promise<{ operation: string }>))
    expect(seen.map(s => s.operation).sort()).toEqual(['forget', 'learn', 'update'])
  })
})

describe('what doctor says about the old setting', () => {
  it('nothing for a setting that never wrote a record per save', () => {
    for (const mode of ['never', 'on_export']) { config(mode); expect(perSaveRecordsProblem(dir)).toBeNull() }
  })

  it('names the setting and the next command, until the extension is approved and on', () => {
    expect(perSaveRecordsProblem(dir)).toMatch(/provenance\.generate: always.*no record.*plur extensions add plur-provenance/s)
    installFake(dir, { name: 'plur-provenance' })
    expect(perSaveRecordsProblem(dir)).toContain('plur extensions approve plur-provenance')
    approveFake(dir, 'plur-provenance')
    expect(perSaveRecordsProblem(dir)).toBeNull()
    process.env.PLUR_EXTENSIONS = 'off'
    expect(perSaveRecordsProblem(dir)).toContain('PLUR_EXTENSIONS')
    delete process.env.PLUR_EXTENSIONS
    setExtensionEnabled(dir, 'plur-provenance', false)
    expect(perSaveRecordsProblem(dir)).toContain('plur extensions enable plur-provenance')
  })
})
