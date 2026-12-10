#!/usr/bin/env node
/**
 * Regenerate the lists of instruction section digests PLUR has shipped, from git history.
 *
 *   node scripts/extract-plur-section-history.mjs [ref]     (default ref: HEAD)
 *
 * An installer may only replace an old PLUR section in a user's file when that
 * section is, line for line (trailing whitespace aside), a text PLUR wrote.
 * Before v4 the sections carried no version marker, so text match is the only
 * proof of ownership. This walks every commit on `ref` that touched a file
 * defining one of the instruction constants, plus the files as they are in the
 * working tree, renders each constant as the code renders it (see
 * render-instruction-const.mjs for what it can render), and writes the distinct
 * `{ lines, sha256 }` digests (computed over comparable lines joined by `\n`)
 * to packages/core/src/instruction-history.ts, which the cli, mcp and claw
 * installers all read.
 *
 * Every commit is included, not only release commits: a text that lived
 * between two releases was still written by PLUR, and recognising it as
 * PLUR's can only replace PLUR's own words. A constant that cannot be
 * rendered statically is reported and the script exits 1, so the list is
 * never silently missing a text.
 *
 * Changing the instructions PLUR installs:
 *   1. edit the section text (cli commands/init/templates.ts / claw system-prompt.ts)
 *   2. bump the marker (`plur-instructions-vN`) in all of them together
 *   3. run this script and commit instruction-history.ts with the change
 * The cli, mcp and claw tests fail while the section they install is not in
 * the list, so step 3 cannot be forgotten: the current text must be listed,
 * or the next bump would treat every unedited install as user text.
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { evaluateConst } from './render-instruction-const.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const ref = process.argv[2] ?? 'HEAD'
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })

/** Mirrors `comparable()` in packages/core/src/instruction-section.ts. */
const cmp = (line) => (line.endsWith('\r') ? line.slice(0, -1) : line).replace(/[ \t]+$/, '')
function comparable(text) {
  const lines = text.replace(/^\uFEFF/, '').split('\n').map(cmp)
  while (lines.length && lines[0] === '') lines.shift()
  while (lines.length && lines[lines.length - 1] === '') lines.pop()
  return lines
}
function digestOf(text) {
  const c = comparable(text)
  return { lines: c.length, sha256: createHash('sha256').update(c.join('\n')).digest('hex') }
}

const SOURCES = [
  { path: 'packages/cli/src/commands/init/templates.ts', consts: { CLAUDE_MD_SECTION: 'section', AGENTS_MD_SECTION: 'section', CURSOR_RULE_CONTENT: 'cursor' } },
  { path: 'packages/cli/src/commands/init.ts', consts: { CLAUDE_MD_SECTION: 'section', AGENTS_MD_SECTION: 'section', CURSOR_RULE_CONTENT: 'cursor' } }, // until 0.25.0
  { path: 'packages/mcp/src/index.ts', consts: { CLAUDE_MD_SECTION: 'section' } }, // until 0.24
  { path: 'packages/claw/src/system-prompt.ts', consts: { PLUR_SYSTEM_SECTION: 'claw' } },
  { path: 'packages/claw/src/index.ts', consts: { PLUR_SYSTEM_SECTION: 'claw' } },
]

const found = { section: new Map(), cursor: new Map(), claw: new Map() }
const record = (kind, lines, sha256, from) => {
  const key = `${lines}:${sha256}`
  if (!found[kind].has(key)) found[kind].set(key, { lines, sha256, from })
}
const errors = []
// A digest once recorded is never forgotten: history rewritten by a squash merge
// (or read from a shallow clone) must not drop a text PLUR may have installed.
const HISTORY_FILE = join(root, 'packages/core/src/instruction-history.ts')
const EXPORT_KIND = { SHIPPED_PLUR_SECTIONS: 'section', SHIPPED_CURSOR_RULES: 'cursor', SHIPPED_CLAW_SECTIONS: 'claw' }
if (existsSync(HISTORY_FILE)) {
  let kind = null
  let label = null
  for (const line of readFileSync(HISTORY_FILE, 'utf8').split('\n')) {
    const head = /^export const (\w+): readonly (?:string|ShippedDigest)\[\] = \[$/.exec(line)
    if (head) { kind = EXPORT_KIND[head[1]] ?? null; continue }
    if (line === ']') { kind = null; continue }
    if (!kind) continue
    const comment = /^ {2}\/\/ (.*)$/.exec(line)
    if (comment) { label = comment[1]; continue }
    const digestMatch = /^ {2}\{ lines: (\d+), sha256: '([0-9a-f]{64})' \},$/.exec(line)
    if (digestMatch) {
      record(kind, Number(digestMatch[1]), digestMatch[2], label ?? 'earlier list')
      label = null
      continue
    }
    if (/^ {2}".*",$/.test(line)) {
      const d = digestOf(JSON.parse(line.trim().slice(0, -1)))
      record(kind, d.lines, d.sha256, label ?? 'earlier list')
      label = null
    }
  }
}
function collect(src, label, consts) {
  for (const [name, kind] of Object.entries(consts)) {
    const r = evaluateConst(src, name)
    if (r.missing) continue
    if (r.error) { errors.push(`${label} ${name}: ${r.error}`); continue }
    const d = digestOf(r.text)
    record(kind, d.lines, d.sha256, `${label} ${name}`)
  }
}
for (const { path, consts } of SOURCES) {
  const commits = git('log', '--format=%h', ref, '--', path).split('\n').filter(Boolean)
  for (const commit of commits.reverse()) {
    let src
    // A commit that touched the file but cannot be read is an error, not a gap:
    // a missing text would make the next upgrade treat installs as user text.
    try { src = git('show', `${commit}:${path}`) } catch (err) {
      const deleted = !git('ls-tree', '--name-only', commit, '--', path).trim()
      if (deleted) continue
      errors.push(`${commit} ${path}: cannot read (${String(err.message ?? err).split('\n')[0]})`)
      continue
    }
    collect(src, `${commit} ${path}`, consts)
  }
  if (existsSync(join(root, path))) collect(readFileSync(join(root, path), 'utf8'), `worktree ${path}`, consts)
}
if (errors.length) {
  console.error('Could not render every instruction text:\n  ' + errors.join('\n  '))
  process.exit(1)
}

const render = (header, lists) => `${header}
// GENERATED by scripts/extract-plur-section-history.mjs from ${ref}. Add entries only by running it.
// Digests are never dropped by the script; to remove one recorded by mistake, delete it here by hand
// in a commit of its own that says why (an entry lets installers replace a section with exactly that text).
import type { ShippedDigest } from './instruction-section.js'
${lists.map(([exportName, kind, doc]) => `
/** ${doc} */
export const ${exportName}: readonly ShippedDigest[] = [
${[...found[kind].values()].map(({ lines, sha256, from }) => `  // ${from}\n  { lines: ${lines}, sha256: '${sha256}' },`).join('\n')}
]
`).join('')}`

const header = `/**
 * SHA-256 digests of instruction texts PLUR has shipped, so an installer can
 * tell its own old section (safe to replace) from text a user wrote (never touched).
 */`
writeFileSync(join(root, 'packages/core/src/instruction-history.ts'), render(header, [
  ['SHIPPED_PLUR_SECTIONS', 'section', 'Every `## PLUR Memory` section `plur init` / `plur-mcp init` has written into CLAUDE.md or AGENTS.md.'],
  ['SHIPPED_CURSOR_RULES', 'cursor', 'Every `.cursor/rules/plur-memory.mdc` text `plur init --cursor` has written.'],
  ['SHIPPED_CLAW_SECTIONS', 'claw', 'Every `## PLUR Memory System` section the Claw plugin has written into SYSTEM.md.'],
]))
console.log(`sections: ${found.section.size}, cursor rules: ${found.cursor.size}, claw sections: ${found.claw.size}`)
