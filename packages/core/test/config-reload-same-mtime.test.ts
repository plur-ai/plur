/**
 * The engine reloads config.yaml when it changes on disk. The change used to be
 * judged by modification time alone, so a rewrite that lands on the same
 * timestamp as the last load (a coarse filesystem clock, or two writes in one
 * tick) was missed and the engine kept the old stores for good.
 */
import { describe, it, expect, afterEach } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, statSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import yaml from 'js-yaml'
import { Plur } from '../src/index.js'

const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })

describe('config.yaml rewritten without its modification time moving', () => {
  it('is still noticed: a store added in the same timestamp tick is loaded', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'plur-config-stamp-'))
    dirs.push(dir)
    const file = join(dir, 'config.yaml')
    writeFileSync(file, yaml.dump({ index: false, embeddings: { enabled: false } }))
    // A whole-second time, so it can be set again exactly.
    const stamp = new Date(1_700_000_000_000)
    utimesSync(file, stamp, stamp)
    const plur = new Plur({ path: dir })
    expect((await plur.listStores()).filter(s => s.scope === 'project:added'), 'precondition: the store is not there yet').toHaveLength(0)

    const before = statSync(file)
    writeFileSync(file, yaml.dump({
      index: false, embeddings: { enabled: false },
      stores: [{ path: join(dir, 'added.yaml'), scope: 'project:added' }],
    }))
    // Put the modification time back exactly where it was at load.
    utimesSync(file, stamp, stamp)
    expect(statSync(file).mtimeMs, 'precondition: the modification time did not move').toBe(before.mtimeMs)

    expect((await plur.listStores()).map(s => s.scope), 'the engine kept the old config').toContain('project:added')
    plur.close()
  })
})
