/**
 * Session notes and timeline entries (episodes.yaml) say what a person did.
 * They are never sent to a shared repository; a personal one is the user's own
 * and keeps syncing them. Versions before 0.25 sent them. Those stay in the
 * repository until their author takes them out (`plur sync --remove-notes`);
 * then they leave the other members' files too, and the author keeps them.
 */
import { existsSync } from 'fs'
import yaml from 'js-yaml'
import { join } from 'path'
import { atomicWrite } from './atomic-write.js'
import { ENGRAM_ID_TOKEN, renameEngramIdRefs } from './engrams.js'
import { gitSafe } from './sync-git.js'
import { idOf } from './sync-loss.js'
import type { StoreMerge, Versions } from './sync-store.js'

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

/** The notes here and in a shared repository after a sync: nothing is added to either. */
export function mergeNotes(v: Versions, m: StoreMerge, rules: { noteByMe(id: string): boolean | undefined; removeNotes: boolean }): { live: unknown[]; repo: unknown[] } {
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
export function notesNotice(root: string, text: string | undefined): string | undefined {
  const n = (yaml.load(text ?? '[]') as unknown[] | null)?.length ?? 0
  const told = join(root, '.git', 'plur-notes-told')
  if (n === 0 || existsSync(told)) return undefined
  atomicWrite(told, '', { mode: 0o600 })
  return `${n} session note(s) that earlier PLUR versions sent are in the shared repository. PLUR no longer sends them there. `
    + 'To take yours out, run: plur sync --remove-notes (they stay on this machine; earlier commits in the repository keep them).'
}
