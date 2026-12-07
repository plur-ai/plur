/**
 * What a sync of PLUR 0.24 or older left when it was stopped half-way. Those
 * versions let git rewrite the live files: they committed, set the records that
 * never leave this machine aside (`.git/plur-held.json`), and ran a rebase or
 * a merge. This puts the files back as they were before that, where it is
 * certain that nothing was saved to them since; otherwise it names the command.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'fs'
import yaml from 'js-yaml'
import { join } from 'path'
import { atomicWrite } from './atomic-write.js'
import { BACKUP_DIR } from './backup.js'
import { engramStoreEntries, mergeHeldRecords, readHeldMergeRenames, readHeldRecovery, recordIdRenames, renameEngramIdRefs, sameEngramContent, SYNC_HELD_RENAME_REASON, writeHeldRecovery, type HeldFile, type IdRename } from './engrams.js'
import { reattachExtensionSlots } from './extensions/slots.js'
import { git, gitRaw, gitSafe, SIBLING_STRIP_FILES } from './sync.js'

const read = (path: string): string | null => existsSync(path) ? readFileSync(path, 'utf8') : null

export function repairOldSync(root: string): void {
  const dir = join(root, '.git')
  const rebase = ['rebase-merge', 'rebase-apply'].map(d => join(dir, d)).find(existsSync)
  const what = rebase ? 'rebase' : existsSync(join(dir, 'MERGE_HEAD')) ? 'merge' : null
  if (what !== null) undo(root, what, rebase)
  else if (gitSafe(['symbolic-ref', '-q', 'HEAD'], root) === null) {
    throw new Error(`[plur] refusing to sync: the store's repository in ${root} is on no branch. Go back to yours first, for example: git -C ${JSON.stringify(root)} switch -`)
  }
  putHeldBack(root)
}

/** End an unfinished rebase or merge and put the store files back as they were committed before it. */
function undo(root: string, what: 'rebase' | 'merge', state: string | undefined): void {
  const refuse = (): Error => new Error(`[plur] refusing to sync: the store is unmerged: a git ${what} is under way in ${root}, and something may have been saved since it began.\n`
    + `Copy engrams.yaml first, then undo it: git -C ${JSON.stringify(root)} ${what} --abort`)
  const before = state ? read(join(state, 'orig-head'))?.trim() : git(['rev-parse', 'HEAD'], root)
  const branch = state ? read(join(state, 'head-name'))?.trim() : git(['symbolic-ref', 'HEAD'], root)
  if (!before || !branch?.startsWith('refs/heads/') || gitSafe(['log', '-1', '--format=%s', before], root)?.match(/^(plur sync|Initial PLUR)/) == null) throw refuse()
  const files = ['engrams.yaml', ...SIBLING_STRIP_FILES]
  const blob = (rev: string, file: string): string | null => {
    const listed = git(['ls-tree', rev, '--', file], root)
    return listed === '' ? null : gitRaw(['cat-file', 'blob', listed.split(/\s+/)[2]], root)
  }
  const revs = [before, 'HEAD', ...(state ? [read(join(state, 'onto'))?.trim()] : ['MERGE_HEAD'])].filter((r): r is string => !!r)
  // Git's own work: a version of the file, the beginning of one (git was stopped while writing), or one with conflict
  // markers and no line that is in none of the versions.
  for (const file of files) {
    const now = read(join(root, file))
    if (now === null) continue
    const versions = revs.map(rev => blob(rev, file) ?? '')
    if (versions.some(v => v.startsWith(now))) continue
    const lines = new Set(versions.flatMap(v => v.split('\n')))
    if (/^<{7} /m.test(now) && now.split('\n').every(l => lines.has(l) || /^(<{7}|\|{7}|={7}|>{7})( |$)/.test(l))) continue
    throw refuse()
  }
  const kept = join(root, BACKUP_DIR, `interrupted-sync-${new Date().toISOString().replace(/[^0-9]/g, '').slice(0, 17)}`)
  mkdirSync(kept, { recursive: true, mode: 0o700 })
  for (const file of files) if (existsSync(join(root, file))) copyFileSync(join(root, file), join(kept, file))
  for (const file of files) {
    const text = blob(before, file)
    if (text !== null) atomicWrite(join(root, file), text)
  }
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
