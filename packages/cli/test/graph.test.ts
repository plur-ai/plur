// `plur graph` writes the store as one private, offline page (#2062).
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { spawnSync } from 'child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import { Plur } from '@plur-ai/core'
import { builtCliPath } from './helpers/built-cli.js'

const CLI = builtCliPath(join(__dirname, '..'))
let base: string, store: string
beforeEach(async () => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'plur-graph-')))
  store = join(base, 'store')
  const plur = new Plur({ path: store })
  await plur.learn('Redis is used for the caching layer', { scope: 'group:acme/ops', domain: 'acme.cache' })
  await plur.learn('Redis requires memory monitoring', { scope: 'group:acme/ops' })
  await plur.recall('Redis caching memory')
  await plur.recall('Redis caching memory')
  const gone = await plur.learn('Redis password rotation is on Fridays', { scope: 'global' })
  await plur.forget(gone.id)
})
afterEach(() => { rmSync(base, { recursive: true, force: true }) })

const graph = (...args: string[]) => {
  const r = spawnSync('node', [CLI, 'graph', '--no-open', '--path', store, ...args], { encoding: 'utf8', timeout: 30_000, env: { ...process.env, TMPDIR: base, TMP: base, TEMP: base } })
  return { status: r.status, out: r.stdout, text: r.stdout + r.stderr }
}
const page = () => readFileSync(join(base, 'g.html'), 'utf8')

describe('plur graph', () => {
  it('writes the active memories, their links and the recorded strengths', () => {
    const r = graph('--out', join(base, 'g.html'))
    expect(r.status, r.text).toBe(0)
    expect(JSON.parse(r.out)).toMatchObject({ file: join(base, 'g.html'), engrams: 2, associations: 1, recorded: 1, anonymised: false })
    expect(page()).toContain('Redis is used for the caching layer')
    expect(page()).toMatch(/,0,\[[\d.]+,0\.35\]\]/)
    expect(page()).not.toContain('password rotation')
  }, 60_000)

  it.each(['--anonymise', '--anonymize'])('%s leaves out ids, words, scopes, domains and the store path', flag => {
    const r = graph('--out', join(base, 'g.html'), flag)
    expect(JSON.parse(r.out)).toMatchObject({ engrams: 2, associations: 1, anonymised: true })
    expect(page()).not.toMatch(/Redis|caching|acme|ENG-/)
    expect(page()).not.toContain(store)
  }, 60_000)

  it.skipIf(process.platform === 'win32')('writes a file only its owner can read, over a wider one too', () => {
    writeFileSync(join(base, 'g.html'), 'old', { mode: 0o644 })
    expect(graph('--out', join(base, 'g.html')).status).toBe(0)
    expect(statSync(join(base, 'g.html')).mode & 0o777).toBe(0o600)
  }, 60_000)

  it.skipIf(process.platform === 'win32')('does not write through a symbolic link', () => {
    writeFileSync(join(base, 'target.txt'), 'mine')
    symlinkSync(join(base, 'target.txt'), join(base, 'g.html'))
    const r = graph('--out', join(base, 'g.html'))
    expect(r.status).toBe(1)
    expect(r.text).toContain('symbolic link')
    expect(readFileSync(join(base, 'target.txt'), 'utf8')).toBe('mine')
  }, 60_000)

  it('without --out, uses a new private folder outside the store', () => {
    const file = JSON.parse(graph().out).file as string
    expect(existsSync(file)).toBe(true)
    expect(file.startsWith(store)).toBe(false)
    if (process.platform !== 'win32') expect(statSync(dirname(file)).mode & 0o777).toBe(0o700)
  }, 60_000)

  it('does not change the store', () => {
    const before = readFileSync(join(store, 'engrams.yaml'), 'utf8'), files = readdirSync(store).sort()
    graph('--out', join(base, 'g.html'))
    expect(readFileSync(join(store, 'engrams.yaml'), 'utf8')).toBe(before)
    expect(readdirSync(store).sort()).toEqual(files)
  }, 60_000)

  it('is refused in a folder where memory is not on', () => {
    const r = spawnSync('node', [CLI, 'graph', '--no-open', '--path', store, '--out', join(base, 'g.html')], { cwd: base, encoding: 'utf8', timeout: 30_000 })
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('no decision for this folder')
    expect(existsSync(join(base, 'g.html'))).toBe(false)
  }, 60_000)

  it('an empty store is an error, and nothing is written', () => {
    const empty = join(base, 'empty')
    mkdirSync(empty)
    const r = spawnSync('node', [CLI, 'graph', '--no-open', '--path', empty, '--out', join(base, 'g.html')], { encoding: 'utf8', timeout: 30_000 })
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('no memories')
    expect(existsSync(join(base, 'g.html'))).toBe(false)
  }, 60_000)
})
