/**
 * Promise EXT-10: an extension's records, and its slot on a memory, never
 * leave this machine through a shared repository, a pack or a team server.
 * One test for each way out.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import yaml from 'js-yaml'
import { extensionRecords, extensionsDir, FileAppendLog, Plur, rememberExtension, type Engram } from '../../src/index.js'
import { EXTENSION_SLOT_KEY, withExtensionSlot } from '../../src/extensions/slots.js'
import { RemoteStore } from '../../src/store/remote-store.js'
import { heldRecoveryPath, loadEngrams } from '../../src/engrams.js'
import { sync } from '../../src/sync.js'
import { isolateGitConfig } from '../helpers/git-isolation.js'

isolateGitConfig({ defaultBranch: 'main' })

const SECRET = 'slot-canary-7f3a'
let base: string
let home: string
beforeEach(async () => {
  base = mkdtempSync(join(tmpdir(), 'plur-ext-local-'))
  home = join(base, 'home')
  mkdirSync(home)
})
afterEach(() => { rmSync(base, { recursive: true, force: true }) })

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
const everything = (dir: string): string => readdirSync(dir, { recursive: true, withFileTypes: true })
  .filter(e => e.isFile()).map(e => readFileSync(join(e.parentPath, e.name), 'utf8')).join('\n')
const row = (id: string, more: Record<string, unknown> = {}) => ({
  id, version: 2, status: 'active', type: 'behavioral', scope: 'group:team/x', visibility: 'public', statement: `Statement of ${id}`,
  activation: { retrieval_strength: 0.7, storage_strength: 1, frequency: 0, last_accessed: '2026-12-01' }, structured_data: { body: 'kept body' }, ...more,
}) as unknown as Engram
const store = (dir: string, engrams: unknown[]) => writeFileSync(join(dir, 'engrams.yaml'), yaml.dump({ engrams }))
const slotted = (id: string) => withExtensionSlot(row(id), 'router', { note: SECRET })
/** A slot written without the list of slots, for a name this home has known. */
const unlisted = (id: string) => row(id, { structured_data: { body: 'kept body', router: { note: SECRET } } })

describe('a pack', () => {
  it('carries the memory without the slot, its own list of slots included; other structured data stays', async () => {
    rememberExtension(home, 'router')
    const out = join(base, 'pack')
    const result = new Plur({ path: home, autoDiscover: false }).exportPack([slotted('ENG-2026-1201-001'), unlisted('ENG-2026-1201-002')], out, { name: 'p', version: '1.0.0', license: 'cc0-1.0', creator: 'me' } as never)
    expect(result.engram_count).toBe(2)
    const text = everything(out)
    expect(text).toContain('kept body')
    for (const gone of [SECRET, 'router', EXTENSION_SLOT_KEY]) expect(text).not.toContain(gone)
  })
})

describe('a shared git remote', () => {
  const remote = () => { const r = join(base, 'remote.git'); git(base, 'init', '--bare', '-b', 'main', r); return r }
  const committed = () => git(home, 'log', '-p', '--all')

  it('gets neither slots nor records, code or approvals; this machine keeps them', async () => {
    rememberExtension(home, 'router')
    await extensionRecords(new FileAppendLog(extensionsDir(home)), 'router').append('choices', { note: SECRET })
    writeFileSync(join(home, 'extensions-approved.yaml'), `approved: [] # ${SECRET}\n`)
    store(home, [slotted('ENG-2026-1201-001'), unlisted('ENG-2026-1201-002')])
    const r = remote()
    sync(home, r, { remoteType: 'shared' })
    expect(committed()).toContain('kept body')
    for (const gone of [SECRET, 'router', EXTENSION_SLOT_KEY]) expect(committed()).not.toContain(gone)
    expect(readFileSync(join(home, 'engrams.yaml'), 'utf8')).toContain(SECRET)
    expect(sync(home, undefined, { remoteType: 'shared' }).action).toBe('up-to-date')
  })

  it('a teammate\'s change is pulled and the slots are still here, also for a reader while the pull is unfinished', () => {
    store(home, [slotted('ENG-2026-1201-001')])
    const r = remote()
    sync(home, r, { remoteType: 'shared' })
    const other = join(base, 'other')
    git(base, 'clone', r, other)
    const theirs = yaml.load(readFileSync(join(other, 'engrams.yaml'), 'utf8')) as { engrams: Array<Record<string, unknown>> }
    theirs.engrams.push(row('ENG-2026-1201-009') as never)
    store(other, theirs.engrams)
    git(other, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-am', 'more')
    git(other, 'push')
    sync(home, undefined, { remoteType: 'shared' })
    const after = loadEngrams(join(home, 'engrams.yaml'))
    expect(after.map(e => e.id)).toEqual(['ENG-2026-1201-001', 'ENG-2026-1201-009'])
    expect(after[0].structured_data).toMatchObject({ body: 'kept body', router: { note: SECRET } })
    expect(git(home, 'log', '-p', '--all')).not.toContain(SECRET)
    expect(existsSync(heldRecoveryPath(home))).toBe(false)

    // Killed between setting the slots aside and putting them back.
    const staged = git(home, 'show', 'HEAD:engrams.yaml')
    const saved = readFileSync(join(home, 'engrams.yaml'), 'utf8')
    const { router, [EXTENSION_SLOT_KEY]: listed } = after[0].structured_data as Record<string, unknown>
    writeFileSync(heldRecoveryPath(home), JSON.stringify({ version: 1, files: [{ file: 'engrams.yaml', saved, staged: staged.trim(), held: [], slots: { [after[0].id]: { router, [EXTENSION_SLOT_KEY]: listed } } }] }))
    writeFileSync(join(home, 'engrams.yaml'), staged)
    expect(loadEngrams(join(home, 'engrams.yaml'))[0].structured_data).toMatchObject({ router: { note: SECRET } })
    sync(home, undefined, { remoteType: 'shared' })
    expect(readFileSync(join(home, 'engrams.yaml'), 'utf8')).toContain(SECRET)
    expect(existsSync(heldRecoveryPath(home))).toBe(false)
  })

  it('extension files a person committed by hand are taken out of the next commit', async () => {
    store(home, [row('ENG-2026-1201-001')])
    sync(home, undefined, { remoteType: 'shared' })
    await extensionRecords(new FileAppendLog(extensionsDir(home)), 'router').append('choices', 1)
    git(home, 'add', '-f', 'extensions')
    git(home, 'commit', '-m', 'by hand')
    sync(home, undefined, { remoteType: 'shared' })
    expect(git(home, 'ls-files')).not.toContain('extensions/')
    expect(existsSync(join(home, 'extensions/router/choices'))).toBe(true)
  })
})

it('a memory file in a repository is written without slots', async () => {
  const project = join(base, 'repo', '.plur')
  mkdirSync(project, { recursive: true })
  store(project, [slotted('ENG-2026-1201-001')])
  const plur = new Plur({ path: home, autoDiscover: false })
  const path = join(project, 'engrams.yaml')
  await (plur as unknown as { _writeEngrams(p: string, e: Engram[]): Promise<void> })._writeEngrams(path, loadEngrams(path))
  expect(readFileSync(path, 'utf8')).toContain('kept body')
  expect(readFileSync(path, 'utf8')).not.toContain(SECRET)
})

describe('a team server', () => {
  let server: Server
  const bodies: string[] = []
  beforeEach(async () => {
    bodies.length = 0
    server = createServer((req, res) => {
      let body = ''
      req.on('data', c => { body += c })
      req.on('end', () => { if (body) bodies.push(body); res.setHeader('content-type', 'application/json'); res.end('{"id":"ENG-2026-1201-001"}') })
    })
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  })
  afterEach(() => new Promise<void>(done => { server.close(() => done()) }))

  it('is sent no slot when a memory is added or changed', async () => {
    const remote = new RemoteStore(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, 'token', 'group:team/x')
    await remote.append(slotted('ENG-2026-1201-001'))
    await remote.patch('ENG-2026-1201-001', { statement: 'new words', structured_data: slotted('x').structured_data })
    expect(bodies).toHaveLength(2)
    expect(bodies[1]).toContain('new words')
    expect(bodies.join('\n')).not.toContain(SECRET)
  })
})

it('a purge takes the slot off every memory and leaves the rest of the memory', async () => {
  store(home, [slotted('ENG-2026-1201-001'), unlisted('ENG-2026-1201-002'), row('ENG-2026-1201-003')])
  const plur = new Plur({ path: home, autoDiscover: false })
  expect(await plur.countExtensionSlots('router')).toBe(2)
  expect(await plur.purgeExtensionSlots('router')).toBe(2)
  const left = loadEngrams(join(home, 'engrams.yaml'))
  expect(left.map(e => e.structured_data)).toEqual([{ body: 'kept body' }, { body: 'kept body' }, { body: 'kept body' }])
})
