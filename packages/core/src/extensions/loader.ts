/**
 * Extensions from config.yaml: which are configured,
 * whether each may run, and importing those that may.
 *
 * The list comes from the `extensions` block of `<PLUR home>/config.yaml` and
 * from nowhere else; a `.plur.yaml` has no such block.
 */
import { lstatSync, realpathSync } from 'fs'
import { join } from 'path'
import { readConfig } from '../config.js'
import { DEADLINE_MISSED, withDeadline } from '../deadline.js'
import { provenanceMode } from '../provenance-store.js'
import { readApprovals, type ExtensionApproval } from './approvals.js'
import { importApproved } from './module-loader.js'
import { hashPackageTree, packageDir, readExtensionManifest, type ExtensionManifest, type PackageTree } from './package-tree.js'
import { policesOf, policyStandIn, registeredHooks, type Polices } from './policy-fallback.js'
import type { ExtensionRegistration, PlurExtension, PolicyHook } from './types.js'
import type { ConfiguredExtension } from '../schemas/config.js'

/** Set to `off` (or `0`, `false`, `no`, `none`), PLUR runs with no extensions at all, whoever asked for them. */
export const EXTENSIONS_ENV = 'PLUR_EXTENSIONS'

export function extensionsSwitchedOff(env: NodeJS.ProcessEnv = process.env): boolean {
  return /^(?:off|0|false|no|none)$/i.test((env[EXTENSIONS_ENV] ?? '').trim())
}

/**
 * - `approved`: may run.
 * - `disabled`: switched off by the owner.
 * - `not-approved`: never approved.
 * - `changed`: approved, and the installed files are not the approved ones.
 * - `unusable`: not installed, or the installed files cannot be used.
 * - `approvals-unusable`: the approvals file does not count.
 * - `config-unusable`: approved, and config.yaml no longer says whether it is wanted.
 */
export type ExtensionState = 'approved' | 'disabled' | 'not-approved' | 'changed' | 'unusable' | 'approvals-unusable' | 'config-unusable'

export interface ExtensionInspection {
  name: string
  state: ExtensionState
  /** Why it may not run, in plain words. */
  reason?: string
  entry?: ConfiguredExtension
  manifest?: ExtensionManifest
  tree?: PackageTree
  approval?: ExtensionApproval
}

/**
 * Look at every configured extension. Reads and hashes files; imports nothing,
 * so it also works for an extension that hangs or throws when it loads.
 */
export function inspectExtensions(root: string): ExtensionInspection[] {
  const { config, issues, status } = readConfig(join(root, 'config.yaml'))
  const entries = config.extensions ?? []
  const listUnusable = status === 'unreadable' || issues.some(i => /^extensions\b/.test(i.key))
  if (entries.length === 0 && !listUnusable) return []
  const read = readApprovals(root)
  const approvals = read.status === 'ok' ? read.approvals : []
  const home = realpathSync(root)

  const out = entries.map((entry): ExtensionInspection => {
    const { name } = entry
    const seen: ExtensionInspection = { name, state: 'disabled', entry }
    const approval = approvals.find(a => a.name === name)
    if (approval) seen.approval = approval
    if (entry.enabled === false) return { ...seen, reason: 'switched off' }
    const dir = packageDir(root, name)
    if (!lstatSync(dir, { throwIfNoEntry: false })) return { ...seen, state: 'unusable', reason: 'it is not installed' }
    try {
      seen.tree = hashPackageTree(dir)
      seen.manifest = readExtensionManifest(dir, seen.tree)
      if (seen.manifest.name !== name) throw new Error(`the installed package calls itself "${seen.manifest.name}"`)
    } catch (err) {
      return { ...seen, state: 'unusable', reason: (err as Error).message }
    }
    if (read.status === 'unusable') return { ...seen, state: 'approvals-unusable', reason: read.problem }
    if (!approval) return { ...seen, state: 'not-approved', reason: 'you have not approved it' }
    if (approval.home !== home) return { ...seen, state: 'changed', reason: 'it was approved for another PLUR home' }
    if (approval.version !== seen.manifest.version || approval.hash !== seen.tree.hash) {
      return { ...seen, state: 'changed', reason: 'its files changed since you approved it' }
    }
    return { ...seen, state: 'approved' }
  })
  if (listUnusable) {
    for (const approval of approvals) {
      if (out.some(e => e.name === approval.name)) continue
      out.push({ name: approval.name, state: 'config-unusable', reason: 'the extensions in config.yaml cannot be read', approval })
    }
  }
  return out
}

/** What a configured extension would police: as approved, or, when the approvals file does not count, as it declares. */
function policedBy(e: ExtensionInspection): Polices {
  const none = { write: false, serve: false }
  if (e.state === 'disabled' || e.state === 'not-approved') return none
  const polices = e.approval?.polices ?? (e.state === 'approvals-unusable' ? e.manifest!.polices : none)
  const active = e.entry?.policies
  if (!active) return polices
  return { write: polices.write && active.includes('beforeWrite'), serve: polices.serve && (active.includes('filterServed') || active.includes('beforeServe')) }
}

/** Refuse an extension whose code is not what its package declared, since the approval showed the declaration. */
function checkAgainstManifest(value: unknown, manifest: ExtensionManifest): PlurExtension {
  const extension = value as PlurExtension | null | undefined
  if (extension === null || typeof extension !== 'object') throw new Error('its default export is not an extension')
  if (extension.apiVersion !== 1) throw new Error(`it declares apiVersion ${JSON.stringify(extension.apiVersion)}; this PLUR runs apiVersion 1`)
  if (extension.name !== manifest.name) throw new Error(`its code calls itself ${JSON.stringify(extension.name)}, not "${manifest.name}"`)
  if (extension.version !== manifest.version) throw new Error(`its code says version ${JSON.stringify(extension.version)}, its package ${manifest.version}`)
  const hooks = registeredHooks(extension)
  const undeclared = hooks.filter(h => !manifest.hooks.includes(h))
  if (undeclared.length) throw new Error(`it registers ${undeclared.join(', ')}, which plur.extension.hooks in its package.json does not list`)
  if (policesOf(hooks, extension.beforeServeMode).serve && !manifest.polices.serve) throw new Error('it registers a policy beforeServe, which its package.json does not declare')
  if (extension.needsLocalRecords === true && !manifest.needsLocalRecords) throw new Error('it needs local records, which its package.json does not declare')
  return extension
}

export interface LoadedExtensions {
  registrations: ExtensionRegistration[]
  /** One plain line for each configured extension that does not run and was not switched off. */
  problems: string[]
}

/** What this process imported, by folder and hash: an import is done once, and a failed one stays failed. */
const imports = new Map<string, { hash: string; extension: Promise<unknown> }>()

/** Approval record supplied by a host that tracks approvals outside `extensions-approved.yaml`. */
export interface ApprovedExtensionTarget {
  hash: string
  manifest: ExtensionManifest
}

/** Optional runtime settings for {@link loadApprovedExtension}. */
export interface LoadApprovedExtensionOptions {
  timeoutMs?: number
  options?: Record<string, unknown>
  policies?: readonly PolicyHook[]
  llm_calls_per_day?: number
  rank_cap?: number
  before_write_timeout_ms?: number
}

const DEFAULT_LOAD_TIMEOUT_MS = 10_000

function verifyApprovedTree(dir: string, approval: ApprovedExtensionTarget): PackageTree {
  if (!lstatSync(dir, { throwIfNoEntry: false })) {
    throw new Error(`extension "${approval.manifest.name}" is not installed at ${dir}`)
  }
  const tree = hashPackageTree(dir)
  if (tree.hash !== approval.hash) {
    throw new Error(`extension "${approval.manifest.name}" files changed since approval (expected ${approval.hash}, found ${tree.hash})`)
  }
  const onDisk = readExtensionManifest(dir, tree)
  if (onDisk.name !== approval.manifest.name || onDisk.version !== approval.manifest.version) {
    throw new Error(
      `extension manifest on disk (${onDisk.name}@${onDisk.version}) does not match the approved manifest (${approval.manifest.name}@${approval.manifest.version})`,
    )
  }
  return tree
}

function buildRegistration(
  extension: PlurExtension,
  permissions: ExtensionManifest['permissions'],
  options: LoadApprovedExtensionOptions,
): ExtensionRegistration {
  const reg: ExtensionRegistration = { extension, permissions }
  if (options.llm_calls_per_day !== undefined) reg.llm_calls_per_day = options.llm_calls_per_day
  if (options.policies) reg.policies = options.policies
  if (options.options) reg.options = options.options
  if (options.rank_cap !== undefined) reg.rank_cap = options.rank_cap
  if (options.before_write_timeout_ms !== undefined) reg.before_write_timeout_ms = options.before_write_timeout_ms
  return reg
}

/**
 * Load one approved extension package from `dir` using the same per-file
 * guarded module loader and manifest verification that core uses for
 * `config.yaml` extensions (#2045).
 */
export async function loadApprovedExtension(
  dir: string,
  approval: ApprovedExtensionTarget,
  options: LoadApprovedExtensionOptions = {},
): Promise<ExtensionRegistration> {
  const tree = verifyApprovedTree(dir, approval)
  const key = realpathSync(dir)
  let started = imports.get(key)
  if (!started) {
    started = { hash: tree.hash, extension: importApproved(key, tree) }
    started.extension.catch(() => {})
    imports.set(key, started)
  }
  if (started.hash !== tree.hash) {
    throw new Error('another version of this extension was already loaded in this process; restart to use this one')
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_LOAD_TIMEOUT_MS
  const value = await withDeadline(started.extension, Math.max(1, timeoutMs))
  if (value === DEADLINE_MISSED) {
    throw new Error(`extension "${approval.manifest.name}" did not load within ${timeoutMs} ms`)
  }
  return buildRegistration(checkAgainstManifest(value, approval.manifest), approval.manifest.permissions, options)
}

/**
 * Import every configured extension that may run. One that may not, or that
 * fails, is left out with a problem line; when it is an approved policy
 * extension its stand-in is registered instead ({@link policyStandIn}).
 */
export async function loadConfiguredExtensions(root: string, options: { remoteOnly: boolean; timeoutMs: number }): Promise<LoadedExtensions> {
  const out: LoadedExtensions = { registrations: [], problems: [] }
  const until = Date.now() + options.timeoutMs
  for (const seen of inspectExtensions(root)) {
    const { name, entry, manifest, tree } = seen
    if (seen.state === 'disabled') continue
    let why = seen.reason
    if (seen.state === 'approved' && options.remoteOnly && manifest!.needsLocalRecords) {
      why = 'it needs records on this machine, and this folder keeps nothing here'
    } else if (seen.state === 'approved') {
      try {
        const dir = packageDir(root, name)
        let started = imports.get(dir)
        if (!started) {
          started = { hash: tree!.hash, extension: importApproved(dir, tree!) }
          started.extension.catch(() => {})
          imports.set(dir, started)
        }
        if (started.hash !== tree!.hash) throw new Error('another version of it was already loaded in this process; restart to use this one')
        const value = await withDeadline(started.extension, Math.max(1, until - Date.now()))
        if (value === DEADLINE_MISSED) throw new Error(`it had not loaded ${options.timeoutMs} ms after loading began (all extensions share that time)`)
        out.registrations.push({
          extension: checkAgainstManifest(value, manifest!),
          permissions: manifest!.permissions,
          ...(entry!.llm_calls_per_day !== undefined ? { llm_calls_per_day: entry!.llm_calls_per_day } : {}),
          ...(entry!.policies ? { policies: entry!.policies } : {}),
          ...(entry!.options ? { options: entry!.options } : {}),
          ...(entry!.rank_cap !== undefined ? { rank_cap: entry!.rank_cap } : {}),
          ...(entry!.before_write_timeout_ms !== undefined ? { before_write_timeout_ms: entry!.before_write_timeout_ms } : {}),
        })
        continue
      } catch (err) {
        why = err instanceof Error ? err.message : String(err)
      }
    }
    const standIn = policyStandIn({ name, version: manifest?.version ?? seen.approval?.version ?? '0', polices: policedBy(seen), changed: seen.state === 'changed' }, why ?? 'it cannot run')
    if (standIn) out.registrations.push({ extension: standIn })
    const next = seen.state === 'not-approved' || seen.state === 'changed' ? `Review it in a terminal: plur extensions approve ${name}`
      : `Switch it off in a terminal: plur extensions disable ${name}`
    out.problems.push(`extension "${name}" is not running: ${why}.${standIn ? ' What it decides is refused until it runs or is switched off.' : ''} ${next}`)
  }
  return out
}

const PROVENANCE_EXTENSION = 'plur-provenance'

/** Why the per-save provenance records the owner asked for are not being written, and what to run; null when nothing is missing. Reads files only. */
export function perSaveRecordsProblem(root: string): string | null {
  if (provenanceMode(readConfig(join(root, 'config.yaml')).config) !== 'always') return null
  const found = inspectExtensions(root).find(e => e.name === PROVENANCE_EXTENSION)
  const why = !found || (found.state === 'unusable' && !found.manifest)
    ? `install it: plur extensions add ${PROVENANCE_EXTENSION}, then plur extensions approve ${PROVENANCE_EXTENSION}`
    : found.state === 'disabled' ? `switch it on: plur extensions enable ${PROVENANCE_EXTENSION}`
    : found.state === 'not-approved' || found.state === 'changed' ? `approve it: plur extensions approve ${PROVENANCE_EXTENSION}`
    : found.state !== 'approved' ? `it cannot run: ${found.reason}`
    : extensionsSwitchedOff() ? `${EXTENSIONS_ENV} switches every extension off here`
    : null
  return why && `config.yaml says provenance.generate: always, but no record is written when a memory is saved. Since 0.25.0 the ${PROVENANCE_EXTENSION} extension writes them; ${why}. Records already written are kept. If you no longer want them, set provenance.generate: never.`
}
