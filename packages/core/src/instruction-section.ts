import {
  accessSync, chmodSync, chownSync, closeSync, constants, copyFileSync, existsSync, fsyncSync, lstatSync,
  openSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, statSync, unlinkSync,
  writeFileSync,
} from 'fs'
import { createHash, randomBytes } from 'crypto'
import { credentialFileMode } from './credential-mode.js'
import { basename, dirname, isAbsolute, join, relative, sep } from 'path'
import { PlurError } from './errors.js'

/**
 * Put PLUR's instruction section into a user-edited file (CLAUDE.md, AGENTS.md,
 * Claw's SYSTEM.md), upgrading an older one.
 * - Text PLUR did not write is never removed: an unmarked pre-v4 section is PLUR's
 *   only if it exactly matches a `shipped` text (scripts/extract-plur-section-history.mjs,
 *   trailing whitespace/EOL aside). Others are kept and listed in `keptSections`.
 * - Headings or markers inside fenced code or HTML comments are not structure;
 *   blocks open at EOF are closed first. BOM and CRLF are kept; every section is handled.
 */

/** A shipped instruction section: either its full text or a compact `{ lines, sha256 }` digest of its comparable lines. */
export type ShippedDigest = { readonly lines: number; readonly sha256: string } | string

export interface InstructionSectionOptions {
  /** The section to install: starts with the heading line, ends with the marker line. */
  section: string
  /** The heading line that opens a PLUR section, e.g. `## PLUR Memory`. Matched as a whole line. */
  heading: string
  /** The current version marker, e.g. `<!-- plur-instructions-v4 -->`. */
  marker: string
  /** Section texts or digests PLUR has shipped before. Only these are ever replaced. */
  shipped: readonly ShippedDigest[]
  /** First line of a newly created file (e.g. `# CLAUDE.md`). Omitted: the file is just the section. */
  title?: string
}

export interface InstructionSectionResult {
  content: string
  /**
   * created: there was no file. added: the section was appended.
   * upgraded: a shipped section was replaced (and any other shipped copies
   * removed). already: a current section is present and nothing else changed.
   */
  status: 'created' | 'added' | 'upgraded' | 'already' | 'skipped'
  /** Sections under the PLUR heading that PLUR did not write, left untouched. */
  keptSections: number
  /** The file ended inside a code fence or HTML comment, which was closed before the section was appended. */
  closedOpenBlock?: 'fence' | 'comment'
  /** With status `skipped`: why nothing was written. */
  skipReason?: string
}

const BOM = '﻿'

/** The text a line holds, without a trailing CR. */
const bare = (line: string) => line.endsWith('\r') ? line.slice(0, -1) : line

/**
 * What a file still has open at its end, if anything. `unsure`: a code block
 * may or may not still be open, depending on Markdown structure PLUR cannot
 * see, so nothing is appended.
 */
type OpenBlock =
  | { kind: 'fence'; close: string }
  | { kind: 'comment'; close: string }
  | { kind: 'unsure' }
  | null

const indentOf = (line: string) => /^ */.exec(line)![0].length
const LIST_MARKER = /^( *)([-*+]|\d{1,9}[.)])( {1,4})\S/
/** A fence opened on a list item's marker line: `- ```lang`. */
const MARKER_FENCE = /^( *)([-*+]|\d{1,9}[.)])( {1,4})(`{3,}|~{3,})(.*)$/
/** CommonMark HTML block type 1: raw text up to the matching end tag. */
const RAW_HTML_START = /^ {0,3}<(pre|script|style|textarea)(?:\s|>|$)/i
const RAW_HTML_END = /<\/(?:pre|script|style|textarea)>/i
/** CommonMark HTML blocks 6/7 (approximately): a line starting with a tag, up to a blank line. */
const HTML_TAG_START = /^ {0,3}<\/?[A-Za-z][\w-]*(?:\s|\/?>|$)/

/**
 * The list item a block at `indent` (line `at`) sits in: its content column
 * and its marker line's indentation, or null when it is not inside one. Walks
 * back over the item's earlier lines (blank, or indented at least as far as
 * the block) to its marker line; the block belongs to that item when it
 * starts within the item's content (column c to c+3).
 */
function listContainer(lines: string[], hidden: boolean[], at: number, indent: number): { content: number; markerIndent: number } | null {
  for (let j = at - 1; j >= 0; j--) {
    const line = bare(lines[j])
    if (line.trim() === '') continue
    if (hidden[j]) return null
    const m = LIST_MARKER.exec(line)
    if (m) {
      const c = m[1].length + m[2].length + m[3].length
      if (indent >= c && indent <= c + 3) return { content: c, markerIndent: m[1].length }
      if (indentOf(line) < indent) return null
      continue
    }
    if (indentOf(line) < indent) return null
  }
  return null
}

/** A marker line indented 4+ is a list item only inside another list item; otherwise it is indented code. */
function markerIsReal(lines: string[], hidden: boolean[], at: number, markerIndent: number): boolean {
  if (markerIndent <= 3) return true
  for (let j = at - 1; j >= 0; j--) {
    const line = bare(lines[j])
    if (line.trim() === '') continue
    if (hidden[j]) return false
    const m = LIST_MARKER.exec(line)
    if (m && m[1].length < markerIndent) {
      const c = m[1].length + m[2].length + m[3].length
      return markerIndent >= c && markerIndent <= c + 3 && markerIsReal(lines, hidden, j, m[1].length)
    }
    if (indentOf(line) < markerIndent) return false
  }
  return false
}

/** The line index of the marker line for the container found by listContainer. */
function markerLine(lines: string[], at: number, content: number): number {
  for (let j = at - 1; j >= 0; j--) {
    const m = LIST_MARKER.exec(bare(lines[j]))
    if (m && m[1].length + m[2].length + m[3].length === content) return j
  }
  return -1
}

/**
 * Lines that are not markdown structure (never a heading or marker): fenced
 * code, HTML comments, raw HTML blocks up to their end tag, and other HTML
 * blocks up to a blank line; also reports a block open at EOF.
 * A fence or comment inside a list item ends with the item, per CommonMark.
 * `unsure` (nothing appended) when an EOF-open block cannot be placed for
 * certain: tab-indented fences, fences in indented code, unclosed raw HTML, or
 * an indented fence outside any list item followed by a less-indented line.
 */
function hiddenLines(lines: string[]): { hidden: boolean[]; openAtEnd: OpenBlock } {
  type Block =
    | { kind: 'fence'; char: string; len: number; indent: number; container: number | null; doubtful: boolean }
    | { kind: 'comment'; indent: number; container: number | null }
    | { kind: 'raw-html' }
    | { kind: 'html' }
  const hidden: boolean[] = new Array(lines.length).fill(false)
  let open: Block | null = null
  const containerAt = (at: number, indent: number) => {
    const c = listContainer(lines, hidden, at, indent)
    if (!c) return { container: null, real: true }
    const mline = markerLine(lines, at, c.content)
    return { container: c.content, real: markerIsReal(lines, hidden, mline, c.markerIndent) }
  }

  for (let i = 0; i < lines.length; i++) {
    const line = bare(lines[i])
    const blank = line.trim() === ''

    if (open) {
      const ended =
        (open.kind === 'fence' || open.kind === 'comment') && open.container !== null && !blank && indentOf(line) < open.container
      if (ended) {
        open = null // the list item ended, and its block with it
      } else {
        hidden[i] = true
        if (open.kind === 'fence') {
          const base = open.container ?? 0
          const close = open.doubtful
            ? /^[ \t]*(`{3,}|~{3,})[ \t]*$/.exec(line)
            : /^( *)(`{3,}|~{3,})[ \t]*$/.exec(line)
          const closeIndent = open.doubtful ? 0 : (close?.[1]?.length ?? 0)
          const chars = open.doubtful ? close?.[1] : close?.[2]
          if (close && chars && chars[0] === open.char && chars.length >= open.len && closeIndent - base >= 0 && closeIndent - base <= 3) {
            open = null
          } else if (open.container === null && open.indent > 0 && !blank && indentOf(line) < open.indent) {
            open.doubtful = true
          }
        } else if (open.kind === 'comment') {
          if (line.includes('-->')) open = null
        } else if (open.kind === 'raw-html') {
          if (RAW_HTML_END.test(line)) open = null
        } else if (blank) {
          open = null
        }
        continue
      }
    }
    if (blank) continue

    // A fence indented with tabs: columns cannot be placed for certain.
    const tabbed = /^([ \t]*\t[ \t]*)(`{3,}|~{3,})(.*)$/.exec(line)
    if (tabbed && !(tabbed[2][0] === '`' && tabbed[3].includes('`'))) {
      hidden[i] = true
      open = { kind: 'fence', char: tabbed[2][0], len: tabbed[2].length, indent: 0, container: null, doubtful: true }
      continue
    }
    const onMarker = MARKER_FENCE.exec(line)
    if (onMarker && !(onMarker[4][0] === '`' && onMarker[5].includes('`'))) {
      const c = onMarker[1].length + onMarker[2].length + onMarker[3].length
      hidden[i] = true
      open = {
        kind: 'fence', char: onMarker[4][0], len: onMarker[4].length, indent: c, container: c,
        doubtful: !markerIsReal(lines, hidden, i, onMarker[1].length),
      }
      continue
    }
    const fence = /^( *)(`{3,}|~{3,})(.*)$/.exec(line)
    if (fence && !(fence[2][0] === '`' && fence[3].includes('`'))) {
      const indent = fence[1].length
      const { container, real } = containerAt(i, indent)
      if (indent <= 3 || container !== null) {
        hidden[i] = true
        open = { kind: 'fence', char: fence[2][0], len: fence[2].length, indent, container, doubtful: !real }
        continue
      }
    }
    const comment = /^( *)<!--/.exec(line)
    if (comment) {
      const indent = comment[1].length
      const { container, real } = containerAt(i, indent)
      if ((indent <= 3 || container !== null) && real) {
        if (!line.slice(comment[0].length).includes('-->')) {
          hidden[i] = true
          open = { kind: 'comment', indent, container }
        }
        continue
      }
    }
    if (RAW_HTML_START.test(line)) {
      hidden[i] = true
      if (!RAW_HTML_END.test(line)) open = { kind: 'raw-html' }
      continue
    }
    const prevBlank = i === 0 || bare(lines[i - 1]).trim() === ''
    if (prevBlank && HTML_TAG_START.test(line)) {
      hidden[i] = true
      open = { kind: 'html' }
    }
  }

  let openAtEnd: OpenBlock = null
  if (open?.kind === 'fence') {
    // The close carries the opening fence's indentation, so a fence in a list
    // item is closed inside that item.
    openAtEnd = open.doubtful
      ? { kind: 'unsure' }
      : { kind: 'fence', close: ' '.repeat(open.indent) + open.char.repeat(open.len) }
  } else if (open?.kind === 'comment') {
    openAtEnd = { kind: 'comment', close: ' '.repeat(open.container ?? 0) + '-->' }
  } else if (open?.kind === 'raw-html') {
    openAtEnd = { kind: 'unsure' }
  }
  return { hidden, openAtEnd }
}

/** A line as compared: trailing whitespace and CR are not an edit; anything else is. */
const cmp = (line: string) => bare(line).replace(/[ \t]+$/, '')
/** A line's content with surrounding whitespace removed, used only to spot headings, markers and blank lines. */
const norm = (line: string) => bare(line).trim()

/**
 * The lines of a text as compared: BOM dropped, leading and trailing blank
 * lines dropped, trailing whitespace dropped. Leading indentation and blank
 * lines inside are kept, so changing them is an edit.
 */
function comparable(text: string): string[] {
  const lines = text.replace(/^\uFEFF/, '').split('\n').map(cmp)
  while (lines.length && lines[0] === '') lines.shift()
  while (lines.length && lines[lines.length - 1] === '') lines.pop()
  return lines
}

function sha256Lines(lines: readonly string[]): string {
  return createHash('sha256').update(lines.join('\n')).digest('hex')
}

function compileShipped(shipped: readonly ShippedDigest[]): Array<{ lines: number; sha256: string }> {
  const out: Array<{ lines: number; sha256: string }> = []
  for (const s of shipped) {
    if (typeof s === 'string') {
      const c = comparable(s)
      if (c.length > 0) out.push({ lines: c.length, sha256: sha256Lines(c) })
    } else if (s.lines > 0) {
      out.push({ lines: s.lines, sha256: s.sha256 })
    }
  }
  return out
}

/**
 * If the lines starting at `start` are exactly the lines of one of the
 * shipped texts (trailing whitespace and line endings aside), return the
 * index of the last line of that match. The longest match wins.
 */
function matchShipped(lines: string[], start: number, shipped: ReadonlyArray<{ lines: number; sha256: string }>): number {
  let best = -1
  const hashes = new Map<number, string>()
  for (const want of shipped) {
    if (start + want.lines > lines.length) continue
    if (start + want.lines - 1 <= best) continue
    let hash = hashes.get(want.lines)
    if (hash === undefined) {
      const slice = new Array<string>(want.lines)
      for (let k = 0; k < want.lines; k++) slice[k] = cmp(lines[start + k])
      hash = sha256Lines(slice)
      hashes.set(want.lines, hash)
    }
    if (hash === want.sha256) best = start + want.lines - 1
  }
  return best
}

const isBoundary = (line: string) => /^ {0,3}#{1,2}(?:[ \t]|$)/.test(bare(line))

export function upsertInstructionSection(
  content: string | null,
  opts: InstructionSectionOptions,
): InstructionSectionResult {
  const fresh = opts.section.replace(/^\s+/, '')
  if (content === null) {
    return { content: opts.title ? `${opts.title}\n\n${fresh}` : fresh, status: 'created', keptSections: 0 }
  }

  const bom = content.startsWith(BOM)
  const body = bom ? content.slice(1) : content
  const crlf = body.includes('\r\n')
  const eol = crlf ? '\r\n' : '\n'
  const sectionLines = fresh.replace(/\n$/, '').split('\n').map(l => crlf ? l + '\r' : l)

  const lines = body.split('\n')
  const { hidden, openAtEnd } = hiddenLines(lines)
  const heading = opts.heading.trim()
  const shipped = compileShipped(opts.shipped)

  type Found = { start: number; end: number; kind: 'current' | 'shipped' | 'user' }
  const found: Found[] = []
  for (let i = 0; i < lines.length; i++) {
    if (hidden[i] || norm(lines[i]) !== heading || !/^ {0,3}#/.test(lines[i])) continue
    // A current section: its marker on a line of its own, outside any fence
    // or comment block, before the next level-1/2 heading.
    let current = false
    for (let j = i + 1; j < lines.length; j++) {
      if (hidden[j]) continue
      if (isBoundary(lines[j])) break
      if (norm(lines[j]) === opts.marker.trim()) { current = true; break }
    }
    if (current) { found.push({ start: i, end: i, kind: 'current' }); continue }
    const end = matchShipped(lines, i, shipped)
    found.push(end >= 0 ? { start: i, end, kind: 'shipped' } : { start: i, end: i, kind: 'user' })
  }

  const keptSections = found.filter(f => f.kind === 'user').length
  const shippedFound = found.filter(f => f.kind === 'shipped')
  const hasCurrent = found.some(f => f.kind === 'current')

  if (shippedFound.length === 0) {
    if (hasCurrent) return { content, status: 'already', keptSections }
    // Appending keeps the file's own trailing whitespace. A file that ends
    // inside an open code fence or HTML comment gets that block closed first,
    // or the new section would be hidden in it and every later run would
    // append another. Closing a block at the end of the file does not change
    // how anything before it renders: an unclosed block already runs to the
    // end of the document.
    if (openAtEnd?.kind === 'unsure') {
      return {
        content, status: 'skipped', keptSections,
        skipReason: 'the file ends inside a code block or HTML block that PLUR cannot tell is closed — close it and run again',
      }
    }
    let out = body
    if (out !== '' && !out.endsWith('\n')) out += eol
    if (openAtEnd) out += openAtEnd.close + eol
    if (out !== '' && !/\n[ \t]*\r?\n$/.test(out)) out += eol
    // Section lines already carry their CR in a CRLF file, so they join with '\n'.
    out += sectionLines.join('\n') + '\n'
    return {
      content: (bom ? BOM : '') + out, status: 'added', keptSections,
      ...(openAtEnd ? { closedOpenBlock: openAtEnd.kind } : {}),
    }
  }

  // Rebuild: the first shipped section becomes the new one (unless a current
  // section is already present); further shipped copies are removed. The lines
  // between them are copied unchanged.
  const out: string[] = []
  let pos = 0
  let placed = hasCurrent
  const isBlank = (l: string) => norm(l) === ''
  for (const f of shippedFound) {
    const before = lines.slice(pos, f.start)
    let after = f.end + 1
    while (after < lines.length && isBlank(lines[after]) && !(after === lines.length - 1 && lines[after] === '')) after++
    const restEmpty = after >= lines.length || (after === lines.length - 1 && lines[after] === '')
    if (!placed) {
      out.push(...before, ...sectionLines)
      placed = true
      if (!restEmpty) out.push(crlf ? '\r' : '')
    } else {
      // Removing a stale copy: keep one blank line between what came before and what follows.
      while (before.length && isBlank(before[before.length - 1])) before.pop()
      out.push(...before)
      if (!restEmpty && before.length) out.push(crlf ? '\r' : '')
    }
    pos = after
  }
  out.push(...lines.slice(pos))
  let text = out.join('\n')
  if (!text.endsWith('\n')) text += text.endsWith('\r') ? '\n' : eol
  return { content: (bom ? BOM : '') + text, status: 'upgraded', keptSections }
}

/**
 * Take PLUR's sections out of a file, for `plur uninstall`. Only a section
 * that is, line for line, a text PLUR shipped is removed; one the user wrote
 * or edited stays and is counted. Every other line keeps its bytes. `content`
 * is null when nothing but the title PLUR gives a new file is left.
 */
export function removeInstructionSections(
  content: string,
  opts: { heading: string; shipped: readonly ShippedDigest[]; titles?: readonly string[] },
): { content: string | null; removed: number; keptSections: number } {
  const bom = content.startsWith(BOM) ? BOM : ''
  const lines = content.slice(bom.length).split('\n')
  const { hidden } = hiddenLines(lines)
  const shipped = compileShipped(opts.shipped)
  const isBlank = (i: number) => norm(lines[i]) === ''
  const found: Array<[start: number, end: number]> = []
  let keptSections = 0
  for (let i = 0; i < lines.length; i++) {
    if (hidden[i] || norm(lines[i]) !== opts.heading.trim() || !/^ {0,3}#/.test(lines[i])) continue
    const end = matchShipped(lines, i, shipped)
    if (end >= 0) found.push([i, end])
    else keptSections++
  }
  for (const [start, end] of found.reverse()) {
    let after = end + 1
    while (after < lines.length && isBlank(after)) after++
    if (after < lines.length) { lines.splice(start, after - start); continue }
    // The last thing in the file: the blank line before it came with it.
    lines.splice(start, lines.length - start, '')
    if (start > 1 && isBlank(start - 1)) lines.splice(start - 1, 1)
  }
  const text = lines.join('\n')
  const empty = found.length > 0 && ['', ...(opts.titles ?? [])].includes(text.trim())
  return { content: empty ? null : bom + text, removed: found.length, keptSections }
}

/** True when `content` is exactly one of the shipped texts or digests, trailing whitespace and line endings aside. */
export function isShippedText(content: string, shipped: readonly ShippedDigest[]): boolean {
  const gotLines = comparable(content)
  const gotLen = gotLines.length
  const gotHash = sha256Lines(gotLines)
  return shipped.some(s => {
    if (typeof s === 'string') {
      const c = comparable(s)
      return c.length === gotLen && sha256Lines(c) === gotHash
    }
    return s.lines === gotLen && s.sha256 === gotHash
  })
}

/** True when `marker` stands on a line of its own outside any fence or comment block. */
export function hasStandaloneMarker(content: string, marker: string): boolean {
  const lines = content.replace(/^\uFEFF/, '').split('\n')
  const { hidden } = hiddenLines(lines)
  return lines.some((l, i) => !hidden[i] && norm(l) === marker.trim())
}

/** `name.plur-backup-YYYYMMDDTHHMMSSZ` next to the file. */
export function backupPath(path: string, now: Date = new Date()): string {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
  let candidate = `${path}.plur-backup-${stamp}`
  for (let n = 2; existsSync(candidate); n++) candidate = `${path}.plur-backup-${stamp}-${n}`
  return candidate
}

/** Best-effort fsync of a file or directory; some platforms cannot fsync a directory. */
function syncPath(path: string, flags: string): void {
  let fd: number | undefined
  try {
    fd = openSync(path, flags)
    fsyncSync(fd)
  } catch { /* not supported here (e.g. a directory on Windows) */ } finally {
    if (fd !== undefined) try { closeSync(fd) } catch { /* ignore */ }
  }
}

/**
 * Copy an existing file to a timestamped backup beside it; returns the backup
 * path. With `once`, an existing backup holding the same content is reused,
 * so re-running on an unchanged file does not pile up copies.
 * The copy is created exclusively (COPYFILE_EXCL, retrying with a new name),
 * so two writers can never share or overwrite one backup,
 * and it is flushed to disk.
 */
export function backupFile(path: string, opts: { once?: boolean } = {}): string | null {
  if (!existsSync(path)) return null
  if (opts.once) {
    const current = readFileSync(path)
    const dir = dirname(path)
    const prefix = `${basename(path)}.plur-backup-`
    for (const f of readdirSync(dir).filter(n => n.startsWith(prefix)).sort()) {
      try { if (readFileSync(join(dir, f)).equals(current)) return join(dir, f) } catch { /* unreadable: ignore */ }
    }
  }
  for (let attempt = 0; ; attempt++) {
    const dest = backupPath(path)
    try {
      copyFileSync(path, dest, constants.COPYFILE_EXCL)
      syncPath(dest, 'r')
      return dest
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST' || attempt >= 20) throw err
    }
  }
}

/** A write PLUR declined to make; the message says why. Callers report it and carry on. */
export class InstructionWriteRefused extends PlurError {
  override readonly code = 'PLUR_REFUSED' as const
  constructor(message: string) {
    super('PLUR_REFUSED', message)
    this.name = 'InstructionWriteRefused'
  }
}

/** A tool's settings, which can hold a key; instruction files are text meant to be shared. */
const isToolConfig = (path: string): boolean => /\.(json|jsonc|toml)$/i.test(path)

/**
 * Write `content` to `path`, backing up any existing file beside it first.
 * Returns the backup path, or null when the file is new.
 * - `expected` is what the caller read (null: no file; undefined: skip). If the
 *   file changed, throws InstructionWriteRefused (checked again before the swap).
 * - Atomic temp-file rename; failures remove temp and untouched-target backup.
 *   Mode, owner and group kept. Symlinks written through; refused: dangling
 *   symlinks, hard links, invalid UTF-8, unexpected or unwritable files.
 */
export function writeWithBackup(
  path: string,
  content: string,
  expected?: string | Buffer | null,
  opts?: { confineTo?: string },
): string | null {
  const asBuffer = (v: string | Buffer) => (typeof v === 'string' ? Buffer.from(v) : v)
  let link: ReturnType<typeof lstatSync> | null = null
  try { link = lstatSync(path) } catch { link = null }
  const exists = existsSync(path)

  if (link?.isSymbolicLink() && !exists) {
    throw new InstructionWriteRefused(`it is a symlink to ${readlinkSync(path)}, which is missing — PLUR will not replace the link`)
  }
  if (!exists) {
    if (expected != null) throw new InstructionWriteRefused('it was removed while PLUR was updating it — run again')
    try {
      writeFileSync(path, content, { flag: 'wx', ...(isToolConfig(path) ? { mode: credentialFileMode(path, content) } : {}) })
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new InstructionWriteRefused('it was created while PLUR was updating it — run again')
      }
      throw err
    }
    return null
  }

  const target = realpathSync(path)
  // security audit 2026-11-06: a project instruction file may not write through a symlink out of the project.
  if (opts?.confineTo) {
    const root = realpathSync(opts.confineTo)
    const rel = relative(root, target)
    if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw new InstructionWriteRefused(`it is a symlink to ${target}, outside ${root} — PLUR will not write through it`)
    }
  }
  accessSync(target, constants.W_OK)
  const original = readFileSync(target)
  // Ahead of the stat whose mode the new file and the backup take.
  if (isToolConfig(target)) credentialFileMode(target, `${original}\n${content}`)
  const st = statSync(target)
  if (!Buffer.from(original.toString('utf8'), 'utf8').equals(original)) {
    // The caller worked on a decoded copy; writing it back would replace the
    // bytes that are not UTF-8.
    throw new InstructionWriteRefused('PLUR cannot read it as UTF-8 text, so nothing was changed — add the section by hand or save the file as UTF-8')
  }
  if (expected === null) {
    // The caller saw no file and built a whole new one.
    throw new InstructionWriteRefused('it was created while PLUR was updating it — run again')
  }
  if (expected !== undefined && !original.equals(asBuffer(expected))) {
    throw new InstructionWriteRefused('it changed after PLUR read it — run again')
  }
  if (st.nlink > 1) {
    // Another name shares this file. Writing it in place truncates it first,
    // so a full disk would empty every name; renaming would split the names
    // apart. PLUR leaves it to the user.
    throw new InstructionWriteRefused(
      `it shares its contents with ${st.nlink - 1} other name${st.nlink === 2 ? '' : 's'} (a hard link), ` +
      'and PLUR does not rewrite shared files — break the link (copy the file and replace it with the copy) ' +
      'and run again, or add the section by hand',
    )
  }
  const backup = backupFile(target)
  const dropBackupIfUnchanged = () => {
    if (!backup) return
    let unchanged = false
    try { unchanged = readFileSync(target).equals(original) } catch { /* unreadable: keep the backup */ }
    if (unchanged) { try { unlinkSync(backup) } catch { /* report the original error, not this */ } }
  }

  const tmp = join(dirname(target), `.${basename(target)}.plur-tmp-${process.pid}-${randomBytes(4).toString('hex')}`)
  try {
    writeFileSync(tmp, content, { flag: 'wx', mode: st.mode & 0o7777 })
    chmodSync(tmp, st.mode & 0o7777)
    try { chownSync(tmp, st.uid, st.gid) } catch { /* not permitted for this process: keep ours */ }
    syncPath(tmp, 'r+')
    if (!readFileSync(target).equals(original)) {
      throw new InstructionWriteRefused('it changed while PLUR was updating it — run again')
    }
    renameSync(tmp, target)
  } catch (err) {
    try { unlinkSync(tmp) } catch { /* never created, or already gone */ }
    dropBackupIfUnchanged()
    if (err instanceof InstructionWriteRefused && backup) { try { unlinkSync(backup) } catch { /* ignore */ } }
    throw err
  }
  syncPath(dirname(target), 'r')
  return backup
}
