/**
 * Session files: what one hook process leaves for the next.
 *
 * **A session** is one conversation in one editor, named by the id the editor
 * puts in the hook payload: `session_id` (Claude Code, Codex),
 * `conversation_id` or `session_id` (Cursor), `conversationId` (Antigravity).
 * PLUR's own session id, printed by the first injection and returned by
 * plur_session_start, is another name for it; a link file maps that name to
 * the editor's.
 *
 * **Creates and reads:** any hook of the session, as `<key>.<kind>` in a
 * private temp folder. The payload's id alone decides the key. Only a Claude
 * Code payload without one falls back to CLAUDE_SESSION_ID, then to the parent
 * process; the other editors' hooks do nothing without an id.
 *
 * **Ends:** the editor's SessionEnd (Claude Code, Codex) removes every file of
 * the session ({@link endSession}). plur_session_end only closes the crash
 * checkpoint, because the conversation may go on. Cursor and Antigravity
 * report no end: files untouched for seven days are swept.
 *
 * **Resume** keeps the id and finds no files, so it starts like a new session:
 * memories, pins and an open folder question come again. After a crash, where
 * no end was reported, the files are still there and the session carries on.
 *
 * **Upgrade:** 0.24 hooks use the same names and may run beside these. They
 * write no link, so their checkpoint waits for SessionEnd as before.
 *
 * A lost or unusable file costs one repeated injection, question or nudge. It
 * does not stop a hook.
 */
import { createHash } from 'crypto'
import { existsSync, lstatSync, readdirSync, unlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { plurRoot } from './plur-home.js'
import { ensurePrivateDir, folderCodeDir, isOwnDir } from './private-dir.js'

/** How long a file of a session that reported no end is kept. */
export const SESSION_FILE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

/**
 * The names the hooks give their files: `<key>[.<hash>].<kind>`, and that
 * with more behind it or a dot in front (a lock, its database, a temp file).
 * A file with another name is never deleted. A new kind is added here.
 */
const SESSION_FILE = new RegExp('^\\.?[\\w-]+(\\.[0-9a-f]{16,20})?\\.(' + [
  'marker', 'task', 'reminded', 'attempts', 'injecting', 'event-hybrid', 'pins', 'folder-asked', 'skipped-store-hint', 'memory-off', 'link',
  'guard-count', 'stop-count', 'stopcount', 'tool-count', 'turncount', 'turncache', 'learn-[0-9a-f]+\\.nudged',
  'injected', 'rated', 'tries', 'queue', 'queue-ws', 'worker',
].join('|') + ')(\\..*)?$')

/**
 * A session id as a file name: characters outside `[A-Za-z0-9_-]` become `_`
 * (an id never leads out of the folder), and a name over 64 characters ends in a hash of the id.
 */
export function safeSessionKey(id: string): string {
  const safe = id.replace(/[^A-Za-z0-9_-]/g, '_') || 'unknown'
  return safe.length <= 64 ? safe : `${safe.slice(0, 43)}-${createHash('sha256').update(id).digest('hex').slice(0, 20)}`
}

/** The key a Claude Code hook writes under. */
export function hookSessionKey(payloadId?: unknown): string {
  return hookSessionKeys(payloadId)[0]
}

/**
 * The keys to look under: the one written, then the names releases before
 * 0.24 gave the same session (`sid-` in front; unsafe characters dropped).
 * With an id in the payload the environment and the parent process never count:
 * theirs may be another session's.
 */
export function hookSessionKeys(payloadId?: unknown): string[] {
  const payload = typeof payloadId === 'string' ? payloadId : ''
  const id = payload || process.env.CLAUDE_SESSION_ID || String(process.ppid || 'unknown')
  const dropped = id.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64) || (payload ? '' : 'default')
  return [...new Set([safeSessionKey(id), payload && `sid-${safeSessionKey(id)}`, dropped])].filter(Boolean)
}

/** Where Claude Code's hooks and every editor's folder question keep their files. */
export function sharedSessionDir(): string {
  return join(tmpdir(), 'plur-sessions')
}

/**
 * The folder for Claude Code's hook files: the shared one, or one under the
 * PLUR root when another user could have made it. Null when neither can be
 * trusted; then nothing is kept.
 */
export function hookSessionDir(): string | null {
  return [sharedSessionDir(), join(plurRoot(), 'hook-sessions')].find(d => ensurePrivateDir(d, { tightenWritable: true })) ?? null
}

/** Delete the files of `dir` that match: never through a symlink or in another user's folder. Does not throw. */
function removeFiles(dir: string, match: (name: string, path: string) => boolean): void {
  if (!isOwnDir(dir)) return
  let names: string[] = []
  try { names = readdirSync(dir) } catch { /* unreadable: nothing to remove */ }
  for (const name of names) {
    const path = join(dir, name)
    try { if (match(name, path)) unlinkSync(path) } catch { /* gone, or not a file */ }
  }
}

/** Remove files nothing has written for seven days: sessions whose end was not reported. */
export function sweepSessionFiles(dir: string, now: number = Date.now(), suffix = ''): void {
  removeFiles(dir, (name, path) => name.endsWith(suffix) && SESSION_FILE.test(name) && now - lstatSync(path).mtimeMs > SESSION_FILE_MAX_AGE_MS)
}

/** The editor's session is over: remove its files, question codes and links. `dirs`: the editor's own folders. */
export function endSession(root: string, payloadId: unknown, dirs: string[] = []): void {
  const keys = hookSessionKeys(payloadId)
  for (const dir of [sharedSessionDir(), join(plurRoot(), 'hook-sessions'), ...dirs]) {
    removeFiles(dir, name => SESSION_FILE.test(name) && keys.some(k => name.startsWith(`${k}.`) || name.startsWith(`.${k}.`)))
  }
  removeFiles(folderCodeDir(root), name => keys.some(k => name === `${k}.yaml`))
  removeFiles(join(root, 'sessions'), name => keys.some(k => name.endsWith(`.${k}.link`)))
}

/** Record that PLUR's session `plurId` is the editor's session `payloadId`. */
export function linkSession(root: string, plurId: unknown, payloadId: unknown): void {
  if (typeof plurId !== 'string' || !plurId || typeof payloadId !== 'string' || !payloadId) return
  const dir = join(root, 'sessions')
  if (!ensurePrivateDir(dir, { tightenWritable: true })) return
  sweepSessionFiles(dir, Date.now(), '.link')
  try { writeFileSync(join(dir, `${safeSessionKey(plurId)}.${safeSessionKey(payloadId)}.link`), '', { mode: 0o600 }) } catch { /* the checkpoint then waits for SessionEnd */ }
}

/**
 * The editor session that PLUR's session `plurId` belongs to, as keys. Without
 * a link: the id itself, in case the caller passed the editor's, and the
 * editor's id from the environment.
 */
export function linkedSessionKeys(root: string, plurId?: string): string[] {
  if (!plurId) return hookSessionKeys()
  const dir = join(root, 'sessions')
  const link = isOwnDir(dir) && readdirSync(dir).find(n => n.startsWith(`${safeSessionKey(plurId)}.`) && n.endsWith('.link'))
  if (link) return [link.split('.')[1]]
  return [...hookSessionKeys(plurId), ...(process.env.CLAUDE_SESSION_ID ? hookSessionKeys() : [])]
}

/** The crash checkpoint the Stop hook left for one of `keys`, or null. */
export function findCheckpoint(root: string, keys: string[]): string | null {
  return keys.map(k => join(root, 'sessions', `${k}.checkpoint.json`)).find(p => existsSync(p)) ?? null
}
