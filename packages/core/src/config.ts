import { readFileSync, statSync } from 'fs'
import { isDeepStrictEqual } from 'util'
import yaml from 'js-yaml'
import type { z } from 'zod'
import { PlurConfigSchema, StoreEntrySchema, ServerStoreEntrySchema, type PlurConfig } from './schemas/config.js'
import { SENSITIVITY_CATEGORIES } from './schemas/scope-metadata.js'
import { logger } from './logger.js'
import { withLock } from './file-lock.js'
import { writeConfigFile } from './config-file.js'
import { isServerStoreEntry, expandServerEntry, serverEntryIdentities, EXPANDED_FROM, safeOrigin } from './store-expand.js'
import { PlurError } from './errors.js'

/**
 * Something in config.yaml that was not used as written. `key` is the path of
 * the setting (`scope_routing.match_threshold`, `pinning`, `stores[2]`), or
 * `(file)` when the file as a whole cannot be read. `value_type` is the type
 * of what was found. The value of a setting is never recorded: any key can
 * hold a credential. A store entry is named by its scope, url origin or path,
 * and an unknown sensitivity category by its label.
 */
export interface ConfigIssue {
  key: string
  /** Why it was not used, in plain words. */
  reason: string
  /** `string`, `number`, `boolean`, `null`, `list`, `mapping`; `file` for a file-level issue. */
  value_type: string
  /** What applies instead. */
  effect: string
}

/** `missing`: no file (a fresh install). `ok`: read as a mapping; blocks may still have issues. `unreadable`: the file is there but could not be read, or is not a YAML mapping. */
export type ConfigStatus = 'missing' | 'ok' | 'unreadable'

export interface ConfigReadResult {
  config: PlurConfig
  issues: ConfigIssue[]
  status: ConfigStatus
}

/** config.yaml as a raw document: what {@link readConfig}, {@link updateConfigFile} and the schema version all read. */
export type ConfigDocument =
  | { status: 'missing'; text: null; doc: Record<string, unknown> }
  | { status: 'ok'; text: string; doc: Record<string, unknown> }
  | { status: 'unreadable'; text: string | null; cause: 'io' | 'yaml' | 'shape'; problem: string; code?: string }

function isMapping(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function typeName(v: unknown): string {
  if (v === null || v === undefined) return 'null'
  if (Array.isArray(v)) return 'list'
  if (typeof v === 'object') return 'mapping'
  return typeof v
}

/**
 * Read config.yaml as a raw document. The one place the file is read and
 * parsed as YAML. A missing file is an empty document; an empty or
 * comment-only file is too. `problem` describes an unreadable file without
 * quoting it: the YAML parser's own message carries lines of the file.
 */
export function readConfigDocument(configPath: string): ConfigDocument {
  let text: string
  try {
    text = readFileSync(configPath, 'utf8')
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT') return { status: 'missing', text: null, doc: {} }
    return { status: 'unreadable', text: null, cause: 'io', problem: `cannot be read (${code ?? 'I/O error'})`, ...(code ? { code } : {}) }
  }
  let loaded: unknown
  try {
    loaded = yaml.load(text)
  } catch (err) {
    const e = err as { reason?: unknown; mark?: { line?: unknown } }
    const reason = typeof e?.reason === 'string' ? e.reason : 'syntax error'
    const line = typeof e?.mark?.line === 'number' ? ` at line ${e.mark.line + 1}` : ''
    return { status: 'unreadable', text, cause: 'yaml', problem: `is not valid YAML (${reason}${line})` }
  }
  if (loaded === null || loaded === undefined) return { status: 'ok', text, doc: {} }
  if (!isMapping(loaded)) return { status: 'unreadable', text, cause: 'shape', problem: `is not a mapping of settings (found a ${typeName(loaded)})` }
  return { status: 'ok', text, doc: loaded }
}

const BLOCKS = PlurConfigSchema.shape as unknown as Record<string, z.ZodType>

/**
 * Blocks whose default is the permissive setting. Someone who set one of
 * these meant to restrict; when what they wrote cannot be read, the
 * restrictive value applies, never the default.
 */
const FAIL_SAFE_BLOCKS: Record<string, { value: unknown; effect: string }> = {
  pinning: { value: { agents: 'request' }, effect: 'pinning.agents is request until this is fixed' },
  auto_route_scope: { value: false, effect: 'automatic scope routing is off until this is fixed' },
  observations: { value: { capture: false }, effect: 'tool calls are not recorded until this is fixed' },
}

type ZodIssue = z.core.$ZodIssue

const EXPECTED: Record<string, string> = {
  object: 'a mapping of settings', array: 'a list', string: 'text', number: 'a number', boolean: 'true or false', int: 'a whole number',
}

/** A reason built from the issue's code and the schema's own bounds, not from the value found. */
function plainReason(issue: ZodIssue): string {
  const i = issue as unknown as Record<string, unknown>
  switch (issue.code) {
    case 'invalid_type': return `expected ${EXPECTED[String(i.expected)] ?? String(i.expected)}`
    case 'too_big': return `must be at most ${String(i.maximum)}`
    case 'too_small': return `must be at least ${String(i.minimum)}`
    case 'invalid_value': return `expected one of ${(Array.isArray(i.values) ? i.values : []).map(String).join(', ')}`
    case 'invalid_format': return i.format === 'url' ? 'not a valid URL' : `not in the expected format (${String(i.format)})`
    // A message written in the schema, a constant.
    case 'custom': return issue.message
    default: return `not valid (${issue.code})`
  }
}

function keyPath(base: string, path: ReadonlyArray<PropertyKey>): string {
  let out = base
  for (const p of path) out += typeof p === 'number' ? `[${p}]` : `${out ? '.' : ''}${String(p)}`
  return out
}

function valueAt(value: unknown, path: ReadonlyArray<PropertyKey>): unknown {
  let v = value
  for (const p of path) {
    if (v === null || typeof v !== 'object') return undefined
    v = (v as Record<PropertyKey, unknown>)[p]
  }
  return v
}

type AnySchema = z.ZodType & { def: { type: string; innerType?: AnySchema }; shape?: Record<string, AnySchema> }
const WRAPPERS = new Set(['optional', 'default', 'prefault', 'nullable'])

/**
 * The values a `.catch()` in the schema replaced, as issues. A setting with a
 * catch falls back on its own instead of failing its block; this is where the
 * fallback is recorded, by checking the raw value against the schema under
 * the catch. Covers the direct keys of a mapping.
 */
function caughtValues(base: string, schema: z.ZodType, value: unknown): ConfigIssue[] {
  let s = schema as AnySchema
  while (WRAPPERS.has(s.def.type) && s.def.innerType) s = s.def.innerType
  if (s.def.type !== 'object' || !s.shape || !isMapping(value)) return []
  const out: ConfigIssue[] = []
  for (const [k, field] of Object.entries(s.shape)) {
    if (value[k] === undefined) continue
    let f = field
    while (WRAPPERS.has(f.def.type) && f.def.innerType) f = f.def.innerType
    if (f.def.type !== 'catch' || !f.def.innerType) continue
    const strict = f.def.innerType.safeParse(value[k])
    if (strict.success) continue
    const applied = field.safeParse(value[k])
    out.push({
      key: keyPath(base, [k]),
      reason: plainReason(strict.error.issues[0]!),
      value_type: typeName(value[k]),
      // The fallback is the schema's constant, not something the file said.
      effect: applied.success && applied.data !== undefined ? `${JSON.stringify(applied.data)} applies` : 'the default applies',
    })
  }
  return out
}

/** Record unknown keys inside `pinning` so typos like `agent: deny` surface and fail safe (#1943). */
function pinningUnknownKeyIssues(value: unknown, issues: ConfigIssue[]): void {
  if (!isMapping(value)) return
  const effect = value.agents === 'deny'
    ? 'this setting is ignored; pinning.agents remains deny'
    : 'pinning.agents is request until this is fixed'
  for (const k of Object.keys(value)) {
    if (k === 'agents') continue
    issues.push({ key: `pinning.${k}`, reason: 'unknown setting', value_type: typeName(value[k]), effect })
  }
}

/** One top-level block, parsed on its own. `undefined` leaves the key absent, so its default applies. */
function parseBlock(key: string, schema: z.ZodType, value: unknown, issues: ConfigIssue[]): unknown {
  issues.push(...caughtValues(key, schema, value))
  if (key === 'pinning') pinningUnknownKeyIssues(value, issues)
  const whole = schema.safeParse(value)
  if (whole.success) return whole.data
  const record = (effect: string): void => {
    const seen = new Set<string>()
    for (const zi of whole.error.issues) {
      const k = keyPath(key, zi.path)
      if (seen.has(k)) continue
      seen.add(k)
      issues.push({ key: k, reason: plainReason(zi), value_type: typeName(valueAt(value, zi.path)), effect })
    }
  }
  // A mapping with invalid keys: leave those keys out and keep the rest.
  if (isMapping(value) && whole.error.issues.every(zi => zi.path.length > 0)) {
    const bad = new Set(whole.error.issues.map(zi => String(zi.path[0])))
    const rest = schema.safeParse(Object.fromEntries(Object.entries(value).filter(([k]) => !bad.has(k))))
    if (rest.success) {
      record(`this setting is ignored; the rest of ${key} loads`)
      return rest.data
    }
  }
  const failSafe = FAIL_SAFE_BLOCKS[key]
  record(failSafe?.effect ?? 'the default applies')
  return failSafe?.value
}

/**
 * The stores list, each entry checked on its own: an invalid entry is dropped
 * and named, the valid ones load. Server entries (url + scopes) are expanded
 * into one in-memory entry per scope. Issues for a dropped entry carry paths
 * and codes only, and name the entry by scope, origin or path, never by token.
 */
function parseStores(schema: z.ZodType, value: unknown, issues: ConfigIssue[], soft: Set<ConfigIssue>): unknown {
  if (!Array.isArray(value)) return parseBlock('stores', schema, value, issues)
  const valid: unknown[] = []
  /** Where each valid entry sits in the file's own list (a server entry expands to several). */
  const position: number[] = []
  const identities = serverEntryIdentities(value)
  const dropped = 'the entry is dropped; the other stores load'
  const details = (zis: ReadonlyArray<ZodIssue>): string => zis.map(zi => `${keyPath('', zi.path) || '(entry)'}: ${plainReason(zi)}`).join('; ')
  for (let i = 0; i < value.length; i++) {
    const entry = value[i]
    if (isServerStoreEntry(entry)) {
      const serverParsed = ServerStoreEntrySchema.safeParse(entry)
      if (!serverParsed.success) {
        const url = (entry as { url?: unknown })?.url
        const label = typeof url === 'string' ? safeOrigin(url) : `index ${i}`
        issues.push({ key: `stores[${i}]`, reason: `invalid server entry (${label}): ${details(serverParsed.error.issues)}`, value_type: typeName(entry), effect: dropped })
        continue
      }
      for (const expanded of expandServerEntry(serverParsed.data, identities[i]!)) { valid.push(expanded); position.push(i) }
    } else {
      const parsed = StoreEntrySchema.safeParse(entry)
      if (parsed.success) {
        issues.push(...caughtValues(`stores[${i}]`, StoreEntrySchema, entry))
        valid.push(entry)
        position.push(i)
      } else {
        const e = entry as { url?: unknown; path?: unknown; scope?: unknown } | null
        const label = (typeof e?.scope === 'string' ? e.scope : undefined)
          ?? (typeof e?.url === 'string' ? safeOrigin(e.url) : undefined)
          ?? (typeof e?.path === 'string' ? e.path : undefined)
          ?? `index ${i}`
        issues.push({ key: `stores[${i}]`, reason: `invalid entry (${label}): ${details(parsed.error.issues)}`, value_type: typeName(entry), effect: dropped })
      }
    }
  }
  const parsed = schema.safeParse(valid)
  if (!parsed.success) return parseBlock('stores', schema, valid, issues)
  // An unknown sensitivity category is dropped from `forbid` by the entry
  // schema, which cannot say which scope it belonged to. Compare the raw list
  // with the parsed one per entry, so the issue names the scope.
  const stores = parsed.data as Array<{ scope?: string }>
  for (let i = 0; i < stores.length; i++) {
    const rawForbid = (valid[i] as { sensitivity?: { forbid?: unknown } } | undefined)?.sensitivity?.forbid
    if (!Array.isArray(rawForbid)) continue
    const unknown = rawForbid.filter((c) => !(SENSITIVITY_CATEGORIES as readonly string[]).includes(c as string))
    if (!unknown.length) continue
    const issue: ConfigIssue = {
      key: `stores[${position[i]}].sensitivity.forbid`,
      reason: `scope=${stores[i]!.scope}: dropped unknown sensitivity categor${unknown.length > 1 ? 'ies' : 'y'} ${JSON.stringify(unknown)} from forbid`,
      value_type: 'list',
      effect: 'entry kept, url/token intact',
    }
    issues.push(issue)
    soft.add(issue)
  }
  return parsed.data
}

/**
 * A raw config document as a config, each top-level block parsed on its own.
 * A block that fails falls back alone (to its default, or to the restrictive
 * value for the blocks in {@link FAIL_SAFE_BLOCKS}) and is recorded; every
 * other block loads, the stores list among them. `soft` holds the issues
 * that drop nothing a writer could have meant to keep.
 */
function parseDocument(doc: Record<string, unknown>): { config: PlurConfig; issues: ConfigIssue[]; soft: Set<ConfigIssue> } {
  const issues: ConfigIssue[] = []
  const soft = new Set<ConfigIssue>()
  const out: Record<string, unknown> = {}
  for (const [key, schema] of Object.entries(BLOCKS)) {
    if (!Object.hasOwn(doc, key) || doc[key] === undefined) continue
    const value = key === 'stores' ? parseStores(schema, doc[key], issues, soft) : parseBlock(key, schema, doc[key], issues)
    if (value !== undefined) out[key] = value
  }
  return { config: out as PlurConfig, issues, soft }
}

/**
 * Read config.yaml: the config, what in the file was not used as written, and
 * whether the file could be read. Logs nothing; {@link loadConfig} and the
 * engine report the issues.
 *
 * - No file: the defaults, no issue.
 * - A file that cannot be read, or is not a YAML mapping: no store is loaded
 *   and automatic scope routing is off, since nothing says any more where a
 *   save may go; the owner's pin policy is kept or fails safe to `request`.
 * - Otherwise each top-level block is parsed on its own, so one bad block
 *   never drops the stores or another block.
 */
export function readConfig(configPath: string): ConfigReadResult {
  const d = readConfigDocument(configPath)
  if (d.status === 'missing') return { config: PlurConfigSchema.parse({}), issues: [], status: 'missing' }
  if (d.status === 'unreadable') {
    // An unreadable file may hold the owner's pin restriction: `request`.
    const pinning = d.text === null ? FAIL_SAFE_PINNING : pinningFromBrokenYaml(d.text)
    return {
      config: fallbackConfig(pinning),
      issues: [{
        key: '(file)',
        reason: d.problem,
        value_type: 'file',
        effect: `0 stores loaded; automatic scope routing is off; every other setting is at its default${pinning ? `, pinning.agents ${pinning.agents}` : ''}`,
      }],
      status: 'unreadable',
    }
  }
  const { config, issues } = parseDocument(d.doc)
  return { config: resolveStoreTokens(config), issues, status: 'ok' }
}

/** One log line for a config issue: the file, the key and the reason, as recorded in the issue. */
export function describeConfigIssue(configPath: string, issue: ConfigIssue): string {
  if (issue.key === '(file)') return `[plur:config] ${configPath} ${issue.reason} — ${issue.effect}`
  if (/^stores\[\d+\]$/.test(issue.key)) return `[plur:config] dropping invalid ${issue.key} from ${configPath}: ${issue.reason} — ${issue.effect}`
  if (issue.key.endsWith('.sensitivity.forbid')) return `[plur:config] ${issue.reason} (${issue.effect})`
  return `[plur:config] ${configPath}: ignoring ${issue.key} (${issue.reason}; found ${issue.value_type}) — ${issue.effect}`
}

/**
 * Load config.yaml, with a warning for each issue. See {@link readConfig} for
 * what is tolerated: a malformed block, setting or store entry loses at most
 * itself, never the whole config or the other store registrations.
 */
export function loadConfig(configPath: string): PlurConfig {
  const { config, issues } = readConfig(configPath)
  for (const issue of issues) logger.warning(describeConfigIssue(configPath, issue))
  return config
}

/** config.yaml exists but could not be read or parsed, so nothing was written over it. */
export class ConfigUnreadableError extends PlurError {
  constructor(configPath: string, problem: string, code?: string) {
    super(code ?? 'config_unreadable', `cannot update ${configPath}: it ${problem}. Nothing was changed.`)
    this.name = 'ConfigUnreadableError'
  }
}

/** A change to config.yaml that would make a setting or a store entry unusable. Nothing was written. */
export class ConfigInvalidError extends PlurError {
  constructor(configPath: string, readonly issues: ConfigIssue[]) {
    super('config_invalid', `refusing to write ${configPath}: the change would leave ${issues.map(i => `${i.key} unusable (${i.reason})`).join('; ')}. Nothing was changed.`)
    this.name = 'ConfigInvalidError'
  }
}

export interface ConfigUpdate {
  /** The config after the update, as {@link loadConfig} would return it. */
  config: PlurConfig
  issues: ConfigIssue[]
  /** False when `mutate` returned `false`: nothing was written. */
  wrote: boolean
  /** The file's text before, `null` when there was no file. */
  before: string | null
  /** The file's text now. */
  after: string | null
}

export interface ConfigUpdateOptions {
  /** Called under the lock, after the file is written. */
  onWrite?: (before: string | null, after: string) => void
  /**
   * The text to write, for an edit that keeps the file's own layout and
   * comments. It has to parse back to exactly the mutated document (see
   * {@link updateConfigFile}). Not called when there was no file.
   */
  render?: (before: string, doc: Record<string, unknown>) => string
}

const issueSignature = (i: ConfigIssue): string => `${i.key.replace(/\[\d+\]/g, '[]')}\0${i.reason}`

/**
 * The one way config.yaml is changed. Under the config lock: read the file
 * again from disk, apply `mutate` to the raw document, check the result, and
 * replace the file atomically and owner-only ({@link writeConfigFile}).
 *
 * - `mutate` gets the raw document, not the parsed config, so keys and blocks
 *   it does not touch are written back as they were, including ones this
 *   version does not know. Returning `false` means no change: nothing is written.
 * - A file that exists but cannot be read or parsed is never written over
 *   ({@link ConfigUnreadableError}); only a missing file starts from empty.
 * - A change that would make a block, a setting or a store entry unusable is
 *   refused ({@link ConfigInvalidError}). What was already unusable in the
 *   file does not block a change elsewhere.
 * - Text from `opts.render` that does not read back as the mutated document
 *   is refused the same way.
 * - If `mutate` throws, or the update is refused, the file is untouched; a
 *   write that dies before the rename leaves the previous complete file.
 *
 * The lock is taken here and nowhere else, so every writer re-reads under it
 * and none writes back what it held in memory.
 */
export function updateConfigFile(
  configPath: string,
  mutate: (doc: Record<string, unknown>) => boolean | void,
  opts?: ConfigUpdateOptions,
): ConfigUpdate {
  return withLock(configPath, () => {
    const d = readConfigDocument(configPath)
    if (d.status === 'unreadable') throw new ConfigUnreadableError(configPath, d.problem, d.code)
    const doc = d.doc
    const before = parseDocument(doc)
    if (mutate(doc) === false) {
      return { config: resolveStoreTokens(before.config), issues: before.issues, wrote: false, before: d.text, after: d.text }
    }
    const after = parseDocument(doc)
    const known = new Map<string, number>()
    for (const i of before.issues) known.set(issueSignature(i), (known.get(issueSignature(i)) ?? 0) + 1)
    const introduced = after.issues.filter((i) => {
      if (after.soft.has(i)) return false
      const left = known.get(issueSignature(i)) ?? 0
      if (left > 0) { known.set(issueSignature(i), left - 1); return false }
      return true
    })
    if (introduced.length) throw new ConfigInvalidError(configPath, introduced)
    let text: string
    if (opts?.render && d.text !== null) {
      text = opts.render(d.text, doc)
      let reread: unknown
      try { reread = yaml.load(text) ?? {} } catch { reread = undefined }
      if (!isDeepStrictEqual(reread, doc)) {
        throw new Error(`refusing to write ${configPath}: the edited text does not read back as the intended change. Nothing was changed.`)
      }
    } else {
      text = yaml.dump(doc, { lineWidth: 120, noRefs: true })
    }
    writeConfigFile(configPath, text)
    opts?.onWrite?.(d.text, text)
    return { config: resolveStoreTokens(after.config), issues: after.issues, wrote: true, before: d.text, after: text }
  })
}

/**
 * The config for a config.yaml that cannot be read as a whole. No store is
 * loaded, and automatic scope routing is off: the file that said where saves
 * may go, and whether routing was wanted, cannot be consulted. The owner's
 * pin policy is kept (0.24 audit, finding 5): an error elsewhere in the file
 * must never relax `pinning.agents` to the `allow` default.
 */
function fallbackConfig(pinning: PlurConfig['pinning'] | undefined): PlurConfig {
  const base = { ...PlurConfigSchema.parse({}), auto_route_scope: false }
  return pinning ? { ...base, pinning } : base
}

const FAIL_SAFE_PINNING = FAIL_SAFE_BLOCKS.pinning!.value as PlurConfig['pinning']

/**
 * The owner's `pinning` section from a document whose other keys may be
 * invalid: parsed alone (an invalid `agents` value already fails safe to
 * `request`); a section that cannot be read at all is `request`; no section
 * is undefined (the `allow` default stands).
 */
function readablePinning(raw: unknown): PlurConfig['pinning'] | undefined {
  if (!raw || typeof raw !== 'object' || !('pinning' in raw)) return undefined
  const parsed = BLOCKS.pinning!.safeParse((raw as { pinning: unknown }).pinning)
  return parsed.success && parsed.data !== undefined ? parsed.data as PlurConfig['pinning'] : FAIL_SAFE_PINNING
}

/**
 * The owner's `pinning` section from YAML that does not parse as a whole:
 * the top-level `pinning:` block (the key line and its indented lines) is
 * parsed on its own. A file that never mentions pinning keeps the default;
 * one that mentions it in a form that cannot be read back is `request`.
 */
function pinningFromBrokenYaml(text: string): PlurConfig['pinning'] | undefined {
  if (!/\bpinning\b/.test(text)) return undefined
  const blocks = [...text.matchAll(/^pinning[ \t]*:.*(?:\r?\n(?:[ \t]+.*|[ \t]*))*/gm)]
  if (blocks.length !== 1) return FAIL_SAFE_PINNING
  try {
    return readablePinning(yaml.load(blocks[0]![0])) ?? FAIL_SAFE_PINNING
  } catch {
    return FAIL_SAFE_PINNING
  }
}

/**
 * The token a `token_env` reference names: the variable's value, trimmed,
 * or undefined when it is unset or blank.
 */
export function tokenFromEnv(name: string | undefined, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (!name) return undefined
  const v = (env[name] ?? '').trim()
  return v ? v : undefined
}

/**
 * Fill each remote store's `token` from its `token_env` variable, when the
 * file names one and carries no token of its own. In memory only:
 * {@link storeEntryForDisk} keeps the resolved value out of every write-back.
 */
const warnedUnsetTokenEnv = new Set<string>()

function resolveStoreTokens(config: PlurConfig): PlurConfig {
  if (!config.stores?.some(s => s.token_env && !s.token)) return config
  return {
    ...config,
    stores: config.stores.map((s) => {
      if (!s.token_env || s.token) return s
      const token = tokenFromEnv(s.token_env)
      if (!token) {
        // Warn once per process and store, not on every config reload.
        const once = `${s.scope}\0${s.token_env}`
        if (warnedUnsetTokenEnv.has(once)) return s
        warnedUnsetTokenEnv.add(once)
        logger.warning(`[plur:config] store "${s.scope}" (${s.url ? safeOrigin(s.url) : s.path}): token_env ${s.token_env} is unset or empty — the store has no token`)
        return s
      }
      return { ...s, token }
    }),
  }
}

/**
 * A store entry as it is written to config.yaml. An entry that names
 * `token_env` keeps the reference and drops a `token` equal to the variable's
 * value — the value it was resolved to at load — so no write-back of the
 * stores list stores the secret. A token that differs from the variable (one
 * the user wrote into the file) is kept as written. Keys left `undefined` by a
 * caller (a rotation that clears `token_env`) are removed.
 */
export function storeEntryForDisk<T extends Record<string, unknown>>(entry: T): T {
  const out: Record<string, unknown> = { ...entry }
  for (const k of ['token', 'token_env']) if (out[k] === undefined) delete out[k]
  // Remove the in-memory expansion marker so it never reaches disk.
  delete out[EXPANDED_FROM]
  const name = typeof out.token_env === 'string' ? out.token_env : undefined
  if (name && typeof out.token === 'string' && out.token === tokenFromEnv(name)) delete out.token
  return out as T
}

/**
 * What config.yaml looked like on disk: its modification time, size and
 * inode, or '' when it is missing or unreadable. Modification time alone misses a
 * rewrite that lands on the same timestamp as the last load.
 */
export function configFileStamp(path: string): string {
  try {
    const st = statSync(path)
    return `${st.mtimeMs}:${st.size}:${st.ino}`
  } catch { return '' }
}
