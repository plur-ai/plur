/**
 * The life of a folder question's one-time codes: where they are kept, how
 * long they count, and what one answer does to the others (#1491, #1495, #1545).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import yaml from 'js-yaml'
import {
  answerFolderNotNow, consumeFolderNonce, endFolderNonceSession, FOLDER_NONCE_TTL_MS, folderNonceOutstanding, folderNotNowGiven, issueFolderNonce,
  setFolderEntry, sweepFolderNonces, verifyFolderNonce,
} from '../src/folders.js'
import { clearFolderAsk, folderAskOnce } from '../src/folder-ask.js'
import { ensurePrivateDir, isPrivateDir } from '../src/private-dir.js'

let base: string, root: string, work: string, dir: string, savedTmp: string | undefined
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'plur-nonce-life-')))
  root = join(base, 'store'); work = join(base, 'work'); dir = join(root, 'folder-nonces')
  mkdirSync(root); mkdirSync(work); mkdirSync(join(base, 'tmp'))
  savedTmp = process.env.TMPDIR
  process.env.TMPDIR = join(base, 'tmp')
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
})
afterEach(() => {
  vi.restoreAllMocks()
  if (savedTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = savedTmp
  rmSync(base, { recursive: true, force: true })
})
const opts = { configuredScopes: [] }
const posix = process.platform !== 'win32'

describe('where the codes are kept', () => {
  it.skipIf(!posix)('a folder others can write to is refused, for issuing and for redeeming', () => {
    const nonce = issueFolderNonce(root, 's', work, { mode: 'on' })
    chmodSync(dir, 0o777)
    expect(() => issueFolderNonce(root, 's', work, { mode: 'on' })).toThrow(/folder-nonces/)
    expect(() => setFolderEntry(root, work, { mode: 'on' }, { ...opts, nonce })).toThrow(expect.objectContaining({ code: 'nonce-store' }))
    expect(existsSync(join(root, 'folders.yaml'))).toBe(false)
  })

  it.skipIf(!posix)('a symlinked folder is refused, and nothing is deleted through it', () => {
    const elsewhere = join(base, 'elsewhere'); mkdirSync(elsewhere, { mode: 0o700 })
    const nonce = 'a'.repeat(32)
    const planted = join(elsewhere, 's.yaml')
    writeFileSync(planted, yaml.dump({ session: 's', nonces: [{ nonce, folder: work, answer: { trusted: true }, issued_at: Date.now() }] }))
    symlinkSync(elsewhere, dir)
    expect(() => setFolderEntry(root, work, { trusted: true }, { ...opts, nonce })).toThrow(expect.objectContaining({ code: 'nonce-store' }))
    expect(() => issueFolderNonce(root, 's', work, { mode: 'on' })).toThrow()
    sweepFolderNonces(root, Date.now() + 10 * FOLDER_NONCE_TTL_MS)
    endFolderNonceSession(root, 's')
    expect(existsSync(planted)).toBe(true)
  })

  it.skipIf(!posix)('the shared rule: our own readable folder is tightened, a writable one only when asked, a link never', () => {
    const d = join(base, 'd')
    expect(ensurePrivateDir(d)).toBe(true)
    expect(lstatSync(d).mode & 0o777).toBe(0o700)
    chmodSync(d, 0o755)
    expect(isPrivateDir(d)).toBe(true)
    expect(ensurePrivateDir(d)).toBe(true)
    expect(lstatSync(d).mode & 0o777).toBe(0o700)
    chmodSync(d, 0o775)
    expect(isPrivateDir(d)).toBe(false)
    expect(ensurePrivateDir(d)).toBe(false)
    expect(ensurePrivateDir(d, { tightenWritable: true })).toBe(true)
    expect(isPrivateDir(d)).toBe(true)
    symlinkSync(d, join(base, 'link'))
    expect(ensurePrivateDir(join(base, 'link'), { tightenWritable: true })).toBe(false)
    expect(isPrivateDir(join(base, 'link'))).toBe(false)
    expect(isPrivateDir(join(base, 'missing'))).toBe(false)
  })
})

describe('how long a code counts', () => {
  it('one dated in the future is refused; a minute of clock skew is not', () => {
    const now = Date.now()
    const far = issueFolderNonce(root, 's', work, { mode: 'on' }, now + 10 * 365 * 86_400_000)
    expect(() => verifyFolderNonce(root, far, work, { mode: 'on' }, now)).toThrow(expect.objectContaining({ code: 'nonce-expired' }))
    const near = issueFolderNonce(root, 's', work, { mode: 'on' }, now + 30_000)
    expect(() => verifyFolderNonce(root, near, work, { mode: 'on' }, now)).not.toThrow()
  })

  it('expired codes leave a live session\'s file with the next one issued', () => {
    const now = Date.now()
    issueFolderNonce(root, 's', work, { mode: 'on' }, now - FOLDER_NONCE_TTL_MS - 1)
    issueFolderNonce(root, 's', join(base, 'tmp'), { mode: 'on' }, now)
    const file = join(dir, readdirSync(dir)[0])
    expect((yaml.load(readFileSync(file, 'utf8')) as { nonces: unknown[] }).nonces).toHaveLength(1)
  })
})

describe('a session that was already asked', () => {
  it('does not open the store again (#1495)', () => {
    let opened = 0
    const ask = () => folderAskOnce({ dir: work, root, sessionId: 'asked-once', policy: { mode: 'ask', remoteAllowed: false, source: 'default' }, plur: () => { opened++; return null } })
    expect(ask()).toContain('no decision for this folder yet')
    expect(ask()).toBeNull()
    expect(opened).toBe(1)
  })
})

describe('one question, one answer', () => {
  it('after --on, the same question\'s --trusted and --off codes are refused; another folder\'s is not', () => {
    const on = issueFolderNonce(root, 's', work, { mode: 'on' })
    const trusted = issueFolderNonce(root, 's', work, { trusted: true })
    const off = issueFolderNonce(root, 's', work, { mode: 'off' })
    const other = join(base, 'other'); mkdirSync(other)
    const elsewhere = issueFolderNonce(root, 's', other, { mode: 'on' })
    setFolderEntry(root, work, { mode: 'on' }, { ...opts, nonce: on })
    expect(() => consumeFolderNonce(root, trusted, work, { trusted: true })).toThrow(expect.objectContaining({ code: 'nonce-unknown' }))
    expect(() => consumeFolderNonce(root, off, work, { mode: 'off' })).toThrow(expect.objectContaining({ code: 'nonce-unknown' }))
    setFolderEntry(root, other, { mode: 'on' }, { ...opts, nonce: elsewhere })
  })

  it('"not now" is recorded when it is given, and only then', () => {
    const on = issueFolderNonce(root, 's', work, { mode: 'on' })
    const notNow = issueFolderNonce(root, 's', work, { notNow: true })
    expect(folderNotNowGiven(root, 's', notNow)).toBe(false)
    answerFolderNotNow(root, work, notNow)
    expect(folderNotNowGiven(root, 's', notNow)).toBe(true)
    expect(folderNonceOutstanding(root, 's', on)).toBe(false)
    // A swept or ended session is no answer.
    endFolderNonceSession(root, 's')
    expect(folderNotNowGiven(root, 's', notNow)).toBe(false)
  })
})

describe('asked once', () => {
  const ask = (plur: unknown) => folderAskOnce({
    dir: work, sessionId: 'ask-life', root, plur: plur as never,
    policy: { mode: 'ask', remoteAllowed: false, source: 'default' },
  })
  afterEach(() => clearFolderAsk('ask-life'))

  it('a hook that dies while preparing the question has not asked it', () => {
    writeFileSync(join(root, 'config.yaml'), 'stores:\n  - path: /x/a.yaml\n    scope: project:a\n  - path: /x/b.yaml\n    scope: project:b\n')
    // Not an error the question survives: the process is gone at this point.
    class Killed { }
    const asked = existsSync(join(base, 'tmp', 'plur-sessions')) ? readdirSync(join(base, 'tmp', 'plur-sessions')) : []
    expect(asked).toEqual([])
    const during = { suggestScope: () => { seen = existsSync(join(base, 'tmp', 'plur-sessions')) ? readdirSync(join(base, 'tmp', 'plur-sessions')) : []; throw new Killed() } }
    let seen: string[] | null = null
    expect(ask(during)).toContain('no decision for this folder yet')
    expect(seen).toEqual([])
    expect(ask(null)).toBeNull()
  })

  it.skipIf(!posix)('with no place for its codes the question is asked without any, once', () => {
    mkdirSync(dir); chmodSync(dir, 0o777)
    const text = ask(null)
    expect(text).toContain('no decision for this folder yet')
    expect(text).toContain(`folders set ${work} --on`)
    expect(text).not.toContain('--nonce')
    expect(readdirSync(dir)).toEqual([])
    expect(ask(null)).toBeNull()
  })
})
