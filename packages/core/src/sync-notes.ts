/**
 * Session notes and timeline entries (episodes.yaml) say what a person did. A
 * shared repository never receives one, except a note about memories it has
 * ({@link aboutShared}); a personal repository is the user's own and keeps
 * syncing them all. Versions before 0.25 sent more. Those stay in the
 * repository until their author takes them out (`plur sync --remove-notes`);
 * then they leave the other members' files too, and the author keeps them.
 */
import { existsSync } from 'fs'
import { join } from 'path'
import { atomicWrite } from './atomic-write.js'
import { ENGRAM_ID_TOKEN, renameEngramIdRefs } from './engrams.js'
import { gitSafe } from './sync-git.js'
import { idOf } from './sync-loss.js'
import { mergeSide, type StoreMerge, type Versions } from './sync-store.js'

export const NOTES_FILE = 'episodes.yaml'

/** Did this user write the note with this id? The one who first committed it did. Undefined when git does not know. */
export function noteAuthor(root: string, revs: ReadonlyArray<string | null>): (id: string) => boolean | undefined {
  let by: Map<string, string> | undefined
  const me = (): string | undefined => /<(.*)>/.exec(gitSafe(['var', 'GIT_AUTHOR_IDENT'], root) ?? '')?.[1]
  const load = (): Map<string, string> => {
    const out = new Map<string, string>()
    let author = ''
    const log = gitSafe(['-c', 'log.showRoot=true', 'log', '--reverse', '--format=%x00%ae', '-p', '-U0', '--no-color', '--no-ext-diff', '--no-textconv', ...revs.filter((r): r is string => r !== null), '--', NOTES_FILE], root) ?? ''
    for (const line of log.split('\n')) {
      if (line.startsWith('\0')) author = line.slice(1)
      const id = /^\+- id: ['"]?(.+?)['"]?$/.exec(line)?.[1]
      if (id !== undefined && !out.has(id)) out.set(id, author)
    }
    return out
  }
  let mine: string | undefined
  return id => {
    if (by === undefined) { by = load(); mine = me() }
    const author = by.get(id)
    return author === undefined || mine === undefined ? undefined : author === mine
  }
}

/**
 * Is this note about memories the repository receives (`pushed`), and about no
 * other? What is written for a session or a turn is about the person, also when
 * it lists ids: agents end their replies with the memories they used.
 */
function aboutShared(note: unknown, pushed: ReadonlySet<string>): boolean {
  const n = note as { session_id?: unknown; channel?: unknown; agent?: unknown } | null
  if (n?.session_id || n?.channel || n?.agent === 'openclaw') return false
  const ids = (JSON.stringify(note) ?? '').match(ENGRAM_ID_TOKEN) ?? []
  return ids.length > 0 && ids.every(id => pushed.has(id))
}

/** The notes here and in a shared repository after a sync. `others`: how many in the repository are not about its memories; none is added to them. */
export function mergeNotes(all: Versions, m: StoreMerge, pushed: ReadonlySet<string>, rules: { noteByMe(id: string): boolean | undefined; removeNotes: boolean }): { live: unknown[]; repo: unknown[]; others: number } {
  const part = (about: boolean): Versions => {
    const of = (rows: unknown[]) => rows.filter(r => aboutShared(r, pushed) === about)
    return { base: of(all.base), live: of(all.live), theirs: of(all.theirs) }
  }
  const about = mergeSide(NOTES_FILE, part(true), m, pushed, true), rest = mergeRest(part(false), m, rules)
  return { live: [...about.live, ...rest.live], repo: [...about.repo, ...rest.repo], others: rest.repo.length }
}

function mergeRest(v: Versions, m: StoreMerge, rules: { noteByMe(id: string): boolean | undefined; removeNotes: boolean }): { live: unknown[]; repo: unknown[] } {
  const key = (r: unknown) => idOf(r) ?? JSON.stringify(r)
  const was = new Set(v.base.map(key)), is = new Set(v.theirs.map(key))
  const map = new Map(m.renames.map(r => [r.from, r.to] as const))
  const known = new Set(map.size > 0 ? [...v.theirs, ...v.base].map(r => JSON.stringify(r)) : [])
  const gone = (r: unknown) => ((JSON.stringify(r) ?? '').match(ENGRAM_ID_TOKEN) ?? []).some(id => m.removed.has(id))
  return {
    live: v.live.filter(r => !was.has(key(r)) || is.has(key(r)) || rules.noteByMe(key(r)) !== false).map(r => map.size === 0 || known.has(JSON.stringify(r)) ? r : renameEngramIdRefs(r, map)),
    repo: v.theirs.filter(r => !gone(r) && !(rules.removeNotes && rules.noteByMe(key(r)) === true)),
  }
}

/** Said once per store: there are notes in the shared repository, and how to take them out. */
export function notesNotice(root: string, n: number): string | undefined {
  const told = join(root, '.git', 'plur-notes-told')
  if (n === 0 || existsSync(told)) return undefined
  atomicWrite(told, '', { mode: 0o600 })
  return `${n} other session note(s) that earlier PLUR versions sent are in the shared repository. PLUR now sends only notes about memories in it. `
    + 'To take yours out, run: plur sync --remove-notes (they stay on this machine; earlier commits in the repository keep them).'
}
