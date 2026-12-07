/**
 * The owner's changes to extensions, for `plur extensions`. Each works on
 * files alone and imports nothing, so an extension that hangs or throws can
 * still be switched off or removed. The command line asks the owner first;
 * no MCP tool calls these.
 */
import { lstatSync, realpathSync, rmSync } from 'fs'
import { join } from 'path'
import { readConfig, readConfigDocument, updateConfigFile } from '../config.js'
import { dropApproval, readApprovals, recordApproval, type ExtensionApproval } from './approvals.js'
import { extensionsDir } from './records.js'
import { assertExtensionName } from './names.js'
import type { PolicyHook } from './types.js'
import { hashPackageTree, packageDir, readExtensionManifest, type ExtensionManifest } from './package-tree.js'

/** What the owner is asked to approve: the installed files as they are now. */
export interface ApprovalRequest {
  manifest: ExtensionManifest
  hash: string
  files: number
  /** The policy hooks the owner's config entry keeps active. Absent: all it declares. */
  policies?: readonly PolicyHook[]
  /** The approval on record, if any: what is new is told from it. */
  previous?: ExtensionApproval
}

export function approvalRequest(root: string, name: string): ApprovalRequest {
  const dir = packageDir(root, name)
  if (!lstatSync(dir, { throwIfNoEntry: false })) throw new Error(`Extension "${name}" is not installed. Run: plur extensions add <package>`)
  let request: ApprovalRequest
  try {
    const tree = hashPackageTree(dir)
    request = { manifest: readExtensionManifest(dir, tree), hash: tree.hash, files: tree.files.size }
    if (request.manifest.name !== name) throw new Error(`the installed package calls itself "${request.manifest.name}"`)
  } catch (err) {
    throw new Error(`Extension "${name}" cannot be approved: ${(err as Error).message}`)
  }
  const read = readApprovals(root)
  if (read.status === 'unusable') throw new Error(`Extension "${name}" cannot be approved: ${read.problem}`)
  const previous = read.approvals.find(a => a.name === name)
  const policies = readConfig(join(root, 'config.yaml')).config.extensions?.find(e => e.name === name)?.policies
  return { ...request, ...(policies ? { policies } : {}), ...(previous ? { previous } : {}) }
}

/** Record the owner's yes to exactly what `request` showed, not to what is installed by now. */
export function approveExtension(root: string, request: ApprovalRequest, now: Date): void {
  const { name, package: pkg, version, source, permissions, hooks, polices } = request.manifest
  recordApproval(root, { name, package: pkg, version, source, hash: request.hash, permissions, hooks, polices, home: realpathSync(root), approved_at: now.toISOString() })
}

type RawEntry = { name?: unknown; enabled?: unknown }
const rawEntries = (doc: Record<string, unknown>): RawEntry[] =>
  Array.isArray(doc.extensions) ? (doc.extensions as unknown[]).filter((e): e is RawEntry => e !== null && typeof e === 'object') : []

/** List an installed extension in config.yaml, with the policies it starts with. An entry already there keeps its settings. */
export function configureExtension(root: string, name: string, policies?: readonly PolicyHook[]): void {
  assertExtensionName(name)
  updateConfigFile(join(root, 'config.yaml'), doc => {
    if (rawEntries(doc).some(e => e.name === name)) return false
    doc.extensions = [...(Array.isArray(doc.extensions) ? doc.extensions as unknown[] : []), { name, ...(policies ? { policies: [...policies] } : {}) }]
  })
}

/** Switch an extension on or off in config.yaml. False when it is not listed there. */
export function setExtensionEnabled(root: string, name: string, enabled: boolean): boolean {
  let found = false
  updateConfigFile(join(root, 'config.yaml'), doc => {
    for (const entry of rawEntries(doc)) {
      if (entry.name !== name) continue
      found = true
      if (enabled) delete entry.enabled
      else entry.enabled = false
    }
    return found
  })
  return found
}

/**
 * Take an extension out: its config entry, its approval and its installed
 * files. Its records and its slots on memories stay, unused, until a purge.
 */
export function removeExtension(root: string, name: string): boolean {
  assertExtensionName(name)
  let found = false
  updateConfigFile(join(root, 'config.yaml'), doc => {
    if (!rawEntries(doc).some(e => e.name === name)) return false
    found = true
    const rest = (doc.extensions as unknown[]).filter(e => (e as RawEntry | null)?.name !== name)
    if (rest.length > 0) doc.extensions = rest
    else delete doc.extensions
  })
  const read = readApprovals(root)
  if (read.status === 'ok' && read.approvals.some(a => a.name === name)) { dropApproval(root, name); found = true }
  const dir = packageDir(root, name)
  if (lstatSync(dir, { throwIfNoEntry: false })) { rmSync(dir, { recursive: true, force: true }); found = true }
  return found
}

/** Is it still listed, approved or installed? Then it is removed before its data is purged. */
export function extensionInUse(root: string, name: string): boolean {
  const read = readApprovals(root)
  const config = readConfigDocument(join(root, 'config.yaml'))
  if (config.status === 'unreadable') throw new Error(`config.yaml ${config.problem}, so it does not say whether ${name} is in use.`)
  return rawEntries(config.doc).some(e => e.name === name) || lstatSync(packageDir(root, name), { throwIfNoEntry: false }) !== undefined
    || (read.status === 'ok' && read.approvals.some(a => a.name === name))
}

/** The folder of an extension's records. */
export function recordsFolder(root: string, name: string): string {
  assertExtensionName(name)
  return join(extensionsDir(root), name)
}

/** Delete an extension's records. A link in place of the folder is removed, not followed. */
export function purgeRecords(root: string, name: string): void {
  if (lstatSync(extensionsDir(root), { throwIfNoEntry: false })?.isDirectory()) rmSync(recordsFolder(root, name), { recursive: true, force: true })
}

