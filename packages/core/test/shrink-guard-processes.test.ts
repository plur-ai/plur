/**
 * The shrink guard remembers across processes: many short processes that each
 * remove a few memories by a direct save cannot empty a store. A removal PLUR
 * makes on purpose, a pull and a restore neither trip it nor leave it wrong.
 * Every step here is a real child process.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { spawnSync } from 'child_process'
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'fs'
import { createRequire } from 'module'
import { tmpdir } from 'os'
import { join } from 'path'
import { pathToFileURL } from 'url'
import yaml from 'js-yaml'
import { loadEngrams, saveEngrams } from '../src/engrams.js'

const TSX = pathToFileURL(createRequire(__filename).resolve('tsx')).href
const ENGRAMS = pathToFileURL(join(__dirname, '..', 'src', 'engrams.ts')).href
const T = 180_000

const rows = (n: number): any[] => Array.from({ length: n }, (_, i) => ({
  id: `ENG-2026-12-06-${String(i + 1).padStart(3, '0')}`, statement: `fact ${i + 1}`, type: 'behavioral', scope: 'global', status: 'active', tags: [],
  activation: { retrieval_strength: 1, storage_strength: 1, frequency: 0, last_accessed: '2026-12-06' },
  feedback_signals: { positive: 0, negative: 0, neutral: 0 },
}))

describe('the shrink guard across processes', () => {
  let dir: string, file: string, mark: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'plur-shrink-'))
    file = join(dir, 'engrams.yaml'); mark = `${file}.shrink`
    saveEngrams(file, rows(100))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  /** One child process: load, change the number of rows by `delta`, save. True when the save went through. */
  const child = (delta: number, opts = '{}'): boolean => {
    const script = join(dir, 'child.mts')
    writeFileSync(script, `
      import { loadEngrams, saveEngrams } from ${JSON.stringify(ENGRAMS)}
      const all = loadEngrams(${JSON.stringify(file)})
      try { saveEngrams(${JSON.stringify(file)}, all.slice(0, all.length + ${delta}), ${opts}); process.stdout.write('saved') }
      catch (e) { process.stdout.write(e.name) }`)
    const r = spawnSync(process.execPath, ['--import', TSX, script], { encoding: 'utf8', env: { ...process.env, HOME: dir } })
    expect(['saved', 'EngramStoreShrinkError'], r.stderr).toContain(r.stdout)
    return r.stdout === 'saved'
  }

  it('processes that each remove a few rows are refused past 10% in all, also with rewrites in between', () => {
    expect(child(-4)).toBe(true)
    if (process.platform !== 'win32') expect(statSync(mark).mode & 0o777).toBe(0o600)
    expect(child(0), 'a recall rewrites the file with the same rows').toBe(true)
    expect(child(-4)).toBe(true)
    for (let i = 0; i < 3; i++) expect(child(-4)).toBe(false)
    expect(loadEngrams(file)).toHaveLength(92)
  }, T)

  it('a declared removal goes through and starts afresh', () => {
    expect(child(-8)).toBe(true)
    expect(child(-42, '{ allowShrink: true }')).toBe(true)
    expect(existsSync(mark)).toBe(false)
    expect(child(-4)).toBe(true)
  }, T)

  it('a file a pull or a restore replaced is judged as it is now', () => {
    expect(child(-8)).toBe(true)
    writeFileSync(file, yaml.dump({ engrams: rows(60) }))
    expect(child(-3)).toBe(true)
    expect(child(-4)).toBe(false)
    writeFileSync(file, yaml.dump({ engrams: rows(100) }))
    expect(child(-8)).toBe(true)
  }, T)

  it('an unreadable mark does not block a save', () => {
    writeFileSync(mark, '{broken')
    expect(child(-4)).toBe(true)
  }, T)
})
