/**
 * Formal-verification round 2 (spec/formal/PlurSpec/R2Persist.lean §2,
 * findings/r2-persist.md item 2, core-persistence#11): one store-shape rule and
 * one duplicate-id detector, for every reader.
 *
 *  - sync's `readEngramList` accepted a bare top-level array that the loader
 *    (`parseEngramFile`) and the backup gate refuse — sync would commit and push
 *    a store PLUR itself cannot load.
 *  - Postgres `save`/`updateMany` failed on a duplicate id inside one 500-row
 *    chunk ("cannot affect row a second time") but silently kept the LAST copy
 *    when the duplicates fell into different chunks — the outcome depended on
 *    where the chunk boundary fell.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import yaml from 'js-yaml'
import { sync, SyncStoreUnreadableError } from '../src/sync.js'
import { parseEngramFile, EngramStoreUnreadableError } from '../src/engrams.js'
import * as engramsMod from '../src/engrams.js'
import { validateStore } from '../src/backup.js'
import type { Engram } from '../src/schemas/engram.js'
import { isolateGitConfig } from './helpers/git-isolation.js'

function mkEngram(id: string, statement: string): Engram {
  return {
    id,
    statement,
    type: 'behavioral',
    scope: 'global',
    domain: 'plur.test',
    status: 'active',
    tags: [],
    activation: { retrieval_strength: 1.0, storage_strength: 1.0, frequency: 0, last_accessed: '2026-09-26' },
    feedback_signals: { positive: 0, negative: 0, neutral: 0 },
  } as unknown as Engram
}

const BARE = '- id: ENG-2026-09-26-001\n  statement: bare array\n'
const CANON = yaml.dump({ engrams: [mkEngram('ENG-2026-09-26-001', 'canonical')] })

describe('formal-r2-persist: one store-shape rule', () => {
  isolateGitConfig()
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'plur-r2shape-')) })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

  it('the loader and the backup gate refuse a bare top-level array', () => {
    const p = join(dir, 'engrams.yaml')
    writeFileSync(p, BARE)
    expect(() => parseEngramFile(p, BARE, Buffer.byteLength(BARE))).toThrow(EngramStoreUnreadableError)
    expect(validateStore(p).ok).toBe(false)
  })

  it('sync refuses a bare top-level array too, and commits nothing', () => {
    writeFileSync(join(dir, 'engrams.yaml'), BARE)
    expect(() => sync(dir)).toThrow(SyncStoreUnreadableError)
  })

  it('sync accepts the canonical shape', () => {
    writeFileSync(join(dir, 'engrams.yaml'), CANON)
    expect(sync(dir).action).toBe('initialized')
  })

  it('one duplicate-id detector, first-occurrence order', () => {
    const detect = (engramsMod as any).duplicateEngramIds
    expect(typeof detect).toBe('function')
    expect(detect([{ id: 'A' }, { id: 'B' }, { id: 'A' }, { id: 'B' }, { id: 'C' }, {}])).toEqual(['A', 'B'])
  })
})
