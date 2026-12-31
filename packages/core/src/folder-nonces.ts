import { existsSync, readFileSync, readdirSync, rmSync, statSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import { randomBytes } from 'crypto'
import yaml from 'js-yaml'
import { makeStoreDir } from './store-access.js'
import { withLock } from './file-lock.js'
import { atomicWrite } from './atomic-write.js'
import { ensurePrivateDir, folderCodeDir, isOwnDir, isPrivateDir } from './private-dir.js'
import { safeSessionKey } from './session-files.js'
import { escapedText as escapedPath, scopeArg } from './shell.js'
import { folderEntryKey, folderMapPath, type FolderMode } from './folder-match.js'
import { PlurError } from './errors.js'

/**
 * One-time nonce store, sweep, host matching, and shared folder-map lock
 * (split from folders.ts).
 */

export type FolderMapErrorCode = 'malformed' | 'nonce-required' | 'nonce-unknown' | 'nonce-expired' | 'nonce-folder' | 'nonce-answer' | 'nonce-session' | 'nonce-stale' | 'nonce-store' | 'scope-unconfigured' | 'invalid' | 'covers-home'

export class FolderMapError extends PlurError {
  public override readonly code: FolderMapErrorCode
  constructor(code: FolderMapErrorCode, message: string) {
    super(code, message)
    this.code = code
    this.name = 'FolderMapError'
  }
}

export interface FolderChange {
  mode?: FolderMode
  scope?: string
  /** true sets `trusted`, false clears it. */
  trusted?: boolean
  /** true sets `lock_scope`, false clears it. */
  lockScope?: boolean
}

/**
 * The one answer a nonce authorises: a `set` (the same shape as the
 * FolderChange it will be compared with) or the removal of the entry.
 * `plur trust` is the answer `{ trusted: true }`. `folders set --no-trusted`
 * is `{ trusted: false }`; `plur untrust` needs no nonce.
 * `{ notNow: true }` is the MCP question's "not now": its nonce
 * authorises no write at all; `plur folders set --not-now` only consumes it,
 * which tells the MCP session that asked to stop asking.
 */
export type FolderAnswer = FolderChange | { remove: true } | { notNow: true }

/**
 * Serialise every read-modify-write of folders.yaml, legacy trust.yaml
 * revocations, and the nonce files, so parallel `plur folders set` calls never
 * lose writes. One lock file, `folders.yaml.lock`, covers all of them.
 * Reentrant within a process (these functions are synchronous and call each
 * other); across processes it is core's O_EXCL `withLock`.
 */
let lockHeld = false
/** Run `fn` holding the folder-map lock (reentrant). */
export function withFolderMapLock<T>(root: string, fn: () => T): T {
  if (lockHeld) return fn()
  if (!existsSync(root)) makeStoreDir(root)
  return withLock(folderMapPath(root), () => {
    lockHeld = true
    try { return fn() } finally { lockHeld = false }
  }, { maxRetries: 12, baseDelay: 25 })
}

/**
 * The comparable form of an answer. `--scope X` means on, so it equals
 * `--scope X --on`; everything else must match exactly, `trusted` included
 * (absent, true and false are three different answers).
 */
function answerKey(a: FolderAnswer | undefined | null): string | null {
  if (!a || typeof a !== 'object') return null
  if ('remove' in a) return a.remove === true ? 'remove' : null
  if ('notNow' in a) return a.notNow === true ? 'not-now' : null
  const mode = a.mode ?? (a.scope !== undefined ? 'on' : null)
  return JSON.stringify(['set', mode, a.scope ?? null, a.trusted ?? null, a.lockScope ?? null])
}

function describeAnswer(a: FolderAnswer | undefined | null): string {
  if (!a || typeof a !== 'object') return 'no answer'
  if ('remove' in a) return 'removing the entry'
  if ('notNow' in a) return '--not-now'
  const parts: string[] = []
  if (a.mode === 'remote-only') parts.push('--remote-only')
  // A scope that does not fit the grammar is not echoed: it came from a
  // command line or a nonce file, and this text is shown to an agent.
  if (a.scope !== undefined) parts.push(`--scope ${scopeArg(a.scope) ?? '<scope>'}`)
  else if (a.mode !== undefined && a.mode !== 'remote-only') parts.push(`--${a.mode}`)
  if (a.trusted === true) parts.push('--trusted')
  if (a.trusted === false) parts.push('--no-trusted')
  if (a.lockScope !== undefined) parts.push(a.lockScope ? '--lock-scope' : '--no-lock-scope')
  return parts.join(' ') || 'no answer'
}

/** How long an unconsumed nonce lives if its session never reports its end. */
export const FOLDER_NONCE_TTL_MS = 24 * 60 * 60 * 1000

/**
 * `session_bound`: the nonce works only from the session it was issued in,
 * named by the redeeming command. Set by an issuer whose
 * host passes the session to the commands the agent runs (the opencode
 * plugin, through shell.env). The editor hooks' hosts cannot, so theirs are
 * unbound and work from any shell.
 */
interface NonceRecord { nonce: string; folder: string; answer?: FolderAnswer; issued_at: number; session_bound?: boolean }
/**
 * `host_pid`: the process that asked, recorded by an issuer that lives
 * in the editor's own process (the opencode plugin), so the PLUR MCP server
 * that editor started can show that same question instead of a second one
 * (hostFolderNonces).
 */
interface NonceFile {
  session: string; nonces: NonceRecord[]; host_pid?: number; host_started?: number
  /** The "not now" nonces the user's command consumed, and when: the only record that the answer was given. */
  not_now?: Array<{ nonce: string; at: number }>
}

/**
 * The process that asked a folder question: its id and when it
 * started (ms since the epoch). The start time tells a reused process id
 * from the process that asked.
 */
export interface FolderAskHost { pid: number; startedAt: number }

/** How far a host's start time, as measured by a child (`ps` etime, whole seconds), may differ from its own. */
export const FOLDER_HOST_START_TOLERANCE_MS = 3000

function nonceDir(root: string): string {
  return folderCodeDir(root)
}

/** Clock skew tolerated for an `issued_at` in the future. */
const NONCE_FUTURE_SKEW_MS = 60_000

/** Within its lifetime: neither past the TTL nor dated in the future, where it would have no end. */
function liveAt(issued: number, now: number): boolean {
  return now - issued <= FOLDER_NONCE_TTL_MS && issued - now <= NONCE_FUTURE_SKEW_MS
}

function unusableNonceDir(root: string): FolderMapError {
  return new FolderMapError('nonce-store',
    `${escapedPath(nonceDir(root))} holds the folder question's one-time codes and must be a folder of yours that nobody else can write to ` +
    '(not a symlink); it is not, so no code was issued or accepted and nothing was changed. Remove it, and the next question creates it again.')
}

/** The nonce files' names; none for a missing folder, or one whose contents are not to be believed. */
function nonceFileNames(root: string): string[] {
  if (!isPrivateDir(nonceDir(root))) return []
  try { return readdirSync(nonceDir(root)).filter(f => f.endsWith('.yaml')) } catch { return [] }
}

function nonceFile(root: string, sessionId: string): string {
  return join(nonceDir(root), `${safeSessionKey(sessionId)}.yaml`)
}

function readNonceFile(file: string): NonceFile | null {
  try {
    const raw = yaml.load(readFileSync(file, 'utf8')) as NonceFile | null
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.nonces)) return null
    // Only well-formed records: a null or garbage
    // record in one hand-edited or corrupted file must not make every
    // session's folder answer fail with a TypeError.
    const nonces = raw.nonces.filter((r: unknown): r is NonceRecord =>
      !!r && typeof r === 'object' &&
      typeof (r as NonceRecord).nonce === 'string' &&
      typeof (r as NonceRecord).folder === 'string' &&
      typeof (r as NonceRecord).issued_at === 'number')
    const host = (raw as { host_pid?: unknown }).host_pid
    const started = (raw as { host_started?: unknown }).host_started
    return {
      session: typeof raw.session === 'string' ? raw.session : '',
      nonces,
      ...(typeof host === 'number' && Number.isInteger(host) && host > 0 ? { host_pid: host } : {}),
      ...(typeof started === 'number' && Number.isFinite(started) ? { host_started: started } : {}),
      ...(Array.isArray(raw.not_now)
        ? { not_now: raw.not_now.filter(r => !!r && typeof r.nonce === 'string' && typeof r.at === 'number') }
        : {}),
    }
  } catch {
    return null
  }
}

function writeNonceFile(file: string, data: NonceFile): void {
  if (data.nonces.length === 0 && !data.not_now?.length) { rmSync(file, { force: true }); return }
  atomicWrite(file, yaml.dump(data), { mode: 0o600 })
}

/**
 * Issue a single-use nonce letting `sessionId`'s ask flow record exactly `answer`
 * for exactly `folder` (one nonce per offered answer; `{ mode: 'on' }` does not
 * authorise `--trusted`, `--off`, another scope or `rm`). The folder is keyed as a
 * write records it (folderEntryKey), which verifyFolderNonce compares; `literal`
 * must match the write's own `literal` option.
 */
export function issueFolderNonce(
  root: string, sessionId: string, folder: string, answer: FolderAnswer, now: number = Date.now(),
  options: { home?: string; literal?: boolean; bindSession?: boolean; host?: FolderAskHost } = {},
): string {
  if (answerKey(answer) === null) throw new FolderMapError('invalid', 'A folder nonce needs the answer it authorises.')
  const key = folderEntryKey(folder, options.home ?? homedir(), options.literal === true)
  return withFolderMapLock(root, () => issueFolderNonceUnlocked(root, sessionId, key, answer, now, options.bindSession === true, options.host))
}

function issueFolderNonceUnlocked(root: string, sessionId: string, key: string, answer: FolderAnswer, now: number, bound: boolean, host?: FolderAskHost): string {
  // Twice: the first call creates the folder, and only then can its drive be
  // seen to keep no modes, which moves the codes elsewhere (folderCodeDir).
  if (!ensurePrivateDir(nonceDir(root)) && !ensurePrivateDir(nonceDir(root))) throw unusableNonceDir(root)
  // Orphans of sessions whose end was never reported go first.
  sweepFolderNoncesUnlocked(root, now)
  const file = nonceFile(root, sessionId)
  const data = readNonceFile(file) ?? { session: safeSessionKey(sessionId), nonces: [] }
  // The file is this session's by its name; a wrong `session:` field (hand
  // edited) would make every nonce issued into it refused.
  data.session = safeSessionKey(sessionId)
  if (host && Number.isInteger(host.pid) && host.pid > 0 && Number.isFinite(host.startedAt)) {
    data.host_pid = host.pid
    data.host_started = Math.round(host.startedAt)
  }
  const nonce = randomBytes(16).toString('hex')
  // The same key a write of this folder records: `~` expands
  // to the home, a literal folder is canonicalised, a glob is kept as typed.
  data.nonces.push({ nonce, folder: key, answer: cleanAnswer(answer), issued_at: now, ...(bound ? { session_bound: true } : {}) })
  writeNonceFile(file, data)
  return nonce
}

/** Only the fields an answer has, so the nonce file holds nothing else. */
function cleanAnswer(a: FolderAnswer): FolderAnswer {
  if ('remove' in a) return { remove: true }
  if ('notNow' in a) return { notNow: true }
  return {
    ...(a.mode !== undefined ? { mode: a.mode } : {}),
    ...(a.scope !== undefined ? { scope: a.scope } : {}),
    ...(a.trusted !== undefined ? { trusted: a.trusted } : {}),
    ...(a.lockScope !== undefined ? { lockScope: a.lockScope } : {}),
  }
}

/**
 * True while `nonce` is still in `sessionId`'s nonce file: issued, not yet
 * consumed, and the session not ended. An unreadable file answers false.
 */
export function folderNonceOutstanding(root: string, sessionId: string, nonce: string): boolean {
  if (!isPrivateDir(nonceDir(root))) return false
  const data = readNonceFile(nonceFile(root, sessionId))
  return !!data && data.nonces.some(r => r.nonce === nonce)
}

/**
 * True when the user answered "not now" with `nonce`: `plur folders set
 * --not-now` consumed it. A nonce that is merely gone (swept, or its session
 * ended) is no answer.
 */
export function folderNotNowGiven(root: string, sessionId: string, nonce: string): boolean {
  if (!isPrivateDir(nonceDir(root))) return false
  return !!readNonceFile(nonceFile(root, sessionId))?.not_now?.some(r => r.nonce === nonce)
}

/**
 * The "not now" answer of the MCP folder question: verify `nonce`
 * as issued for `{ notNow: true }` on exactly `folder` (and, for a
 * session-bound nonce, from its own session), then consume it. Writes
 * nothing to the folder map; the folder stays undecided. Throws
 * FolderMapError as verifyFolderNonce does.
 */
export function answerFolderNotNow(
  root: string, folder: string, nonce: string,
  options: { home?: string; session?: string; now?: number } = {},
): void {
  consumeFolderNonce(root, nonce, folder, { notNow: true }, options.now ?? Date.now(), { home: options.home, session: options.session })
}

/**
 * Delete the nonce files of sessions whose end was never reported (a server
 * killed outright, a missed SessionEnd hook), and the expired records of the
 * others: what is past FOLDER_NONCE_TTL_MS can no longer be redeemed. One
 * dated in the future is refused when redeemed, not deleted here: the clock
 * may have been set back under a live session. A file that cannot be read is judged by its age on disk.
 * Redemption reads every file in the directory, so orphans must not pile up.
 * Runs on every issue, and from the MCP server at start.
 */
export function sweepFolderNonces(root: string, now: number = Date.now()): void {
  if (!existsSync(nonceDir(root))) return
  withFolderMapLock(root, () => sweepFolderNoncesUnlocked(root, now))
}

function sweepFolderNoncesUnlocked(root: string, now: number): void {
  for (const name of nonceFileNames(root)) {
    const file = join(nonceDir(root), name)
    try {
      // A file with no valid record (unreadable, or only garbage) is judged
      // by its age on disk.
      const data = readNonceFile(file)
      if (!data || (data.nonces.length === 0 && !data.not_now?.length)) {
        if (now - statSync(file).mtimeMs > FOLDER_NONCE_TTL_MS) rmSync(file, { force: true })
        continue
      }
      const nonces = data.nonces.filter(r => now - r.issued_at <= FOLDER_NONCE_TTL_MS)
      const notNow = (data.not_now ?? []).filter(r => now - r.at <= FOLDER_NONCE_TTL_MS)
      if (nonces.length === data.nonces.length && notNow.length === (data.not_now?.length ?? 0)) continue
      writeNonceFile(file, { ...data, nonces, not_now: notNow })
    } catch { /* best-effort: a file that vanished or cannot be removed is left */ }
  }
}

/**
 * The outstanding nonces a host process issued for `folder`: from the
 * newest session file whose host is one of `hosts` — the same process id AND
 * the same start time, within FOLDER_HOST_START_TOLERANCE_MS, so a reused id
 * never matches — and that still holds unexpired nonces
 * for exactly that folder (the key a write of it records). Null when there is
 * none. Read-only; consumes nothing.
 */
export function hostFolderNonces(
  root: string, hosts: FolderAskHost[], folder: string, now: number = Date.now(), home: string = homedir(),
): { session: string; nonces: Array<{ nonce: string; answer: FolderAnswer }> } | null {
  if (hosts.length === 0) return null
  const key = folderEntryKey(folder, home, false)
  const names = nonceFileNames(root)
  let best: { session: string; newest: number; nonces: Array<{ nonce: string; answer: FolderAnswer }> } | null = null
  for (const name of names) {
    const data = readNonceFile(join(nonceDir(root), name))
    if (!data || data.host_pid === undefined || data.host_started === undefined || !data.session) continue
    if (!hosts.some(h => h.pid === data.host_pid && Math.abs(h.startedAt - data.host_started!) <= FOLDER_HOST_START_TOLERANCE_MS)) continue
    const live = data.nonces.filter(r => r.folder === key && r.answer && liveAt(r.issued_at, now))
    if (live.length === 0) continue
    const newest = Math.max(...live.map(r => r.issued_at))
    if (!best || newest > best.newest) best = { session: data.session, newest, nonces: live.map(r => ({ nonce: r.nonce, answer: r.answer! })) }
  }
  return best ? { session: best.session, nonces: best.nonces } : null
}

/** The comparable form of a folder answer: the same for every way of writing the same answer. */
export function folderAnswerKey(a: FolderAnswer): string | null {
  return answerKey(a)
}

/** Drop every nonce of `sessionId` — called when the session ends. */
export function endFolderNonceSession(root: string, sessionId: string): void {
  // Nothing is deleted through a symlink or in another user's folder.
  if (isOwnDir(nonceDir(root))) rmSync(nonceFile(root, sessionId), { force: true })
}

/**
 * Verify and consume `nonce` for `answer` on `folder` in one step. See verifyFolderNonce.
 */
export function consumeFolderNonce(
  root: string, nonce: string, folder: string, answer: FolderAnswer, now: number = Date.now(),
  options: { home?: string; literal?: boolean; session?: string } = {},
): void {
  withFolderMapLock(root, () => verifyFolderNonce(root, nonce, folder, answer, now, options.home ?? homedir(), options.literal === true, options.session)())
}

/**
 * Verify `nonce` for `answer` on `folder` and return the function that
 * consumes it, and with it every other nonce of the same question (the same
 * session and folder): one question allows one answer. Writers call that only after their write succeeded, so a
 * failed write never burns the nonce. Throws a FolderMapError when the nonce
 * is unknown (never issued, already used, or its session ended), expired
 * (removed on the spot), or was issued for a different folder or a different
 * answer (left in place, so the answer it was issued for still works). A
 * record with no bound answer (an older format) authorises nothing.
 */
export function verifyFolderNonce(
  root: string, nonce: string, folder: string, answer: FolderAnswer, now: number = Date.now(), home: string = homedir(),
  literal = false, session?: string,
): () => void {
  // Checked against exactly the key the write records. canonicalize(folder)
  // alone would check a quoted `~/x` as `<cwd>/~/x` while it is written as
  // `$HOME/x`, so a nonce for one folder could write another.
  // `literal` is the write's own: a literal write of `sub?`
  // records the canonical folder, so it is checked against that, not `sub?`.
  return verifyNonceForKey(root, nonce, folderEntryKey(folder, home, literal), answer, now, session)
}

/** {@link verifyFolderNonce} for a writer that has already resolved its folder: it checks and writes the same one. */
export function verifyNonceForKey(root: string, nonce: string, key: string, answer: FolderAnswer, now: number = Date.now(), session?: string): () => void {
  const dir = nonceDir(root)
  if (existsSync(dir) && !isPrivateDir(dir)) throw unusableNonceDir(root)
  for (const f of nonceFileNames(root)) {
    const file = join(dir, f)
    const data = readNonceFile(file)
    if (!data) continue
    const idx = data.nonces.findIndex(r => r.nonce === nonce)
    if (idx < 0) continue
    const rec = data.nonces[idx]
    // Session binding, checked before anything is
    // consumed or removed, so a refused nonce still works where it belongs.
    const sameSession = session !== undefined && data.session === safeSessionKey(session)
    if ((session !== undefined && !sameSession) || (rec.session_bound === true && !sameSession)) {
      throw new FolderMapError('nonce-session',
        'That nonce belongs to another session (or this command names none); nothing was changed. ' +
        'Run the command from the session that showed it, or decide by hand in a terminal: plur folders set <folder> --on | --off.')
    }
    if (!liveAt(rec.issued_at, now)) {
      data.nonces.splice(idx, 1)
      writeNonceFile(file, data)
      throw new FolderMapError('nonce-expired', 'That nonce has expired; nothing was changed.')
    }
    if (rec.folder !== key) {
      throw new FolderMapError('nonce-folder', `That nonce was issued for ${rec.folder}, not ${key}; nothing was changed.`)
    }
    const bound = answerKey(rec.answer)
    if (bound === null || bound !== answerKey(answer)) {
      throw new FolderMapError('nonce-answer',
        `That nonce was issued for ${describeAnswer(rec.answer)}, not ${describeAnswer(answer)}; nothing was changed.`)
    }
    return () => {
      // Re-read: another writer may have changed this session's file since.
      const fresh = readNonceFile(file)
      if (!fresh) return
      if (!fresh.nonces.some(r => r.nonce === nonce)) return
      fresh.nonces = fresh.nonces.filter(r => r.folder !== rec.folder)
      if ('notNow' in answer) fresh.not_now = [...(fresh.not_now ?? []), { nonce, at: now }]
      writeNonceFile(file, fresh)
    }
  }
  throw new FolderMapError('nonce-unknown', 'Unknown or already-used nonce; nothing was changed.')
}
