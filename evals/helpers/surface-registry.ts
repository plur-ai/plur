// Every path, enumerated from the code.
//
// A promise that says "never", "every" or "whichever way" was proven over one
// or two paths, because nobody had the list of paths. This file builds the
// list from the real packages at test time, so it cannot go stale:
//
//   plur.<method>   every public method and getter of the `Plur` class
//                   (introspection of the prototype, packages/core/src);
//   mcp.<tool>      every MCP tool, over every tool profile
//                   (getToolDefinitions, packages/mcp/src/tools.ts);
//   cli.<command>   every CLI command (the COMMANDS registry in
//                   packages/cli/src/index.ts, read from its source text,
//                   because that module runs the CLI when imported);
//   egress.<site>   every place in package source where a network or process
//                   primitive is used: `fetch`, the node network modules, a
//                   listening socket, a child process (git, npm, a browser),
//                   and the libraries that download on their own. One item
//                   per (file, enclosing function, primitive).
//
// What each item IS (write, read, egress, other) and which promises cover it
// is hand-maintained in evals/surfaces/registry.yaml.
// evals/surfaces/surfaces.unit.test.ts fails, naming the item, when the code
// has one the registry does not, or the registry names one the code lost.
//
// The loops future evals use (`forEachWritePath`, `forEachReadPath`) and the
// per-path adapters live in ./surface-paths.ts and are re-exported here.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import ts from 'typescript'
import yaml from 'js-yaml'
import { Plur } from '../../packages/core/src/index.js'
import { getToolDefinitions } from '../../packages/mcp/src/tools.js'

export {
  forEachReadPath, forEachWritePath, pathHarness, readPaths, writePaths,
  type PathHarness, type ReadPath, type ReadRequest, type ReadResult, type SaveRequest, type SaveResult, type WritePath,
} from './surface-paths.js'

export const REPO = resolve(__dirname, '..', '..')
export const REGISTRY_FILE = join(REPO, 'evals', 'surfaces', 'registry.yaml')

export type SurfaceSource = 'plur' | 'mcp' | 'cli' | 'egress'
export interface SurfaceItem {
  /** `plur.learn`, `mcp.plur_learn`, `cli.learn`, `egress.core/src/sync.ts#git:execFileSync(git)`. */
  id: string
  source: SurfaceSource
  /** Where it was found, for the failure message. */
  where: string
}

// ---------------------------------------------------------------------------
// 1. The Plur class
// ---------------------------------------------------------------------------

/** Every public method and getter of `Plur` (names not starting with `_`), from the prototype. */
export function enumeratePlurMethods(): SurfaceItem[] {
  const out: SurfaceItem[] = []
  for (const name of Object.getOwnPropertyNames(Plur.prototype)) {
    if (name === 'constructor' || name.startsWith('_')) continue
    const d = Object.getOwnPropertyDescriptor(Plur.prototype, name)
    if (!d) continue
    const what = typeof d.value === 'function' ? 'method' : d.get ? 'getter' : null
    if (!what) continue
    out.push({ id: `plur.${name}`, source: 'plur', where: `Plur.prototype.${name} (${what}), packages/core/src` })
  }
  return out
}

// ---------------------------------------------------------------------------
// 2. MCP tools
// ---------------------------------------------------------------------------

const TOOL_PROFILES = ['full', 'lean', 'cursor'] as const

/**
 * Every MCP tool, over every profile. `full` lists the 45 tools; `lean` and
 * `cursor` add `plur_admin`, which reaches every hidden tool by name and is
 * therefore one more way to do each of them.
 */
export function enumerateMcpTools(): SurfaceItem[] {
  const profilesOf = new Map<string, string[]>()
  for (const profile of TOOL_PROFILES) {
    for (const t of getToolDefinitions(profile)) profilesOf.set(t.name, [...(profilesOf.get(t.name) ?? []), profile])
  }
  return [...profilesOf].map(([name, profiles]) => ({
    id: `mcp.${name}`, source: 'mcp' as const, where: `MCP tool ${name} (profiles: ${profiles.join(', ')}), packages/mcp/src/tools.ts`,
  }))
}

// ---------------------------------------------------------------------------
// 3. CLI commands
// ---------------------------------------------------------------------------

/**
 * Every CLI command: the keys of the `COMMANDS` object in
 * packages/cli/src/index.ts. Read from the source text with the TypeScript
 * parser, because importing that module would run the CLI.
 */
export function enumerateCliCommands(): SurfaceItem[] {
  const file = join(REPO, 'packages', 'cli', 'src', 'index.ts')
  const sf = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true)
  const out: SurfaceItem[] = []
  const visit = (n: ts.Node): void => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === 'COMMANDS' && n.initializer && ts.isObjectLiteralExpression(n.initializer)) {
      for (const p of n.initializer.properties) {
        if (!ts.isPropertyAssignment(p)) throw new Error(`surfaces: COMMANDS in ${file} has an entry that is not "name: './commands/x.js'"; the enumerator needs updating`)
        const name = ts.isIdentifier(p.name) || ts.isStringLiteral(p.name) ? p.name.text : null
        const target = ts.isStringLiteral(p.initializer) ? p.initializer.text : null
        if (name === null || target === null) throw new Error(`surfaces: COMMANDS in ${file} has an entry the enumerator cannot read`)
        out.push({ id: `cli.${name}`, source: 'cli', where: `plur ${name} (${target}), packages/cli/src/index.ts` })
      }
    }
    ts.forEachChild(n, visit)
  }
  visit(sf)
  if (out.length === 0) throw new Error(`surfaces: no COMMANDS registry found in ${file}; the CLI moved it and the enumerator needs updating`)
  return out
}

// ---------------------------------------------------------------------------
// 4. Egress: where the code can reach the network or start a process
// ---------------------------------------------------------------------------

/** Packages scanned for egress: every TypeScript package under packages/ (the Python packages shell out to the CLI). */
export const EGRESS_PACKAGES = ['core', 'mcp', 'cli', 'gateway', 'claw', 'opencode', 'dsh', 'migrate', 'ui'] as const

/** Modules whose import is itself a way out (they open sockets or download). */
const NETWORK_MODULES = new Set([
  'http', 'https', 'http2', 'net', 'tls', 'dgram', 'dns', 'dns/promises',
  'undici', 'ws', 'node-fetch', 'axios', 'got',
  '@huggingface/transformers', '@xenova/transformers',
])
const PROCESS_MODULES = new Set(['child_process'])
const PROCESS_CALLS = new Set(['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork'])

const bare = (spec: string): string => spec.replace(/^node:/, '')

function sourceFiles(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir).sort()) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) out.push(...sourceFiles(p))
    else if (/\.(ts|mts|tsx)$/.test(name) && !name.endsWith('.d.ts')) out.push(p)
  }
  return out
}

/** The nearest named function, method or variable-held function around `n`; `(module)` at top level. */
function enclosing(n: ts.Node): string {
  for (let p = n.parent; p; p = p.parent) {
    if ((ts.isFunctionDeclaration(p) || ts.isMethodDeclaration(p) || ts.isGetAccessor(p) || ts.isSetAccessor(p)) && p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))) {
      const cls = ts.isClassLike(p.parent) && p.parent.name ? `${p.parent.name.text}.` : ''
      return `${cls}${p.name.text}`
    }
    if (ts.isConstructorDeclaration(p)) return `${ts.isClassLike(p.parent) && p.parent.name ? p.parent.name.text : 'class'}.constructor`
    if ((ts.isArrowFunction(p) || ts.isFunctionExpression(p)) && p.parent) {
      const h = p.parent
      if (ts.isVariableDeclaration(h) && ts.isIdentifier(h.name)) return h.name.text
      if (ts.isPropertyAssignment(h) && (ts.isIdentifier(h.name) || ts.isStringLiteral(h.name))) return h.name.text
      if (ts.isPropertyDeclaration(h) && ts.isIdentifier(h.name)) return h.name.text
    }
  }
  return '(module)'
}

const isScope = (n: ts.Node): boolean => ts.isFunctionLike(n) || ts.isSourceFile(n)

/** Does a scope around `id` declare its own `fetch` (a variable or parameter)? Then `id` is not the global. */
function shadowed(id: ts.Identifier, declaredIn: Set<ts.Node>): boolean {
  for (let p: ts.Node | undefined = id.parent; p; p = p.parent) if (isScope(p) && declaredIn.has(p)) return true
  return false
}

/** Is this `fetch` identifier a use of the global function as a value (a call, or handing it on)? */
function isGlobalFetchUse(id: ts.Identifier): boolean {
  const p = id.parent
  if (!p) return false
  if (ts.isPropertyAccessExpression(p) && p.name === id) return ts.isIdentifier(p.expression) && p.expression.text === 'globalThis'
  if (ts.isTypeQueryNode(p) || ts.isQualifiedName(p) || ts.isTypeReferenceNode(p)) return false
  if ((ts.isPropertySignature(p) || ts.isPropertyDeclaration(p) || ts.isPropertyAssignment(p) || ts.isMethodSignature(p) || ts.isMethodDeclaration(p)) && p.name === id) return false
  if ((ts.isParameter(p) || ts.isBindingElement(p) || ts.isVariableDeclaration(p)) && p.name === id) return false
  if (ts.isBindingElement(p) && p.propertyName === id) return false
  if (ts.isImportSpecifier(p) || ts.isExportSpecifier(p)) return false
  if (ts.isShorthandPropertyAssignment(p)) return true
  return true
}

export interface EgressUse {
  /** The nearest named function around the use; `(module)` at top level. */
  fn: string
  /** `fetch`, `import(<module>)`, `import(?)`, `listen`, or `<call>(<program>)` for a child process. */
  primitive: string
  /** 1-based line of the first such use in that function. */
  line: number
}

/**
 * The network and process primitives one source text uses, one entry per
 * (enclosing function, primitive):
 *   fetch                     a use of the global `fetch` (called, or handed on as a default)
 *   import(<module>)          an import of a node network module or a library that downloads;
 *                             `import(?)` is a dynamic import whose module name is built at run time
 *   listen                    a listening socket (something this process serves)
 *   <call>(<program>)         a child process: spawn/exec/execFile/fork and their Sync forms,
 *                             with the program when it is a literal (git, ps, ...), else `?`
 * Type-only imports, comments, strings, a property named `fetch` and a local
 * variable named `fetch` are not counted.
 */
export function egressUsesIn(fileName: string, text: string): EgressUse[] {
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true)
  const seen = new Map<string, EgressUse>()
  const add = (n: ts.Node, primitive: string): void => {
    const fn = enclosing(n)
    const k = `${fn}:${primitive}`
    if (!seen.has(k)) seen.set(k, { fn, primitive, line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1 })
  }
  // Names this file binds to child_process functions (`import { execFileSync as run }`) or to the module itself.
  const processFns = new Map<string, string>()
  const processNamespaces = new Set<string>()
  // Scopes that declare their own `fetch` (`const fetch = limit * 3`): uses inside are not the global.
  const fetchScopes = new Set<ts.Node>()
  const findLocals = (n: ts.Node): void => {
    if ((ts.isVariableDeclaration(n) || ts.isParameter(n) || ts.isBindingElement(n)) && ts.isIdentifier(n.name) && n.name.text === 'fetch') {
      for (let p: ts.Node | undefined = n.parent; p; p = p.parent) if (isScope(p)) { fetchScopes.add(p); break }
    }
    ts.forEachChild(n, findLocals)
  }
  findLocals(sf)
  const visit = (n: ts.Node): void => {
    if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier) && !n.importClause?.isTypeOnly) {
      const mod = bare(n.moduleSpecifier.text)
      if (NETWORK_MODULES.has(mod)) add(n, `import(${mod})`)
      if (PROCESS_MODULES.has(mod)) {
        const b = n.importClause?.namedBindings
        if (n.importClause?.name) processNamespaces.add(n.importClause.name.text)
        if (b && ts.isNamespaceImport(b)) processNamespaces.add(b.name.text)
        if (b && ts.isNamedImports(b)) for (const el of b.elements) if (!el.isTypeOnly) processFns.set(el.name.text, (el.propertyName ?? el.name).text)
      }
    }
    if (ts.isCallExpression(n)) {
      // import('x') and require('x')
      const arg0 = n.arguments[0]
      const isDynamicImport = n.expression.kind === ts.SyntaxKind.ImportKeyword
      const isRequire = ts.isIdentifier(n.expression) && n.expression.text === 'require'
      if ((isDynamicImport || isRequire) && arg0 && ts.isStringLiteralLike(arg0)) {
        const mod = bare(arg0.text)
        if (NETWORK_MODULES.has(mod) || PROCESS_MODULES.has(mod)) add(n, `import(${mod})`)
      }
      // A module name built at run time cannot be read here, so it is listed for a person to classify.
      if (isDynamicImport && arg0 && !ts.isStringLiteralLike(arg0)) add(n, 'import(?)')
      // A listening socket: other processes can read what it serves.
      if (ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === 'listen') add(n, 'listen')
      // child process calls
      let call: string | null = null
      if (ts.isIdentifier(n.expression) && processFns.has(n.expression.text)) call = processFns.get(n.expression.text)!
      if (ts.isPropertyAccessExpression(n.expression) && ts.isIdentifier(n.expression.expression) && processNamespaces.has(n.expression.expression.text) && PROCESS_CALLS.has(n.expression.name.text)) call = n.expression.name.text
      if (call) add(n, `${call}(${arg0 && ts.isStringLiteralLike(arg0) ? arg0.text.split(/\s+/)[0] : '?'})`)
    }
    if (ts.isIdentifier(n) && n.text === 'fetch' && isGlobalFetchUse(n) && !shadowed(n, fetchScopes)) add(n, 'fetch')
    ts.forEachChild(n, visit)
  }
  visit(sf)
  return [...seen.values()]
}

/**
 * Every (file, enclosing function, primitive) in the source of every
 * TypeScript package that can reach the network, start a process or serve a
 * socket. See `egressUsesIn` for what counts.
 */
export function enumerateEgressSites(): SurfaceItem[] {
  const out: SurfaceItem[] = []
  for (const pkg of EGRESS_PACKAGES) {
    const root = join(REPO, 'packages', pkg, 'src')
    if (!existsSync(root)) throw new Error(`surfaces: ${root} does not exist; the package moved and the egress scan needs updating`)
    for (const file of sourceFiles(root)) {
      const rel = relative(join(REPO, 'packages'), file).split('\\').join('/')
      for (const use of egressUsesIn(file, readFileSync(file, 'utf8'))) {
        out.push({ id: `egress.${rel}#${use.fn}:${use.primitive}`, source: 'egress', where: `packages/${rel}:${use.line}` })
      }
    }
  }
  return out
}

/** Everything, in a stable order. */
export function enumerateSurfaces(): SurfaceItem[] {
  return [...enumeratePlurMethods(), ...enumerateMcpTools(), ...enumerateCliCommands(), ...enumerateEgressSites()]
}

// ---------------------------------------------------------------------------
// The registry
// ---------------------------------------------------------------------------

export type SurfaceKind = 'write' | 'read' | 'egress' | 'other'
export const SURFACE_KINDS: readonly SurfaceKind[] = ['write', 'read', 'egress', 'other']

export interface PromiseGroup {
  /** Promise ids in evals/promises.yaml this group stands for. */
  promises: string[]
  /** The promise sentence(s), for the reader. */
  sentence: string
  /** Kinds of path the promise is about. An item of such a kind needs a status. */
  applies_to: SurfaceKind[]
  /** Why the promise says nothing about the other kinds; the reason each of their items inherits. */
  not_applicable?: Partial<Record<SurfaceKind, string>>
}

export interface RegistryEntry {
  kind: SurfaceKind
  /** One plain line: what this path does. */
  what: string
  /** `yes`: surface-paths.ts has an adapter. `todo`: a write or read path with none yet. Absent for egress and other. */
  adapter?: 'yes' | 'todo'
  /** Anything a reader should know that the one line cannot hold (why a gap is a gap, what was observed). */
  note?: string
  /** Status per promise group: `covered-by: <eval file>`, `not-covered`, or `out-of-scope: <reason>`. */
  promises?: Record<string, string>
}

export interface Registry {
  version: number
  groups: Record<string, PromiseGroup>
  items: Record<string, RegistryEntry>
}

export function loadRegistry(file = REGISTRY_FILE): Registry {
  const doc = yaml.load(readFileSync(file, 'utf8')) as Registry
  if (!doc || typeof doc !== 'object' || !doc.groups || !doc.items) throw new Error(`${file} is not a surfaces registry (needs "groups" and "items")`)
  return doc
}

export type Status =
  | { state: 'covered'; by: string }
  | { state: 'not-covered' }
  | { state: 'out-of-scope'; reason: string }

/** Parse one status string; null when it is none of the three forms. */
export function parseStatus(raw: unknown): Status | null {
  if (typeof raw !== 'string') return null
  const s = raw.trim()
  if (s === 'not-covered') return { state: 'not-covered' }
  const covered = /^covered-by:\s*(\S.*)$/.exec(s)
  if (covered) return { state: 'covered', by: covered[1].trim() }
  const out = /^out-of-scope:\s*(\S.*)$/.exec(s)
  if (out) return { state: 'out-of-scope', reason: out[1].trim() }
  return null
}

/** The status of `item` for `group`: its own, or the group's reason for the item's kind. Null when it has neither. */
export function statusOf(registry: Registry, itemId: string, groupId: string): Status | null {
  const entry = registry.items[itemId]
  const group = registry.groups[groupId]
  if (!entry || !group) return null
  const own = entry.promises?.[groupId]
  if (own !== undefined) return parseStatus(own)
  if (entry.kind === 'other') return { state: 'out-of-scope', reason: 'not a way to write, read or send a memory' }
  if (group.applies_to.includes(entry.kind)) return null
  const why = group.not_applicable?.[entry.kind]
  return why ? { state: 'out-of-scope', reason: why } : null
}

export interface RegistryProblems {
  /** In the code, missing from the registry. */
  unclassified: SurfaceItem[]
  /** In the registry, no longer in the code. */
  stale: string[]
  /** Entries that are malformed or make a claim that does not hold. One plain sentence each. */
  invalid: string[]
}

/** Compare what the code has with what the registry says. Empty lists mean they agree. */
export function checkRegistry(items: SurfaceItem[], registry: Registry, adapterIds: { write: string[]; read: string[] }): RegistryProblems {
  const inCode = new Map(items.map(i => [i.id, i]))
  const unclassified = items.filter(i => !(i.id in registry.items))
  const stale = Object.keys(registry.items).filter(id => !inCode.has(id))
  const invalid: string[] = []

  for (const [gid, g] of Object.entries(registry.groups)) {
    if (!Array.isArray(g.promises) || g.promises.length === 0) invalid.push(`group ${gid}: names no promise id`)
    if (!Array.isArray(g.applies_to) || g.applies_to.some(k => !SURFACE_KINDS.includes(k))) invalid.push(`group ${gid}: applies_to must list kinds out of ${SURFACE_KINDS.join(', ')}`)
    for (const k of ['write', 'read', 'egress'] as const) {
      if (!g.applies_to?.includes(k) && !g.not_applicable?.[k]) invalid.push(`group ${gid}: says nothing about ${k} paths; list ${k} under applies_to or give the reason under not_applicable`)
    }
  }

  const adapters = new Set([...adapterIds.write, ...adapterIds.read])
  for (const [id, e] of Object.entries(registry.items)) {
    if (!SURFACE_KINDS.includes(e.kind)) { invalid.push(`${id}: kind "${e.kind}" is not one of ${SURFACE_KINDS.join(', ')}`); continue }
    if (typeof e.what !== 'string' || e.what.trim().length < 8) invalid.push(`${id}: needs a one-line plain description under "what"`)
    if (id.startsWith('egress.') && e.kind !== 'egress' && e.kind !== 'other') invalid.push(`${id}: an egress site is kind egress, or other with the reason it cannot send anything`)

    // adapter: required on write and read paths that are driven directly, and it must match surface-paths.ts.
    if (e.kind === 'write' || e.kind === 'read') {
      if (e.adapter !== 'yes' && e.adapter !== 'todo') invalid.push(`${id}: a ${e.kind} path needs "adapter: yes" or "adapter: todo"`)
      if (e.adapter === 'yes' && !adapters.has(id)) invalid.push(`${id}: the registry says "adapter: yes" but surface-paths.ts has no adapter with this id`)
      if (e.adapter === 'todo' && adapters.has(id)) invalid.push(`${id}: surface-paths.ts has an adapter; the registry still says "adapter: todo"`)
    } else if (e.adapter !== undefined) {
      invalid.push(`${id}: "adapter" is for write and read paths only`)
    }

    for (const [gid, raw] of Object.entries(e.promises ?? {})) {
      if (!(gid in registry.groups)) { invalid.push(`${id}: status for unknown promise group "${gid}"`); continue }
      const st = parseStatus(raw)
      if (!st) { invalid.push(`${id}: status for ${gid} is "${String(raw)}"; write "covered-by: <eval file>", "not-covered" or "out-of-scope: <reason>"`); continue }
      if (st.state === 'covered') {
        const file = join(REPO, st.by)
        if (!/^evals\/[a-z-]+\/test_promise_[A-Z0-9]+_.+\.test\.ts$/.test(st.by) || !existsSync(file)) {
          invalid.push(`${id}: ${gid} is "covered-by: ${st.by}", which is not an existing eval file`)
        } else if (!evalMentions(file, id)) {
          invalid.push(`${id}: ${gid} is "covered-by: ${st.by}", but that eval never names ${mentionOf(id).join(' or ')}`)
        }
      }
    }
    if (e.kind !== 'other') {
      for (const gid of Object.keys(registry.groups)) {
        if (statusOf(registry, id, gid) === null) invalid.push(`${id}: no status for promise group ${gid} (a ${e.kind} path needs one)`)
      }
    }
  }
  for (const id of adapters) {
    if (!(id in registry.items)) invalid.push(`surface-paths.ts has an adapter "${id}" that the registry does not list`)
  }
  return { unclassified, stale, invalid }
}

/** How an eval would name this item in its source. A cheap check against a coverage claim made of nothing. */
function mentionOf(id: string): string[] {
  const dot = id.indexOf('.')
  const source = id.slice(0, dot), name = id.slice(dot + 1)
  if (source === 'plur') return [`.${name}(`, `'${name}'`]
  if (source === 'mcp') return [`'${name}'`]
  if (source === 'cli') return [`'${name}'`]
  return []
}
const evalText = new Map<string, string>()
function evalMentions(file: string, id: string): boolean {
  const needles = mentionOf(id)
  if (needles.length === 0) return true
  if (!evalText.has(file)) evalText.set(file, readFileSync(file, 'utf8'))
  const text = evalText.get(file)!
  return needles.some(n => text.includes(n))
}

export interface CoverageSummary {
  /** Per promise group, per kind: how many paths are covered, not covered, out of scope. */
  byGroup: Record<string, Record<'write' | 'read' | 'egress', { covered: number; notCovered: number; outOfScope: number }>>
  /** Per promise group, the ids that are `not-covered`. */
  notCovered: Record<string, string[]>
}

export function summarise(registry: Registry): CoverageSummary {
  const byGroup: CoverageSummary['byGroup'] = {}
  const notCovered: Record<string, string[]> = {}
  for (const gid of Object.keys(registry.groups)) {
    byGroup[gid] = {
      write: { covered: 0, notCovered: 0, outOfScope: 0 },
      read: { covered: 0, notCovered: 0, outOfScope: 0 },
      egress: { covered: 0, notCovered: 0, outOfScope: 0 },
    }
    notCovered[gid] = []
    for (const [id, e] of Object.entries(registry.items)) {
      if (e.kind === 'other') continue
      const st = statusOf(registry, id, gid)
      if (!st) continue
      const cell = byGroup[gid][e.kind]
      if (st.state === 'covered') cell.covered++
      else if (st.state === 'not-covered') { cell.notCovered++; notCovered[gid].push(id) }
      else cell.outOfScope++
    }
  }
  return { byGroup, notCovered }
}

/** The summary as a text table, one row per promise group. */
export function summaryTable(registry: Registry): string {
  const s = summarise(registry)
  const head = ['promise group', 'write: not covered / covered', 'read: not covered / covered', 'egress: not covered / covered', 'not covered in all']
  const rows = Object.keys(registry.groups).map(gid => {
    const g = s.byGroup[gid]
    const cell = (k: 'write' | 'read' | 'egress') => registry.groups[gid].applies_to.includes(k) || g[k].covered + g[k].notCovered > 0
      ? `${g[k].notCovered} / ${g[k].covered}` : 'not about these'
    return [gid, cell('write'), cell('read'), cell('egress'), String(s.notCovered[gid].length)]
  })
  const width = head.map((h, i) => Math.max(h.length, ...rows.map(r => r[i].length)))
  const line = (r: string[]) => r.map((c, i) => c.padEnd(width[i])).join('  ')
  return [line(head), width.map(w => '-'.repeat(w)).join('  '), ...rows.map(line)].join('\n')
}
