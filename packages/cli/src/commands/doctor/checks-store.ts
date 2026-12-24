import { existsSync, readFileSync } from 'fs'
import { join, resolve } from 'path'
import { spawnSync } from 'child_process'
import yaml from 'js-yaml'
import {
  classifyStoreDuplicates,
  computeContentHash,
  decodeJwtExpiry,
  detectPlurStorage,
  ENTERPRISE_SETUP_COMMAND,
  inspectExtensions,
  inspectStoreUpkeep,
  invalidOverhaulConfigKeys,
  isScopeWithin,
  legacyScopeEntries,
  loadConfig,
  loadEngrams,
  normalizeEndpointUrl,
  perSaveRecordsProblem,
  servedScopes,
  tokenEnvUnsetDetail,
  tokenEnvUnsetFix,
  tokenFromEnv,
  unregisteredPackDirs,
  type HeldServerClaims,
  type ServerStoreCheck,
} from '@plur-ai/core'
import { createPlur, type GlobalFlags } from '../../plur.js'
import { plurRoot } from '../../lib/folder-gate.js'
import { knownConfigFiles, readConfig, readPlurMcpEntry } from '../../mcp-config.js'
import { claudeCodePlurEntry, isClaudeSettingsFile } from './checks-install.js'
import type { DoctorReport, StoreProblem } from './types.js'

/**
 * Store, config, outbox, server, token-env, pin-overflow, upkeep, and
 * extension checks for `plur doctor`. All checks are read-only and fail-safe.
 */

const EXPIRY_WARN_MS = 7 * 86_400_000

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

function originOf(url: string): string {
  try { return new URL(url).origin } catch { return '<invalid url>' }
}

function isEnterpriseEntry(r: Record<string, unknown>): boolean {
  return typeof r.url === 'string' && Array.isArray(r.scopes) && isObj(r.enterprise)
}

export function quoted(scopes: string[]): string {
  return scopes.map(s => `"${s}"`).join(', ')
}

function readPathStoreRows(path: string): { rows: unknown[] } | { why: string } {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    return { why: code ? `could not be read (${code})` : 'could not be read' }
  }
  try {
    const doc = yaml.load(text) as { engrams?: unknown } | null
    if (doc !== null && doc !== undefined && typeof doc !== 'object') {
      return { why: 'is not a valid YAML mapping' }
    }
    return { rows: Array.isArray(doc?.engrams) ? doc.engrams : [] }
  } catch (err) {
    const e = err as { reason?: unknown; mark?: { line?: unknown } }
    const line = typeof e?.mark?.line === 'number' ? ` at line ${e.mark.line + 1}` : ''
    return { why: `is not valid YAML${line}` }
  }
}

/** Absent when the store is not a YAML file here, or the report could not be made. */
export function readUpkeep(flags: GlobalFlags): DoctorReport['upkeep'] {
  try {
    const root = plurRoot(flags)
    return { ...inspectStoreUpkeep(join(root, 'engrams.yaml'), join(root, 'config.yaml')), root }
  } catch {
    return undefined
  }
}

export function countStaleContentHashes(flags: GlobalFlags): number {
  try {
    const paths = detectPlurStorage(flags.path)
    const engrams = loadEngrams(paths.engrams)
    let count = 0
    for (const e of engrams) {
      if (!e.statement) continue
      const stored = (e as { content_hash?: string }).content_hash
      if (stored && stored !== computeContentHash(e.statement)) count++
    }
    return count
  } catch {
    return 0
  }
}

/**
 * Overhaul D3: pins that do not fit the pinned share. Local read only;
 * never throws — an unreadable report comes back as `error` (H15).
 */
export async function readPinOverflow(flags: GlobalFlags): Promise<{ pinOverflow: DoctorReport['pinOverflow']; error?: string }> {
  try {
    const plur = createPlur(flags, { readonly: true, autoDiscover: false })
    const r = await plur.pinFitReport()
    return {
      pinOverflow: {
        count: r.count,
        overflow_count: r.overflow_count,
        total_cost: r.total_cost,
        share: r.share,
        budget: r.budget,
        overflow_ids: r.entries.filter(e => !e.fits).map(e => e.id),
      },
    }
  } catch (err: unknown) {
    return { pinOverflow: null, error: (err as Error)?.message ?? String(err) }
  }
}

function askExtensions(flags: GlobalFlags): { extensions?: NonNullable<DoctorReport['extensions']>; problem?: string } {
  const cli = process.argv[1]
  if (!cli || !/[\\/](?:plur|index\.js)$/.test(cli)) return {}
  const r = spawnSync(
    process.execPath,
    [cli, 'extensions', 'doctor', '--json', ...(flags.path ? ['--path', flags.path] : [])],
    { encoding: 'utf8', timeout: 15_000, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 4_000_000 },
  )
  try { return JSON.parse(r.stdout) as { extensions: NonNullable<DoctorReport['extensions']> } } catch {
    return { problem: r.error ? 'its checks did not finish in 15 seconds' : 'its checks could not run' }
  }
}

export function checkExtensions(flags: GlobalFlags): DoctorReport['extensions'] {
  try {
    const found = inspectExtensions(plurRoot(flags)).map(e => ({
      name: e.name,
      state: e.state,
      ...(e.manifest ? { version: e.manifest.version } : {}),
      ...(e.reason ? { note: e.reason } : e.manifest?.needsLocalRecords ? { note: 'needs records on this machine, so it is not loaded in a remote-only folder' } : {}),
    }))
    if (found.length === 0) return undefined
    if (!found.some(e => e.state === 'approved')) return found
    const asked = askExtensions(flags)
    return found.map(e => {
      if (e.state !== 'approved') return e
      if (asked.problem) return { ...e, note: asked.problem }
      const a = asked.extensions?.find(x => x.name === e.name)
      return a ? { ...e, hooks: a.hooks, jobs: a.jobs, checks: a.checks, held: a.held, ...(a.receipt ? { receipt: a.receipt } : {}) } : e
    })
  } catch {
    return undefined
  }
}

export function checkPerSaveRecords(flags: GlobalFlags): string | null {
  try { return perSaveRecordsProblem(plurRoot(flags)) } catch { return null }
}

/** Quarantined memories and (with a server check) scopes without covers. */
export async function checkHeldBack(flags: GlobalFlags, skip: boolean): Promise<Pick<DoctorReport, 'quarantined' | 'scopesMissingCovers'>> {
  let plur: ReturnType<typeof createPlur> | undefined
  const out: Pick<DoctorReport, 'quarantined' | 'scopesMissingCovers'> = {}
  try {
    plur = createPlur(flags, { readonly: true, autoDiscover: false })
    if (!skip) {
      const missing = plur.scopesMissingCovers(await plur.discoverRemoteScopes({ timeoutMs: 5000 }))
      if (missing.length) out.scopesMissingCovers = missing
    }
    const held = await plur.quarantinedEngrams()
    if (held.length) {
      out.quarantined = {
        count: held.length,
        files: [...new Set(held.map(q => q.file))],
        sample: held.slice(0, 5).map(q => `${q.id ?? '(no id)'}: ${q.reason}`),
      }
    }
  } catch { /* reported by own check */ } finally { plur?.close() }
  return out
}

/** Classify the outbox. Local read only; never throws. */
export async function checkOutbox(flags: GlobalFlags): Promise<DoctorReport['outbox']> {
  try {
    // Discovery off: doctor only looks, never registers a project store or imports trust.yaml.
    const plur = createPlur(flags, { readonly: true, autoDiscover: false })
    const summary = await plur.outboxSummary()
    const claims_problem = summary.pending > 0 ? plur.outboxClaimsProblem() : undefined
    const file_problem = plur.outboxFileProblem()
    const elsewhere = await plur.queuedElsewhere()
    return {
      ok: summary.needs_action === 0 && !claims_problem && !file_problem,
      ...summary,
      ...(claims_problem ? { claims_problem } : {}),
      ...(file_problem ? { file_problem } : {}),
      ...(elsewhere.length > 0 ? { elsewhere } : {}),
    }
  } catch {
    return null
  }
}

export async function checkServers(flags: GlobalFlags): Promise<ServerStoreCheck[]> {
  let plur: ReturnType<typeof createPlur> | undefined
  try {
    plur = createPlur(flags, { readonly: true, autoDiscover: false })
    return await plur.checkServerStores()
  } catch {
    return [{ url: 'configuration', ok: false, checks: [{ name: 'reachable', result: 'could-not-check', detail: 'server diagnostics could not be completed' }] }]
  } finally { plur?.close() }
}

export function findIgnoredDuplicateStores(flags: GlobalFlags): DoctorReport['ignoredDuplicateStores'] {
  try {
    const root = plurRoot(flags)
    const stores = loadConfig(join(root, 'config.yaml')).stores ?? []
    return classifyStoreDuplicates(stores, join(root, 'engrams.yaml')).ignored.map(d => ({
      path: d.entry.path ?? '',
      scope: d.entry.scope,
      duplicateOf: d.duplicateOf,
      primary: d.primary,
    }))
  } catch {
    return []
  }
}

export function readRawStores(flags: GlobalFlags): unknown[] {
  try {
    const path = join(plurRoot(flags), 'config.yaml')
    if (!existsSync(path)) return []
    const stores = (yaml.load(readFileSync(path, 'utf8')) as { stores?: unknown } | null)?.stores
    return Array.isArray(stores) ? stores : []
  } catch {
    return []
  }
}

export function findLegacyScopeEntries(flags: GlobalFlags): DoctorReport['legacyScopeEntries'] {
  try {
    return legacyScopeEntries(readRawStores(flags))
  } catch {
    return []
  }
}

export function findHeldServerClaims(flags: GlobalFlags): HeldServerClaims[] {
  let plur: ReturnType<typeof createPlur> | undefined
  try {
    plur = createPlur(flags, { readonly: true, autoDiscover: false })
    return plur.heldServerClaims()
  } catch { return [] } finally { plur?.close() }
}

export function legacyScopeEntryLines(found: DoctorReport['legacyScopeEntries']): string[] {
  const lines: string[] = []
  for (const { server, scopes } of found) {
    const n = scopes.length
    lines.push(
      '',
      `⚠  config.yaml still holds ${n} entr${n === 1 ? 'y' : 'ies'} from an earlier setup for ${server}, beside its server entry:`,
      ...scopes.map(scope => `   - "${scope}"`),
      n === 1
        ? '   That scope is asked twice on every recall and save, once with an old sign-in token that fails when it expires.'
        : '   Each of these scopes is asked twice on every recall and save, once with an old sign-in token that fails when it expires.',
      `   Fix: run \`${ENTERPRISE_SETUP_COMMAND}\` again for that server. It moves their settings into the server entry and removes them, after a backup of config.yaml.`,
    )
  }
  return lines
}

/**
 * Store entries that look configured but do not work as written (#1968).
 */
export function findStoreProblems(rawStores: unknown[], opts: {
  legacy?: Array<{ server: string; scopes: string[] }>
  now?: number
  env?: NodeJS.ProcessEnv
  primaryPath?: string
} = {}): StoreProblem[] {
  const now = opts.now ?? Date.now()
  const env = opts.env ?? process.env
  const entries = rawStores.filter(isObj)
  const out: StoreProblem[] = []

  // 1. Duplicate server entries serving the same scope.
  const byEndpoint = new Map<string, Array<Record<string, unknown> & { url: string }>>()
  for (const e of entries) {
    if (typeof e.url !== 'string') continue
    const key = normalizeEndpointUrl(e.url)
    byEndpoint.set(key, [...(byEndpoint.get(key) ?? []), e as Record<string, unknown> & { url: string }])
  }
  const enterpriseAt = (key: string) => (byEndpoint.get(key) ?? []).some(isEnterpriseEntry)
  for (const [key, group] of byEndpoint) {
    if (group.length < 2) continue
    const server = originOf(group[0].url)
    const reported = new Set((opts.legacy ?? []).filter(l => l.server === server).flatMap(l => l.scopes))
    const count = new Map<string, number>()
    for (const e of group) for (const s of new Set(servedScopes(e))) count.set(s, (count.get(s) ?? 0) + 1)
    const scopes = [...count].filter(([s, n]) => n > 1 && !reported.has(s)).map(([s]) => s)
    if (!scopes.length) continue
    const n = group.filter(e => servedScopes(e).some(s => scopes.includes(s))).length
    const enterprise = enterpriseAt(key)
    out.push({
      kind: 'duplicate-server', server, scopes, entries: n,
      detail: `config.yaml has ${n} entries for ${server} that serve the same scope${scopes.length === 1 ? '' : 's'}: ${quoted(scopes)}. ` +
        'Each such scope is asked once per entry on every recall and save, and every request through an entry whose key stops working fails.',
      fix: enterprise
        ? 'Run the enterprise setup again for that server; it keeps one entry and moves the others\' settings into it, after a backup of config.yaml. Or keep one entry per scope by hand.'
        : 'Keep one entry per scope for this server in config.yaml (the one whose key works) and remove the others by hand, after a backup of config.yaml.',
      ...(enterprise ? { command: ENTERPRISE_SETUP_COMMAND } : {}),
    })
  }

  // 2. Keys that have expired or expire within 7 days.
  const keys = new Map<string, { server: string; key: string; scopes: string[]; token: string }>()
  for (const e of entries) {
    if (typeof e.url !== 'string') continue
    const token = typeof e.token === 'string' && e.token ? e.token
      : typeof e.token_env === 'string' ? tokenFromEnv(e.token_env, env) : undefined
    if (!token) continue
    const key = normalizeEndpointUrl(e.url)
    const id = `${key}\0${token}`
    const row = keys.get(id) ?? { server: originOf(e.url), key, scopes: [], token }
    for (const s of servedScopes(e)) if (!row.scopes.includes(s)) row.scopes.push(s)
    keys.set(id, row)
  }
  for (const { server, key, scopes, token } of keys.values()) {
    const exp = decodeJwtExpiry(token, now)
    if (!exp.expiresAt) continue
    const left = exp.expiresAt.getTime() - now
    if (!exp.expired && left > EXPIRY_WARN_MS) continue
    const on = exp.expiresAt.toISOString().slice(0, 10)
    const days = Math.max(0, Math.ceil(left / 86_400_000))
    const which = scopes.length ? ` (${quoted(scopes)})` : ''
    const enterprise = enterpriseAt(key)
    out.push({
      kind: exp.expired ? 'key-expired' : 'key-expiring', server, scopes, expiresAt: exp.expiresAt.toISOString(),
      detail: exp.expired
        ? `The key for ${server}${which} expired on ${on}. The server refuses every request made with it.`
        : `The key for ${server}${which} expires in ${days} day${days === 1 ? '' : 's'}, on ${on}. After that the server refuses every request made with it.`,
      fix: enterprise ? 'Sign in to that server again with the enterprise setup:' : 'Sign in to that server again:',
      command: enterprise ? ENTERPRISE_SETUP_COMMAND : `plur login ${server}`,
    })
  }

  // 3 & 4. Path stores: missing file, or memories whose scope the store does not admit.
  for (const e of entries) {
    if (typeof e.path !== 'string' || typeof e.url === 'string' || typeof e.scope !== 'string') continue
    const { path, scope } = e as { path: string; scope: string }
    if (!existsSync(path)) {
      out.push({
        kind: 'path-missing', scope, path,
        detail: `Store "${scope}" names a file that does not exist: ${path}. Nothing is recalled from it.`,
        fix: 'Correct the path in config.yaml, or remove the entry if the store is gone.',
      })
      continue
    }
    if (opts.primaryPath && resolve(path) === resolve(opts.primaryPath)) continue
    const loaded = readPathStoreRows(path)
    if ('why' in loaded) {
      out.push({
        kind: 'path-unreadable', scope, path,
        detail: `Store "${scope}" (${path}) could not be checked because the file ${loaded.why}.`,
        fix: `Check permissions and YAML syntax in ${path} so PLUR can verify its memories.`,
      })
      continue
    }
    const rows = loaded.rows
    const skipped = rows.filter(isObj).map(r => (typeof r.scope === 'string' ? r.scope : 'global'))
      .filter(s => s !== 'global' && !isScopeWithin(s, scope))
    if (!skipped.length) continue
    const memoryScopes = [...new Set(skipped)]
    const n = skipped.length
    out.push({
      kind: 'scope-mismatch', scope, path, memoryScopes, skipped: n,
      detail: `Store "${scope}" (${path}) holds ${n} memor${n === 1 ? 'y' : 'ies'} scoped ${quoted(memoryScopes.slice(0, 5))}${memoryScopes.length > 5 ? ', …' : ''}. ` +
        `From this file recall loads only memories within "${scope}" (and "global"), so ${n === 1 ? 'it is' : 'they are'} never recalled.`,
      fix: `If the file belongs to "${memoryScopes[0]}", set this entry's scope to "${memoryScopes[0]}" in config.yaml; otherwise rescope those memories to "${scope}".`,
    })
  }
  return out
}

export async function checkScopeStores(flags: GlobalFlags, rawStores: unknown[], skip: boolean): Promise<NonNullable<DoctorReport['remoteStores']>> {
  const perScope = rawStores.filter(isObj).filter(e => typeof e.url === 'string' && !isEnterpriseEntry(e)) as Array<Record<string, unknown> & { url: string }>
  if (!perScope.length) return []
  const endpoints = new Map<string, { server: string; scopes: string[] }>()
  for (const e of perScope) {
    const key = normalizeEndpointUrl(e.url)
    const row = endpoints.get(key) ?? { server: originOf(e.url), scopes: [] }
    for (const s of servedScopes(e)) if (!row.scopes.includes(s)) row.scopes.push(s)
    endpoints.set(key, row)
  }
  const unchecked = (detail: string, result: 'not-checked' | 'could-not-check') =>
    [...endpoints.values()].map(r => ({ ...r, result, detail }))
  if (skip) return unchecked('not checked (--no-handshake)', 'not-checked')
  let plur: ReturnType<typeof createPlur> | undefined
  try {
    plur = createPlur(flags, { readonly: true, autoDiscover: false })
    const health = await plur.checkRemoteHealth({ timeoutMs: 5000 })
    const rows: NonNullable<DoctorReport['remoteStores']> = []
    const seen = new Set<string>()
    for (const h of health) {
      const key = normalizeEndpointUrl(h.url)
      if (!endpoints.has(key)) continue
      seen.add(key)
      const row = { server: originOf(h.url), scopes: h.scopes }
      if (h.status === 'ok') rows.push({ ...row, result: 'ok', detail: 'key accepted' })
      else if (h.status === 'auth_expired') {
        rows.push({
          ...row,
          result: 'fail',
          detail: h.tokenEnvUnset
            ? `its key variable ${h.tokenEnvUnset} is unset`
            : typeof h.tokenExpiresInDays === 'number' && h.tokenExpiresInDays < 0 ? 'the key has expired' : 'the server refused the key',
        })
      } else if (h.misconfigured) rows.push({ ...row, result: 'fail', detail: h.reason ?? 'its address or key has to be changed in config.yaml' })
      else rows.push({ ...row, result: 'could-not-check', detail: 'the server could not be reached or did not answer in time' })
    }
    for (const [key, r] of endpoints) {
      if (!seen.has(key)) rows.push({ ...r, result: 'could-not-check', detail: 'the entry was not loaded, so it could not be checked' })
    }
    return rows
  } catch {
    return unchecked('the check could not be completed', 'could-not-check')
  } finally { plur?.close() }
}

export function readInvalidConfigKeys(flags: GlobalFlags): { keys: string[]; error?: string } {
  const root = plurRoot(flags)
  const path = join(root, 'config.yaml')
  try {
    if (!existsSync(path)) return { keys: [] }
    return { keys: invalidOverhaulConfigKeys(yaml.load(readFileSync(path, 'utf8'))) }
  } catch (err: unknown) {
    return { keys: [], error: `${path}: ${((err as Error)?.message ?? String(err)).split('\n')[0]}` }
  }
}

const INVALID_KEY_EFFECT: Record<string, string> = {
  'pinning.agents': '"request" applies, the safe fallback for an invalid value',
}

export function invalidConfigKeyLines(keys: string[], error?: string): string[] {
  const lines: string[] = []
  if (error) lines.push(`⚠  could not read config.yaml to check its values: ${error}`)
  if (keys.length === 0) return lines
  const effectOf = (k: string) =>
    INVALID_KEY_EFFECT[k] ?? (k.startsWith('pinning.') ? '"request" applies, the safe fallback for an unknown pinning key' : 'the default applies')
  const named = keys.map(k => `${k} (${effectOf(k)})`)
  lines.push(
    `⚠  config.yaml has ${keys.length} invalid or unknown key${keys.length === 1 ? '' : 's'}, ignored: ${named.join(', ')}`,
    '   Fix the value or remove the key; the rest of config.yaml is in effect.',
  )
  return lines
}

export function findSkippedProjectStores(flags: GlobalFlags): DoctorReport['skippedProjectStores'] {
  try {
    return createPlur(flags, { readonly: true, autoDiscover: false }).skippedProjectStores(process.cwd())
  } catch {
    return []
  }
}

function declaredPlurMcpEnvs(): Array<{ source: string; env: Record<string, string> }> {
  const out: Array<{ source: string; env: Record<string, string> }> = []
  try {
    const cc = claudeCodePlurEntry(process.cwd())
    const ccEntry = cc ? readPlurMcpEntry(cc.config) : null
    if (cc && ccEntry) out.push({ source: `Claude Code MCP entry (${cc.path})`, env: ccEntry.env ?? {} })
    for (const cf of knownConfigFiles()) {
      if (!cf.exists || cf.kind === 'cursor-hooks' || cf.kind === 'claude-user' || isClaudeSettingsFile(cf.path)) continue
      const e = readPlurMcpEntry(readConfig(cf.path))
      if (e && !out.some(o => o.source.endsWith(`(${cf.path})`))) out.push({ source: `${cf.label} MCP entry (${cf.path})`, env: e.env ?? {} })
    }
  } catch { /* unreadable config names no source */ }
  return out
}

export function findTokenEnv(flags: GlobalFlags): { unset: DoctorReport['tokenEnvUnset']; found: DoctorReport['tokenEnvFound'] } {
  const unset: DoctorReport['tokenEnvUnset'] = []
  const found: DoctorReport['tokenEnvFound'] = []
  try {
    const root = plurRoot(flags)
    const stores = loadConfig(join(root, 'config.yaml')).stores ?? []
    const entries = declaredPlurMcpEnvs()
    for (const s of stores) {
      if (!s.url || !s.token_env) continue
      const inShell = tokenFromEnv(s.token_env) !== undefined
      if (!inShell && s.token) continue
      const sources = entries.filter(e => tokenFromEnv(s.token_env, e.env) !== undefined).map(e => e.source)
      if (inShell || sources.length > 0) {
        found.push({ scope: s.scope, url: s.url, variable: s.token_env, inShell, sources: inShell ? ['this shell', ...sources] : sources })
      } else {
        unset.push({
          scope: s.scope, url: s.url, variable: s.token_env,
          detail: tokenEnvUnsetDetail(s.token_env, s.scope), fix: tokenEnvUnsetFix(s.url, s.token_env),
        })
      }
    }
  } catch { /* no config: nothing to report */ }
  return { unset, found }
}


/** Pack directories with no registry row, which are not loaded (#2093), and why none loads when the registry is unreadable. */
export function readUnregisteredPacks(flags: GlobalFlags): ReturnType<typeof unregisteredPackDirs> {
  try {
    return unregisteredPackDirs(join(plurRoot(flags), 'packs'))
  } catch (err: unknown) {
    return { dirs: [], registry_error: ((err as Error)?.message ?? String(err)).split('\n')[0] }
  }
}

export function unregisteredPackLines(state: ReturnType<typeof unregisteredPackDirs>): string[] {
  const lines: string[] = []
  if (state.registry_error) {
    lines.push(`✗ The pack registry cannot be read, so no pack is loaded: ${state.registry_error}`)
    lines.push('   Fix the file, or delete it and run `plur packs install <dir>` for each pack to rebuild it.')
  }
  if (state.dirs.length === 0) return lines
  lines.push(`⚠  ${state.dirs.length} pack folder(s) have no registry entry, so they are not loaded: copied in by hand, brought in by sync, or installed before the registry existed.`)
  lines.push('   Install the ones you want through the scope check:')
  for (const d of state.dirs) {
    lines.push(`   ${d.dir} ("${d.name}"): ${d.command}${d.global ? '   (or --scope <scope> in place of --accept-global)' : ''}`)
    // `--force` skips only the integrity check, so it is never offered without saying so.
    if (d.note) lines.push(`      ${d.dir} needs --force: ${d.note}.`)
  }
  return lines
}

/** The pack state passes doctor when the registry can be read; unregistered folders only warn (#2093). */
export function packChecksPass(state: ReturnType<typeof unregisteredPackDirs>): boolean {
  return !state.registry_error
}
