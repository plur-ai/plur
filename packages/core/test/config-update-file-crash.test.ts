/**
 * A config write that dies mid-way leaves the previous complete config.yaml.
 *
 * Every writer of config.yaml goes through `updateConfigFile`, which replaces
 * the file by writing a temporary file and renaming it into place. Here the
 * rename fails, as if the process died after the new content was written but
 * before it replaced the old: the file must still be the previous complete
 * config, readable, with every store, and the next write must go through.
 *
 * What must break for this to fail: a writer that truncates config.yaml in
 * place, or one that leaves the config lock held after a failed write.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as realFs from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import yaml from 'js-yaml'

const crash = vi.hoisted(() => ({ target: null as string | null, hits: 0 }))
vi.mock('fs', async importOriginal => {
  const fs = await importOriginal<typeof import('fs')>()
  const renameSync = ((from: any, to: any) => {
    if (crash.target !== null && String(to) === crash.target) {
      crash.hits++
      throw Object.assign(new Error('simulated crash before the rename'), { code: 'EIO' })
    }
    return fs.renameSync(from, to)
  }) as typeof fs.renameSync
  return { ...fs, default: { ...fs, renameSync }, renameSync }
})

const { Plur, loadConfig, updateConfigFile } = await import('../src/index.js')
const { setSchemaVersion } = await import('../src/migrations/runner.js')
const { removePrimaryStoreEntries } = await import('../src/store-duplicates.js')

const dirs: string[] = []
afterEach(() => {
  crash.target = null
  crash.hits = 0
  vi.restoreAllMocks()
  for (const d of dirs.splice(0)) realFs.rmSync(d, { recursive: true, force: true })
})

type Internals = { _updateRawStores(mutate: (raw: unknown[]) => boolean, authority: { kind: 'caller'; actor: 'owner' }): void }

const WRITERS: Array<{ name: string; write(dir: string, file: string): void }> = [
  { name: 'the stores list', write: dir => { new Plur({ path: dir, autoDiscover: false, actor: 'owner' }).addStore(join(dir, 'second.yaml'), 'project:crash-b') } },
  {
    name: 'discovery',
    write: dir => (new Plur({ path: dir, autoDiscover: false, actor: 'owner' }) as unknown as Internals)
      ._updateRawStores(raw => { (raw[0] as Record<string, unknown>).description = 'set by discovery'; return true }, { kind: 'caller', actor: 'owner' }),
  },
  { name: 'the dismissed scopes', write: dir => { new Plur({ path: dir, autoDiscover: false }).dismissScope('group:acme/noise') } },
  { name: 'the provenance identity', write: dir => { new Plur({ path: dir, autoDiscover: false }).setIdentity('local:alice') } },
  { name: 'the schema version', write: (_dir, file) => setSchemaVersion(file, 3) },
  { name: 'duplicate removal', write: (dir, file) => { removePrimaryStoreEntries(file, join(dir, 'engrams.yaml')) } },
  { name: 'updateConfigFile itself', write: (_dir, file) => { updateConfigFile(file, doc => { doc.auto_learn = false }) } },
]

describe('a config write that dies before the rename', () => {
  for (const w of WRITERS) {
    it(`${w.name}: config.yaml is still the previous complete file, and the next write goes through`, () => {
      const dir = realFs.mkdtempSync(join(tmpdir(), 'plur-config-crash-'))
      dirs.push(dir)
      const file = join(dir, 'config.yaml')
      const text = yaml.dump({
        index: false,
        unscoped_default: 'local',
        stores: [
          { path: join(dir, 'team.yaml'), scope: 'project:crash-a' },
          { path: join(dir, 'engrams.yaml'), scope: 'project:crash-dup' },
        ],
      }, { noRefs: true })
      realFs.writeFileSync(file, text)
      vi.spyOn(console, 'error').mockImplementation(() => {})

      crash.target = file
      expect(() => w.write(dir, file)).toThrow()
      // Not vacuous: the write got as far as replacing the file.
      expect(crash.hits).toBeGreaterThan(0)
      expect(realFs.readFileSync(file, 'utf8')).toBe(text)
      const config = loadConfig(file)
      expect(config.unscoped_default).toBe('local')
      expect((config.stores ?? []).map(s => s.scope)).toEqual(['project:crash-a', 'project:crash-dup'])
      // No half-written copy is left next to it, and the lock is free.
      expect(realFs.readdirSync(dir).filter(n => n.startsWith('config.yaml') && n !== 'config.yaml' && n !== 'config.yaml.lockdb')).toEqual([])

      crash.target = null
      w.write(dir, file)
      expect(realFs.readFileSync(file, 'utf8')).not.toBe(text)
    })
  }
})
