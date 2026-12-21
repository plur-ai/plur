// What `plur packs install` and `plur packs list` say about trust (#993, #996).
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { builtCliPath } from './helpers/built-cli.js'
import { run as packsCommand } from '../src/commands/packs.js'

const CLI = builtCliPath(join(__dirname, '..'))
const UNSIGNED = /Packs are not signed: .*anyone can type a name/
const SCAN = /catch accidents, not a determined sender/
let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'plur-packs-trust-')) })
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const run = (...args: string[]) => execFileSync(process.execPath, [CLI, ...args, '--path', join(dir, 'store')], { encoding: 'utf8' })

/** What a person at a terminal reads. */
async function text(...args: string[]): Promise<string> {
  let out = ''
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation(s => { out += String(s); return true })
  try { await packsCommand(args, { json: false, quiet: true, path: join(dir, 'store') }) } finally { spy.mockRestore() }
  return out
}

/** Put a pack in the store's packs folder. `licences`: what each memory states. */
function pack(name: string, manifest: string, licences: Array<string | null>) {
  const at = join(dir, 'store', 'packs', name)
  mkdirSync(at, { recursive: true })
  writeFileSync(join(at, 'SKILL.md'), `---\nname: ${name}\nversion: 1.0.0\ncreator: Somebody\n${manifest}---\n`)
  writeFileSync(join(at, 'engrams.yaml'), `engrams:\n${licences.map((l, i) =>
    `  - id: ENG-2026-01-01-00${i + 1}\n    version: 2\n    status: active\n    type: behavioral\n    scope: global\n    statement: Fact ${i} of ${name}\n${
      l ? `    provenance:\n      origin: x\n      license: ${l}\n` : ''}`).join('')}`)
}

it('the listing shows the licence the contents state, and that nothing is signed', () => {
  pack('mit-inside', '', ['mit', 'mit'])
  pack('two', 'license: mit\n', [null, 'apache-2.0'])
  pack('from-manifest', 'license: mit\n', [null])
  pack('silent', '', [null])
  const { packs } = JSON.parse(run('packs', 'list', '--json'))
  expect(Object.fromEntries(packs.map((p: any) => [p.name, p.license]))).toEqual({ 'mit-inside': 'mit', two: 'mixed', 'from-manifest': 'mit', silent: 'not stated' })
  for (const p of packs) expect(p).toMatchObject({ authenticity: 'unsigned', manifest: { license: p.license } })
  expect(JSON.stringify(packs)).not.toContain('cc-by-sa')
})

it('a person installing or listing packs reads that they are not signed and what the scans are for, with --quiet too', async () => {
  pack('demo', 'license: mit\n', ['mit'])
  const source = join(dir, 'demo')
  cpSync(join(dir, 'store', 'packs', 'demo'), source, { recursive: true })
  rmSync(join(dir, 'store'), { recursive: true })
  const hash = createHash('sha256').update(readFileSync(join(source, 'SKILL.md'))).update(readFileSync(join(source, 'engrams.yaml')))
  writeFileSync(join(source, 'INTEGRITY'), `sha256:${hash.digest('hex')}\n`)
  expect(await text('list')).not.toMatch(UNSIGNED)
  for (const out of [await text('install', source, '--accept-global'), await text('list')]) {
    expect(out).toMatch(UNSIGNED)
    expect(out).toMatch(SCAN)
  }
  expect(await text('list')).toContain('Licence: mit')
})
