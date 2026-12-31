import { accessSync, constants, existsSync, lstatSync, readFileSync, readdirSync, realpathSync, rmSync, rmdirSync, statSync, unlinkSync } from 'fs'
import { homedir } from 'os'
import { dirname, join } from 'path'
import { canonicalize, confirmOwner, isShippedText, loadFolderMap, pruneBackups, removeInstructionSections, writeWithBackup, SHIPPED_CURSOR_RULES, SHIPPED_PLUR_SECTIONS } from '@plur-ai/core'
import type { JSONPath } from 'jsonc-parser'
import type { GlobalFlags } from '../plur.js'
import { exit, outputInfo, outputJson, outputText, shouldOutputJson } from '../output.js'
import { AGY_HOOK_SET_NAME } from '../antigravity-hooks.js'
import { removeCodexEntry } from '../codex-config.js'
import { isPlurHookSpec } from '../lib/hook-command.js'
import { plurRoot } from '../lib/folder-gate.js'
import { initProjectsPath, readInitProjects } from '../lib/init-projects.js'
import { removeJsonValue } from '../lib/json-remove.js'
import { parseJsonc } from '../lib/jsonc.js'
import { unsafeComponentUnder } from '../lib/no-follow-write.js'
import {
  agyHooksConfigPath, agyMcpConfigPath, claudeCodeUserConfigPath, claudeDesktopConfigPath, codexConfigTomlPath, codexHome,
  codexHooksConfigPath, cursorContextRulePath, cursorProjectHooksConfigPath, cursorProjectMcpConfigPath, cursorReminderRulePath, cursorRulesIgnorePath, cursorRulesPath, isPlurLaunch,
} from '../mcp-config.js'
import { isPlurOpencodePluginEntry, opencodeConfigDir, unambiguousJsonc } from '../opencode-config.js'
import { bundledSkillsDir, CURSOR_GITIGNORE_LINES } from './init.js'
import { CURSOR_RULES_IGNORE } from '../lib/cursor-hook-io.js'
import { copilotHooksPath, copilotInstructionsPath, copilotMcpPath } from '../copilot-config.js'
import { removeFromVibe } from '../vibe-config.js'
import { vibeConfigPath, vibeHome, vibeHooksPath } from '../lib/vibe-paths.js'
import { deriveFlags, parseFlags, type FlagSpec } from '../lib/parse-flags.js'

/**
 * plur uninstall — take back what `plur init` wrote in every client it sets
 * up, and nothing else. The plan is built by reading only; then each file is
 * edited in place (other bytes stay, the previous version is kept beside it).
 * What the user changed inside something PLUR wrote is reported, not deleted.
 * Memories stay unless the owner confirms `--purge-data`.
 */
export const FLAG_SPEC = {
  dryRun: { flag: '--dry-run', kind: 'boolean' },
  purgeData: { flag: '--purge-data', kind: 'boolean' },
} as const satisfies FlagSpec

export const { FLAGS, FLAGS_WITH_VALUES } = deriveFlags(FLAG_SPEC)

/** One file or folder to change. `next` is its new text; null deletes it. */
interface Step { path: string; what: string[]; next: string | null; before?: string; confineTo?: string }
interface Note { path: string; what: string }
interface Plan { steps: Step[]; kept: Note[]; failed: Note[] }
type Obj = Record<string, unknown>

const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v)
const message = (err: unknown) => (err as Error)?.message ?? String(err)

/** The fields of a hook PLUR writes, in any client and any version. */
const HOOK_KEYS = new Set(['type', 'command', 'args', 'timeout', 'async', 'statusMessage', 'failClosed'])

function isOwnServer(entry: unknown, ownEnv: Obj = {}): boolean {
  if (!isObj(entry) || !isPlurLaunch(entry)) return false
  const { command: _c, args: _a, type, env, tools, ...rest } = entry
  return Object.keys(rest).length === 0 && (type === undefined || type === 'stdio') &&
    (tools === undefined || JSON.stringify(tools) === '["*"]') &&
    (env === undefined || (isObj(env) && Object.entries(env).every(([k, v]) => ownEnv[k] === v)))
}

class Planner implements Plan {
  steps: Step[] = []
  kept: Note[] = []
  failed: Note[] = []
  private seen = new Set<string>()

  /** Read `path` for editing, once per real file; null when there is nothing to do with it. `project`: the repository it belongs to. */
  private read(path: string, project?: string): string | null {
    if (!existsSync(path) || this.seen.has(canonicalize(path))) return null
    this.seen.add(canonicalize(path))
    try {
      const text = readFileSync(path, 'utf8')
      if (!/plur/i.test(text)) return null
      if (project && unsafeComponentUnder(project, path)) {
        this.kept.push({ path, what: 'it is reached through a symlink, and PLUR does not write through links a project ships' })
        return null
      }
      return text
    } catch (err) {
      this.failed.push({ path, what: `cannot be read (${message(err)})` })
      return null
    }
  }

  private edit(path: string, before: string, next: string | null, what: string[], project?: string): void {
    if (what.length > 0) this.steps.push({ path, what, next, before, ...(project ? { confineTo: project } : {}) })
  }

  /**
   * A JSON or JSONC file. `find` returns the values to remove and reports what
   * it keeps. A file left with nothing but `version` is one PLUR created, so it
   * is deleted, except where `keepEmpty`.
   */
  json(path: string, find: (data: Obj, keep: (what: string) => void) => Array<{ at: JSONPath; what: string }>, opts: { project?: string; keepEmpty?: boolean } = {}): void {
    const text = this.read(path, opts.project)
    if (text === null) return
    const bom = text.startsWith('﻿') ? '﻿' : ''
    let body = text.slice(bom.length)
    let data: unknown
    try { data = unambiguousJsonc(body) ? parseJsonc(body) : null } catch { data = null }
    if (!isObj(data)) {
      this.failed.push({ path, what: 'is not a valid JSON object, so it was left alone; remove the PLUR entries by hand, or fix it and run this again' })
      return
    }
    const hits = find(data, what => this.kept.push({ path, what }))
    // Later array elements first, so the earlier indexes stay right.
    for (const { at } of [...hits].reverse()) body = removeJsonValue(body, at)
    const left = hits.length > 0 ? parseJsonc(body) as Obj : data
    const empty = !opts.keepEmpty && Object.keys(left).every(k => k === 'version') && !/\/[/*]/.test(body)
    this.edit(path, text, empty ? null : bom + body, [...new Set(hits.map(h => h.what))], opts.project)
  }

  text(path: string, project?: string): void {
    const text = this.read(path, project)
    if (text === null) return
    const r = removeInstructionSections(text, { heading: '## PLUR Memory', shipped: SHIPPED_PLUR_SECTIONS, titles: ['# CLAUDE.md', '# AGENTS.md'] })
    if (r.keptSections > 0) this.kept.push({ path, what: 'the "## PLUR Memory" section has text PLUR did not write' })
    this.edit(path, text, r.content, r.removed > 0 ? ['instruction section'] : [], project)
  }

  cursorFiles(project: string): void {
    const rule = this.read(cursorRulesPath(project), project)
    if (rule !== null) {
      if (isShippedText(rule, SHIPPED_CURSOR_RULES)) this.edit(cursorRulesPath(project), rule, null, ['rule'], project)
      else this.kept.push({ path: cursorRulesPath(project), what: 'the rule has text PLUR did not write' })
    }
    for (const path of [cursorContextRulePath(project), cursorReminderRulePath(project)]) {
      if (existsSync(path) && !unsafeComponentUnder(project, path)) this.steps.push({ path, what: ['generated rule'], next: null })
    }
    const own = this.read(cursorRulesIgnorePath(project), project)
    if (own === CURSOR_RULES_IGNORE) this.edit(cursorRulesIgnorePath(project), own, null, ['ignore file'], project)
    const ignore = join(project, '.gitignore')
    const text = this.read(ignore, project)
    if (text === null) return
    const next = text.split('\n').filter(l => !CURSOR_GITIGNORE_LINES.includes(l.replace(/\r$/, ''))).join('\n')
    this.edit(ignore, text, next.trim() === '' ? null : next, next === text ? [] : ['ignore lines'], project)
  }

  codexToml(path: string): void {
    const text = this.read(path)
    if (text === null) return
    try {
      const r = removeCodexEntry(text)
      if (r === 'custom') this.kept.push({ path, what: 'the [mcp_servers.plur] table has settings PLUR did not write' })
      else if (r) this.edit(path, text, r.text, ['MCP server'])
    } catch (err) {
      this.failed.push({ path, what: message(err) })
    }
  }

  vibeToml(path: string, key: 'hooks' | 'mcp_servers'): void {
    const text = this.read(path)
    if (text === null) return
    try {
      const r = removeFromVibe(text, key)
      for (const what of r.kept) this.kept.push({ path, what })
      this.edit(path, text, r.text.trim() === '' ? null : r.text, r.removed > 0 ? [key === 'hooks' ? 'hooks' : 'MCP server'] : [])
    } catch (err) {
      this.failed.push({ path, what: `${message(err)}, so it was left alone; remove the PLUR entries by hand, or fix it and run this again` })
    }
  }

  skills(dir: string, project?: string): void {
    const bundled = bundledSkillsDir()
    if (!bundled || !existsSync(dir) || (project && unsafeComponentUnder(project, join(dir, 'x')))) return
    for (const name of readdirSync(bundled)) {
      const path = join(dir, name)
      if (!existsSync(join(bundled, name, 'SKILL.md')) || !existsSync(join(path, 'SKILL.md')) || this.seen.has(canonicalize(path))) continue
      this.seen.add(canonicalize(path))
      if (!lstatSync(path).isSymbolicLink() && sameTree(join(bundled, name), path)) this.steps.push({ path, what: ['skill'], next: null })
      else this.kept.push({ path: join(path, 'SKILL.md'), what: 'the skill differs from the one this version installs' })
    }
  }
}

function sameTree(a: string, b: string): boolean {
  const names = readdirSync(a).sort()
  return JSON.stringify(names) === JSON.stringify(readdirSync(b).sort()) && names.every(n => {
    const [x, y] = [join(a, n), join(b, n)]
    if (statSync(x).isDirectory() !== statSync(y).isDirectory()) return false
    return statSync(x).isDirectory() ? sameTree(x, y) : readFileSync(x).equals(readFileSync(y))
  })
}

type Find = Parameters<Planner['json']>[1]

/** PLUR's `plur` entry in an `mcpServers` map. */
const server = (ownEnv?: Obj): Find => (data, keep) => {
  const servers = data.mcpServers
  if (!isObj(servers) || servers.plur === undefined) return []
  if (isOwnServer(servers.plur, ownEnv)) return [{ at: ['mcpServers', 'plur'], what: 'MCP server' }]
  keep('the "plur" MCP server has settings PLUR did not write')
  return []
}

/** PLUR's hooks in a hooks map: nested (`event → entries → hooks`) and Cursor's and Antigravity's flat lists. */
function hooksUnder(map: unknown, base: JSONPath, keep: (what: string) => void): Array<{ at: JSONPath; what: string }> {
  const out: Array<{ at: JSONPath; what: string }> = []
  const own = (spec: unknown): boolean => {
    if (!isObj(spec) || typeof spec.command !== 'string') return false
    const line = [spec.command, ...(Array.isArray(spec.args) ? spec.args : [])].join(' ')
    if (isPlurHookSpec(spec) && Object.keys(spec).every(k => HOOK_KEYS.has(k))) return true
    if (/plur-hook\b|@plur-ai\/(?:cli|plur)\b/i.test(line)) keep(`a hook you wrote or changed runs PLUR: ${line}`)
    return false
  }
  for (const [event, entries] of Object.entries(isObj(map) ? map : {})) {
    if (!Array.isArray(entries)) continue
    entries.forEach((entry, i) => {
      if (!isObj(entry) || !Array.isArray(entry.hooks)) {
        if (own(entry)) out.push({ at: [...base, event, i], what: 'hooks' })
        return
      }
      const mine = entry.hooks.map(own)
      if (mine.length > 0 && mine.every(Boolean)) out.push({ at: [...base, event, i], what: 'hooks' })
      else mine.forEach((m, j) => { if (m) out.push({ at: [...base, event, i, 'hooks', j], what: 'hooks' }) })
    })
  }
  return out
}

const hooks: Find = (data, keep) => hooksUnder(data.hooks, ['hooks'], keep)

const codexHooks: Find = (data, keep) => {
  const hits = hooks(data, keep)
  const own = typeof data.description === 'string' && data.description.includes('managed by `plur init --codex`')
  return own ? [{ at: ['description'], what: 'hooks' }, ...hits] : hits
}

const agyHooks: Find = (data, keep) => {
  const set = data[AGY_HOOK_SET_NAME]
  if (!isObj(set)) return []
  const { enabled: _e, ...events } = set
  const hits = hooksUnder(events, [AGY_HOOK_SET_NAME], keep)
  const all = Object.values(events).reduce<number>((n, list) => n + (Array.isArray(list) ? list.length : 1), 0)
  return hits.length === all && hits.every(h => h.at.length === 3) ? [{ at: [AGY_HOOK_SET_NAME], what: 'hooks' }] : hits
}

const opencode: Find = (data, keep) => {
  const hits: Array<{ at: JSONPath; what: string }> = []
  for (const key of ['plugin', 'plugins']) {
    (Array.isArray(data[key]) ? data[key] as unknown[] : []).forEach((entry, i) => {
      if (!isPlurOpencodePluginEntry(entry)) return
      if (typeof entry === 'string') hits.push({ at: [key, i], what: 'plugin' })
      else keep('the @plur-ai/opencode plugin entry has options you set')
    })
  }
  const mcp = isObj(data.mcp) ? data.mcp : {}
  for (const [map, base] of [[mcp, ['mcp']], [isObj(mcp.servers) ? mcp.servers : {}, ['mcp', 'servers']]] as Array<[Obj, string[]]>) {
    if (map.plur == null) continue
    const { type, command, enabled: _e, disabled: _d, ...rest } = isObj(map.plur) ? map.plur : { x: 1 } as Obj
    const [bin, ...args] = Array.isArray(command) ? command : []
    if (type === 'local' && Object.keys(rest).length === 0 && isPlurLaunch({ command: bin, args })) hits.push({ at: [...base, 'plur'], what: 'MCP server' })
    else keep('the "plur" MCP server has settings PLUR did not write')
  }
  return hits
}

/** Folders that may hold project files: this one, those init recorded, and the folder map's. */
function projects(root: string): string[] {
  let mapped: string[] = []
  try { mapped = loadFolderMap(root).folders.map(e => e.path) } catch { /* a broken map: the other two */ }
  return [...new Set([process.cwd(), ...readInitProjects(), ...mapped.filter(p => !/[*?[]/.test(p))])]
    .filter(p => { try { return statSync(p).isDirectory() } catch { return false } })
}

function buildPlan(root: string): Planner {
  const plan = new Planner()
  const home = homedir()
  const claude = join(home, '.claude')
  const both: Find = (data, keep) => [...server()(data, keep), ...hooks(data, keep)]
  plan.json(join(claude, 'settings.json'), both, { keepEmpty: true })
  plan.json(claudeCodeUserConfigPath(), server(), { keepEmpty: true })
  plan.json(join(claude, 'mcp.json'), server())
  plan.text(join(claude, 'CLAUDE.md'))
  plan.text(join(home, 'CLAUDE.md'))
  plan.skills(join(claude, 'skills'))
  plan.json(claudeDesktopConfigPath(), server())
  plan.json(codexHooksConfigPath(), codexHooks)
  plan.codexToml(codexConfigTomlPath())
  plan.text(join(codexHome(), 'AGENTS.md'))
  plan.json(agyHooksConfigPath(), agyHooks)
  plan.json(agyMcpConfigPath(), server())
  plan.vibeToml(vibeHooksPath(), 'hooks')
  plan.vibeToml(vibeConfigPath(), 'mcp_servers')
  plan.text(join(vibeHome(), 'AGENTS.md'))
  plan.json(copilotHooksPath(), hooks)
  plan.json(copilotMcpPath(), server())
  plan.text(copilotInstructionsPath())
  for (const name of ['opencode.json', 'opencode.jsonc']) plan.json(join(opencodeConfigDir(), name), opencode)
  for (const project of projects(root)) {
    plan.json(join(project, '.claude', 'settings.json'), both, { project })
    plan.skills(join(project, '.claude', 'skills'), project)
    plan.json(cursorProjectMcpConfigPath(project), server({ PLUR_TOOL_PROFILE: 'cursor' }), { project })
    plan.json(cursorProjectHooksConfigPath(project), hooks, { project })
    plan.cursorFiles(project)
    plan.text(join(project, 'CLAUDE.md'), project)
    plan.text(join(project, 'AGENTS.md'), project)
  }
  return plan
}

/** PLUR's own programs and install records, removed last: hooks that could not be removed still need them. */
function ownFiles(root: string): string[] {
  const bin = join(homedir(), '.plur', 'bin')
  return [
    ...['plur-hook', 'plur-hook.cmd', 'plur-hook.meta.json', 'plur-mcp', 'plur-mcp.cmd', 'plur-mcp.meta.json'].map(n => join(bin, n)),
    initProjectsPath(), join(homedir(), '.plur', 'embedder'), join(root, 'hook-installs.json'), join(root, 'hook-runs.json'),
  ].filter(p => existsSync(p))
}

function apply(step: Step): void {
  if (step.next !== null) {
    writeWithBackup(step.path, step.next, step.before, step.confineTo ? { confineTo: step.confineTo } : undefined)
    pruneBackups(realpathSync(step.path), 3)
    return
  }
  if (step.before !== undefined) {
    accessSync(step.path, constants.W_OK)
    if (readFileSync(step.path, 'utf8') !== step.before) throw new Error('it changed meanwhile; run this again')
  }
  rmSync(step.path, { recursive: true })
  // Folders init created and this emptied; a folder with anything in it stays.
  for (let dir = dirname(step.path); /^(?:skills|rules|\.cursor)$/.test(dir.split(/[\\/]/).pop()!); dir = dirname(dir)) {
    try { rmdirSync(dir) } catch { return }
  }
}

// ── --purge-data ────────────────────────────────────────────────────────────

/** Names PLUR gives the files of a store. In a folder other than ~/.plur, only these are deleted. */
const STORE_NAMES = new RegExp('^(?:' + [
  '(?:engrams|episodes|candidates|tensions|config|folders|trust|outbox|secrets|keys|extensions-approved)\\.yaml(?:\\..*)?',
  '(?:hook-runs|hook-installs|telemetry|telemetry-counters|profile_cache|agent-keystore|config)\\.json(?:\\..*)?',
  'engrams\\.db.*', '\\.embeddings-cache.*', '.*\\.lockdb.*', '.*\\.superseded-.*', '\\.tensions-purged', 'install-id', 'telemetry-pending',
  'store\\.pglite.*', 'exchange', 'packs', 'backups', 'history', 'cache', 'logs', 'sessions', 'folder-nonces', 'extensions',
  'observations', 'embeddings', 'receipts', 'keys', 'embedder',
].join('|') + ')$')

interface Purge { root: string; whole: boolean; remove: string[]; stay: string[]; memories: number | null }

function planPurge(root: string): Purge | null {
  if (!existsSync(root)) return null
  const real = realpathSync(root)
  const whole = canonicalize(root) === canonicalize(join(homedir(), '.plur'))
  const names = readdirSync(real).sort()
  let memories: number | null = null
  try { memories = (readFileSync(join(real, 'engrams.yaml'), 'utf8').match(/^\s*(?:- )?id: ['"]?(?:ENG|ABS|META)-/gm) ?? []).length } catch { /* none, or not a YAML store */ }
  return { root: real, whole, memories, remove: whole ? names : names.filter(n => STORE_NAMES.test(n)), stay: whole ? [] : names.filter(n => !STORE_NAMES.test(n)) }
}

function purgeLines(p: Purge): string[] {
  const count = p.memories === null ? '' : ` (${p.memories} ${p.memories === 1 ? 'memory' : 'memories'})`
  return [
    `Delete the data in ${p.root}${count}:`,
    ...p.remove.map(n => `  ${n}`),
    ...(p.stay.length > 0 ? ['Not PLUR\'s, left there:', ...p.stay.map(n => `  ${n}`)] : []),
    'Not touched: memories on a team server, other stores you registered, and a git remote you sync to.',
  ]
}

function purge(p: Purge, root: string): void {
  for (const name of p.remove) rmSync(join(p.root, name), { recursive: true, force: true })
  if (p.stay.length > 0) return
  rmdirSync(p.root)
  if (lstatSync(root, { throwIfNoEntry: false })?.isSymbolicLink()) unlinkSync(root)
}

export async function run(args: string[], flags: GlobalFlags): Promise<void> {
  const parsed = parseFlags(args, FLAG_SPEC)
  const dryRun = parsed.values.dryRun
  const json = shouldOutputJson(flags) && flags.json === true
  const root = plurRoot(flags)
  const plan = buildPlan(root)
  const data = parsed.values.purgeData ? planPurge(root) : null
  const say = (line: string) => { if (!json) outputText(line) }

  if (data) {
    purgeLines(data).forEach(say)
    if (!dryRun) {
      // Before anything is changed, so a refusal leaves everything as it was.
      const answer = await confirmOwner({ what: 'plur uninstall --purge-data', question: `Delete this data for good? There is no undo. Type yes to continue: ` })
      if (!answer.confirmed) return exit(1, answer.reason === 'refused' ? answer.refusal.message : 'Not confirmed; nothing was changed.')
    }
  }

  const removed: Note[] = []
  for (const step of plan.steps) {
    try {
      if (!dryRun) apply(step)
      removed.push({ path: step.path, what: step.what.join(', ') })
    } catch (err) {
      plan.failed.push({ path: step.path, what: message(err) })
    }
  }
  const own = ownFiles(root)
  if (plan.failed.length === 0) {
    for (const path of own) {
      try {
        if (!dryRun) rmSync(path, { recursive: true })
        removed.push({ path, what: path.endsWith('embedder') ? 'embedding library and model' : 'PLUR program file or install record' })
      } catch (err) {
        plan.failed.push({ path, what: message(err) })
      }
    }
    if (!dryRun) try { rmdirSync(join(homedir(), '.plur', 'bin')) } catch { /* not there, or something else is in it */ }
  }
  if (data && !dryRun) {
    try { purge(data, root) } catch (err) { plan.failed.push({ path: data.root, what: message(err) }) }
  }
  if (plan.failed.length > 0) process.exitCode = 1

  if (json) {
    outputJson({ dry_run: dryRun, removed, kept: plan.kept, failed: plan.failed, ...(data ? { purge: { path: data.root, memories: data.memories, deleted: data.remove, left: data.stay } } : {}) })
    return
  }
  if (removed.length === 0 && plan.kept.length === 0 && plan.failed.length === 0) say('Nothing to remove: no client on this machine is set up for PLUR.')
  if (removed.length > 0) say(dryRun ? 'Dry run, nothing was changed. Would remove:' : 'Removed:')
  for (const r of removed) say(`  ${r.path}: ${r.what}`)
  if (plan.kept.length > 0) {
    say('Kept, because you changed it or PLUR did not write it (remove by hand if you want it gone; it no longer starts PLUR):')
    for (const k of plan.kept) say(`  ${k.path}: ${k.what}`)
  }
  for (const f of plan.failed) say(`FAILED ${f.path}: ${f.what}`)
  if (plan.failed.length > 0 && own.length > 0) say('PLUR\'s program files were kept, because what failed may still use them. Fix it and run `plur uninstall` again.')
  if (!data) outputInfo(`Your memories are kept in ${root}.`, flags)
  if (removed.length > 0 && !dryRun) {
    outputInfo('Restart your editors. A project where an older version set up Cursor may need `plur uninstall` run in it once.', flags)
    outputInfo('To remove the program too: npm uninstall -g @plur-ai/plur @plur-ai/cli @plur-ai/mcp', flags)
  }
}
