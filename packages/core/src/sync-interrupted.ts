/**
 * What a sync of PLUR 0.24 or older left when it was stopped half-way. Those
 * versions let git rewrite the live files: they committed, set the records that
 * never leave this machine aside (`.git/plur-held.json`), and ran a rebase or
 * a merge. This puts the files back as they were before that, with everything
 * saved since; what it cannot tell apart stops the sync, with a copy.
 */
import { createHash } from 'crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'fs'
import yaml from 'js-yaml'
import { join } from 'path'
import { atomicWrite } from './atomic-write.js'
import { BACKUP_DIR } from './backup.js'
import { engramStoreEntries, mergeHeldRecords, readHeldMergeRenames, readHeldRecovery, recordIdRenames, renameEngramIdRefs, sameEngramContent, SYNC_HELD_RENAME_REASON, writeHeldRecovery, type HeldFile, type IdRename } from './engrams.js'
import { reattachExtensionSlots } from './extensions/slots.js'
import { git, gitRaw, gitSafe } from './sync-git.js'
import { idOf, isOther } from './sync-loss.js'
import { mergeValue, same } from './sync-merge.js'
import { SIBLING_STRIP_FILES } from './sync.js'

const read = (path: string): string | null => existsSync(path) ? readFileSync(path, 'utf8') : null

export function repairOldSync(root: string): void {
  const dir = join(root, '.git')
  const rebase = ['rebase-merge', 'rebase-apply'].map(d => join(dir, d)).find(existsSync)
  const what = rebase ? 'rebase' : existsSync(join(dir, 'MERGE_HEAD')) ? 'merge' : null
  if (what !== null) undo(root, what, rebase)
  else if (gitSafe(['symbolic-ref', '-q', 'HEAD'], root) === null) {
    const branches = git(['for-each-ref', '--format=%(refname)', 'refs/heads/'], root).split('\n').filter(b => b !== '' && !b.startsWith('refs/heads/plur-'))
    // Not `git switch`: that replaces the files.
    throw new Error(`[plur] refusing to sync: the store's repository in ${root} is on no branch. Go back to yours; your files stay as they are:\ngit -C ${JSON.stringify(root)} symbolic-ref HEAD ${branches.length === 1 ? branches[0] : 'refs/heads/<your branch>'}`)
  }
  putHeldBack(root)
}

/** The records of a store file, or null for a text that is not one. */
function records(file: string, text: string | null): unknown[] | null {
  try {
    const doc = yaml.load(text ?? '') as unknown
    const rows = file === 'engrams.yaml' ? (doc as { engrams?: unknown } | null)?.engrams : doc
    return Array.isArray(rows) ? rows : null
  } catch { return null }
}

/**
 * End an unfinished rebase or merge. The files become what was committed before
 * it, with everything saved since: a record in the live file that is in none of
 * the versions git was putting together. The sync then merges with the remote.
 */
function undo(root: string, what: 'rebase' | 'merge', state: string | undefined): void {
  const files = ['engrams.yaml', ...SIBLING_STRIP_FILES]
  const copy = (): string => {
    const hash = createHash('sha256')
    for (const file of files) hash.update(`${file} ${read(join(root, file)) ?? ''}\0`)
    const kept = join(root, BACKUP_DIR, `interrupted-sync-${hash.digest('hex').slice(0, 12)}`)
    mkdirSync(kept, { recursive: true, mode: 0o700 })
    for (const file of files) if (existsSync(join(root, file))) copyFileSync(join(root, file), join(kept, file))
    return kept
  }
  const refuse = (): Error => new Error(`[plur] refusing to sync: the store is unmerged: a git ${what} is under way in ${root}, and PLUR cannot tell what was saved since it began.\n`
    + `A copy of the files is in ${copy()}. Undo the ${what}, then add what is missing from the copy: git -C ${JSON.stringify(root)} ${what} --abort`)
  const before = state ? read(join(state, 'orig-head'))?.trim() : git(['rev-parse', 'HEAD'], root)
  const branch = state ? read(join(state, 'head-name'))?.trim() : git(['symbolic-ref', 'HEAD'], root)
  if (!before || !branch?.startsWith('refs/heads/') || gitSafe(['log', '-1', '--format=%s', before], root)?.match(/^(plur sync|Initial PLUR)/) == null) throw refuse()
  const blob = (rev: string, file: string): string | null => {
    const listed = git(['ls-tree', rev, '--', file], root)
    return listed === '' ? null : gitRaw(['cat-file', 'blob', listed.split(/\s+/)[2]], root)
  }
  const onto = state ? read(join(state, 'onto'))?.trim() : git(['rev-parse', 'MERGE_HEAD'], root)
  if (!onto) throw refuse()
  const common = gitSafe(['merge-base', before, onto], root)
  const next = files.map(file => {
    const now = read(join(root, file))
    const old = blob(before, file), theirs = blob(onto, file), first = common ? blob(common, file) : null, head = blob('HEAD', file)
    const texts = [old, theirs, head].map(t => t ?? '')
    const lines = new Set(texts.flatMap(t => t.split('\n')))
    // Git's own work: nothing, the beginning of a version (git was stopped while writing), or a file with conflict markers
    // and no other line that is in none of the versions. Older versions went on committing, so HEAD can hold later saves.
    const gits = now === null || texts.some(t => t !== now && t.startsWith(now))
      || (/^<{7} /m.test(now) && now.split('\n').every(l => lines.has(l) || /^(<{7}|\|{7}|={7}|>{7})( |$)/.test(l)))
    const text = gits ? head : now
    if (text === null) return { file, text: old }
    const saved = records(file, text), versions = [old, theirs, first].map(t => t === null ? [] : records(file, t))
    if (saved === null || !text.endsWith('\n') || versions.includes(null)) throw refuse()
    const [mine, remote, shared] = versions.map(list => new Map(list!.map(r => [idOf(r) ?? JSON.stringify(r), r] as const)))
    const out = new Map(mine), more: unknown[] = []
    for (const r of saved) {
      const id = idOf(r) ?? JSON.stringify(r)
      if (versions.some(list => list!.some(x => idOf(x) === idOf(r) && same(x, r)))) continue
      // Another memory can have got the id meanwhile. Two under one id get one each in the sync.
      if (out.has(id) && isOther(mine.get(id), r)) more.push(r)
      else out.set(id, out.has(id) ? mergeValue(remote.get(id) ?? shared.get(id), r, mine.get(id)) : r)
    }
    const rows = [...out.values(), ...more]
    if (more.length === 0 && out.size === mine.size && [...out].every(([id, r]) => mine.get(id) === r)) return { file, text: old }
    const top = file === 'engrams.yaml' ? yaml.load(text) as object : null
    return { file, text: top ? yaml.dump({ ...top, engrams: rows }, { lineWidth: 120, noRefs: true, quotingType: '"' }) : yaml.dump(rows, { lineWidth: 120, noRefs: true }) }
  })
  copy()
  for (const { file, text } of next) if (text !== null) atomicWrite(join(root, file), text)
  // The fresh ids an unfinished merge gave out go with it.
  const held = readHeldRecovery(root)
  if (held) writeHeldRecovery(root, held, null)
  git([what, '--quit'], root)
  git(['symbolic-ref', 'HEAD', branch], root)
  gitSafe(['reset', '--quiet'], root)
}

/** Put the records an old sync had set aside back into the files. Every PLUR reader sees them meanwhile (engrams.ts). */
function putHeldBack(root: string): void {
  const files = readHeldRecovery(root)
  if (!files) return
  const merged = readHeldMergeRenames(root)
  const renamed = new Map(merged.map(r => [r.from, r.to] as const))
  const renames: IdRename[] = []
  const waiting: HeldFile[] = []
  // engrams.yaml first: its renames apply to the side records.
  for (const f of [...files].sort((a, b) => Number(b.file === 'engrams.yaml') - Number(a.file === 'engrams.yaml'))) {
    const path = join(root, f.file)
    const now = read(path)
    if (now === f.saved) continue
    // Also when git was stopped while writing it: then it is the beginning of that version.
    if (now === null || (renamed.size === 0 && f.staged.startsWith(now.trim()))) { atomicWrite(path, f.saved); continue }
    const held = f.held.map(r => renameEngramIdRefs(r, renamed))
    try {
      if (f.file === 'engrams.yaml') {
        engramStoreEntries(path, now, Buffer.byteLength(now))
        const doc = yaml.load(now) as { engrams: unknown[] }
        const rows = reattachExtensionSlots(doc.engrams, f.slots ?? {}, renamed)
        const back = mergeHeldRecords(rows, held)
        for (const r of back.renames) { renamed.set(r.from, r.to); renames.push(r) }
        atomicWrite(path, yaml.dump({ ...doc, engrams: [...rows, ...back.held] }, { lineWidth: 120, noRefs: true, quotingType: '"' }))
      } else {
        const rows = yaml.load(now)
        if (!Array.isArray(rows)) throw new Error('not a list')
        atomicWrite(path, yaml.dump([...rows, ...held.filter(h => !rows.some(r => sameEngramContent(r, h)))], { lineWidth: 120, noRefs: true }))
      }
    } catch {
      waiting.push(f)
    }
  }
  recordIdRenames(root, [...merged, ...renames], SYNC_HELD_RENAME_REASON, { store: join(root, 'engrams.yaml'), cause: 'sync-recovery' })
  writeHeldRecovery(root, waiting)
}
