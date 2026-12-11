import * as fs from 'fs'
import yaml from 'js-yaml'
import * as path from 'path'
import { parseEngramEntry } from '../engrams.js'
import { MAX_PACK_ENTRIES, MAX_PACK_FILE_BYTES } from './download.js'
import { type PrivacyIssue, privacyIssueFor } from './privacy.js'
import { detectPromptInjection, detectSecrets, detectSensitive, MAX_SCAN_BYTES, SCAN_TRUNCATED, scanRecord, truncateToScanLimit } from '../secrets.js'

/**
 * Pack directory walking, symlink refusal, and non-engram file scanning
 * (split from packs.ts).
 */

/**
 * Every entry under a pack directory, without following anything. Uses `lstat` semantics
 * (`isSymbolicLink()`): skipping a link as "not a file" would let `installPack` copy
 * THROUGH it (tar preserves symlinks). Iterative and bounded by entry count, not depth;
 * a pack past the bound is reported, never partially scanned in silence.
 */
export function walkPack(packDir: string): {
  files: string[]
  symlinks: Array<{ path: string; target: string }>
  special: string[]
  truncated: boolean
} {
  const files: string[] = []
  const symlinks: Array<{ path: string; target: string }> = []
  const special: string[] = []
  let seen = 0
  let truncated = false
  const pending = [packDir]
  while (pending.length) {
    const dir = pending.pop()!
    let entries: fs.Dirent[]
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { continue }
    for (const e of entries) {
      if (++seen > MAX_PACK_ENTRIES) { truncated = true; return { files, symlinks, special, truncated } }
      const full = path.join(dir, e.name)
      const rel = path.relative(packDir, full)
      if (e.isSymbolicLink()) {
        let target = '?'
        try { target = fs.readlinkSync(full) } catch { /* reported as unknown */ }
        symlinks.push({ path: rel, target })
        continue
      }
      if (e.isDirectory()) { pending.push(full); continue }
      if (!e.isFile()) { special.push(rel); continue }
      files.push(full)
    }
  }
  return { files, symlinks, special, truncated }
}

/**
 * Refuse a pack that contains a symbolic link, before anything reads it. Every pack
 * reader would follow a link (a manifest could point outside the pack), and no pack
 * legitimately ships one — so this runs first and refuses naming the link.
 */
export function refuseSymlinks(packDir: string, op: string): void {
  const { symlinks } = walkPack(packDir)
  if (!symlinks.length) return
  const listed = symlinks.slice(0, 5).map(l => `  ${l.path} -> ${l.target}`).join('\n')
  const more = symlinks.length > 5 ? `\n  … and ${symlinks.length - 5} more` : ''
  throw new Error(
    `[plur] refusing to ${op} pack ${packDir}: it contains symbolic links, and a pack must ship plain files.\n`
    + `${listed}${more}\n`
    + 'A link would make the scan read one file and the install copy another, and an absolute link '
    + 'reaches outside the pack. Replace each link with the file it points at, then retry.',
  )
}

/**
 * The parts of a pack's engrams.yaml that are not memories: an entry that did
 * not load as one, and any top-level key beside the list. The file is copied
 * into the store whole, so they are read with the same key-and-value walk as
 * a memory (`scanRecord`) and reported against the file.
 *
 * "Did not load" is the loader's own rule (`parseEngramEntry`), applied again
 * here, so this does not depend on what was loaded before it.
 */
export function scanEngramsFileRemainder(text: string): PrivacyIssue[] {
  const issues: PrivacyIssue[] = []
  const report = (record: object, prefix: string): void => {
    for (const finding of scanRecord(record)) {
      const issue = privacyIssueFor('engrams.yaml', { ...finding, path: prefix + finding.path })
      // What the file scan reports for every other file: credentials,
      // sensitive content and instruction-override text. Personal data is the
      // memory scan's business.
      if (!issue || (issue.type !== 'secret' && issue.type !== 'prompt_injection')) continue
      issues.push({ ...issue, detail: `in engrams.yaml — ${issue.detail}` })
    }
  }
  let raw: unknown
  try {
    raw = yaml.load(text)
  } catch (err) {
    // `loadPack` throws on such a file before this runs. Reported all the
    // same, so that this scan on its own does not pass what it could not read.
    return [{ engram_id: 'engrams.yaml', type: 'unscannable', unscannable_reason: 'read_error', detail: `engrams.yaml could not be read: ${(err as Error).message}` }]
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return issues
  const list = (raw as { engrams?: unknown }).engrams
  if (Array.isArray(list)) {
    list.forEach((entry, i) => {
      if (parseEngramEntry(entry) !== null) return
      const record = entry !== null && typeof entry === 'object' ? entry : { value: entry }
      report(record as object, `entry ${i + 1} (did not load as a memory): `)
    })
  }
  const { engrams: _memories, ...beside } = raw as Record<string, unknown>
  if (Object.keys(beside).length > 0) report(beside, '')
  return issues
}

/**
 * Scan every text file the pack ships for secrets and instruction-override text.
 *
 * `SKILL.md` and other files are not inert: they are loaded and covered by the
 * integrity hash, so a recipient reasonably assumes they were checked. Issues
 * are reported against the file rather than an engram, so the message names
 * where to look. The scan input is capped exactly as the engram scan is,
 * because the same catastrophic-backtracking risk applies to a crafted file.
 */
export function scanPackFiles(packDir: string): PrivacyIssue[] {
  const issues: PrivacyIssue[] = []

  // EVERY text file the pack ships, not a chosen few: a README.md holding a
  // credential or instruction-override text would otherwise be copied into the
  // store unread. A pack is an archive from a stranger, and the recipient's
  // assistant may read any of it.
  //
  // The memories in engrams.yaml are read by scanPrivacy, as records. What is
  // left of that file is read here, the same way (`scanEngramsFileRemainder`).
  const walked = walkPack(packDir)
  // Anything the scan could not read is REPORTED, never silently skipped. A
  // skipped file is a place to hide things; a flagged one blocks the install
  // until somebody looks. `refuseSymlinks` normally runs first, so links only
  // reach here when this is called on its own.
  for (const link of walked.symlinks) {
    issues.push({ engram_id: link.path, type: 'unscannable', unscannable_reason: 'symlink', detail: `${link.path} is a symbolic link to ${link.target} — not scanned, not installable` })
  }
  for (const rel of walked.special) {
    issues.push({ engram_id: rel, type: 'unscannable', unscannable_reason: 'special', detail: `${rel} is not a regular file — not scanned, not installable` })
  }
  if (walked.truncated) {
    issues.push({
      engram_id: '(pack)', type: 'unscannable', unscannable_reason: 'entry_limit',
      detail: `the pack has more than ${MAX_PACK_ENTRIES} entries — the scan stopped, so the rest was not checked`,
    })
  }

  for (const file of walked.files.sort()) {
    const label = path.relative(packDir, file)
    let text: string
    try {
      const stat = fs.lstatSync(file)
      if (stat.size > MAX_PACK_FILE_BYTES) {
        issues.push({ engram_id: label, type: 'unscannable', unscannable_reason: 'oversize', detail: `${label} is ${stat.size} bytes, more than the ${MAX_PACK_FILE_BYTES}-byte scan limit — not scanned` })
        continue
      }
      text = fs.readFileSync(file, 'utf8')
    } catch (err) {
      issues.push({ engram_id: label, type: 'unscannable', unscannable_reason: 'read_error', detail: `${label} could not be read: ${(err as Error).message}` })
      continue
    }
    if (label === 'engrams.yaml') {
      issues.push(...scanEngramsFileRemainder(text))
      continue
    }
    // Binary-ish content: the infra heuristics (dotted numbers, host-like
    // runs) produce noise on it, not findings. The credential and the
    // instruction-override detectors are precise enough to run anyway, so a
    // text file with one NUL byte in front of it cannot carry either past
    // the scan into the store. If the NUL-stripped content exceeds MAX_SCAN_BYTES,
    // fail closed with `scan_truncated` just like detectSensitive does.
    if (text.includes('\u0000')) {
      const clean = text.replace(/\u0000/g, '')
      const cleanBytes = Buffer.byteLength(clean, 'utf8')
      const truncated = cleanBytes > MAX_SCAN_BYTES
      const stripped = truncated ? truncateToScanLimit(clean) : clean
      for (const hit of detectSecrets(stripped)) {
        issues.push({ engram_id: label, type: 'secret', detail: `in ${label} — ${hit.pattern}: ${hit.match}` })
      }
      for (const hit of detectPromptInjection(stripped)) {
        issues.push({ engram_id: label, type: 'prompt_injection', detail: `in ${label} — ${hit.pattern}: ${hit.match}` })
      }
      if (truncated) {
        issues.push({
          engram_id: label,
          type: 'secret',
          detail: `in ${label} — ${SCAN_TRUNCATED}: ${cleanBytes} bytes (> ${MAX_SCAN_BYTES}B scan limit)`,
        })
      }
      continue
    }

    // The FULL text goes to detectSensitive: it caps its own regex work and
    // emits the fail-closed `scan_truncated` hit past 1 MiB, so a credential
    // beyond the cap blocks rather than passing unseen. The injection detector
    // has no cap of its own, so it gets the capped copy.
    for (const hit of detectSensitive(text)) {
      issues.push({ engram_id: label, type: 'secret', detail: `in ${label} — ${hit.pattern}: ${hit.match}` })
    }
    for (const hit of detectPromptInjection(truncateToScanLimit(text))) {
      issues.push({ engram_id: label, type: 'prompt_injection', detail: `in ${label} — ${hit.pattern}: ${hit.match}` })
    }
  }
  return issues
}
