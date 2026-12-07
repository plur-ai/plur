/**
 * An installed extension on disk: every file of it, hashed, and what its
 * package.json declares. Nothing here imports or runs any of its code.
 */
import { createHash } from 'crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { extensionNameProblem } from './names.js'
import { extensionsDir } from './records.js'
import { policesOf, switchedOff, type Polices } from './policy-fallback.js'
import type { PolicyHook } from './types.js'

/** Everything is hashed at every start, so an installed extension has a size limit. */
export const PACKAGE_LIMITS = { files: 10_000, bytes: 64 * 1024 * 1024 }

/** The file PLUR imports: it re-exports the package's default export. */
export const ENTRY_FILE = 'plur-entry.mjs'

const NOFOLLOW = constants.O_NOFOLLOW ?? 0

/** The folder that holds one installed extension: its package and every dependency. */
export function packageDir(root: string, name: string): string {
  const problem = extensionNameProblem(name)
  if (problem) throw new Error(`[plur] ${problem}`)
  return join(extensionsDir(root), '.packages', name)
}

export const sha256 = (bytes: Uint8Array | string): string => createHash('sha256').update(bytes).digest('hex')

/** Read a plain file without following a link. */
export function readPlainFile(path: string): Buffer {
  const fd = openSync(path, constants.O_RDONLY | NOFOLLOW)
  try {
    if (!fstatSync(fd).isFile()) throw new Error(`${path} is not a plain file`)
    return readFileSync(fd)
  } finally {
    closeSync(fd)
  }
}

export interface PackageTree {
  /** One hash over the path and content of every file. */
  hash: string
  /** The SHA-256 of each file, by its path with `/` separators. */
  files: ReadonlyMap<string, string>
}

/**
 * Hash every file under `dir`. A symbolic link, or anything else that is not a
 * plain file or folder, is refused: what it points at is outside the hash.
 */
export function hashPackageTree(dir: string): PackageTree {
  const files = new Map<string, string>()
  let bytes = 0
  const walk = (at: string, rel: string): void => {
    if (!lstatSync(at).isDirectory()) throw new Error(`${at} is not a plain folder`)
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      const path = join(at, entry.name)
      const name = rel ? `${rel}/${entry.name}` : entry.name
      if (entry.isDirectory()) { walk(path, name); continue }
      if (!entry.isFile()) throw new Error(`it contains ${JSON.stringify(name)}, which is a link or a special file`)
      const content = readPlainFile(path)
      bytes += content.length
      files.set(name, sha256(content))
      if (files.size > PACKAGE_LIMITS.files || bytes > PACKAGE_LIMITS.bytes) {
        throw new Error(`with its dependencies it is over the limit of ${PACKAGE_LIMITS.files} files or ${PACKAGE_LIMITS.bytes / 1024 / 1024} MB`)
      }
    }
  }
  walk(dir, '')
  const names = [...files.keys()].sort()
  return { hash: `sha256:${sha256(JSON.stringify(names.map(n => [n, files.get(n)])))}`, files }
}

/** What an extension can declare it uses, as the approval shows it. */
export const PERMISSIONS = {
  'memory-text': 'reads the text of your memories, saves and questions',
  'write-memories': 'saves and changes memories',
  'model-calls': 'sends text to an AI model',
  network: 'uses the network',
  'local-records': 'keeps its own records on this machine',
  operations: 'adds operations your agent can call',
  sources: 'connects outside sources of memory',
} as const
export type ExtensionPermission = keyof typeof PERMISSIONS

const HOOKS = ['beforeWrite', 'afterWrite', 'beforeServe', 'rank', 'filterServed', 'afterServe', 'outcome', 'sessionStart', 'sessionEnd']
/** The hooks that are handed the text of a memory, a save or a question. */
const TEXT_HOOKS = ['beforeWrite', 'afterWrite', 'beforeServe', 'filterServed', 'afterServe', 'sessionStart', 'sessionEnd']

/** What an installed extension says about itself in package.json. */
export interface ExtensionManifest {
  name: string
  package: string
  version: string
  /** What the owner asked to install. */
  source: string
  /** Where npm got it, when npm recorded that. */
  resolved?: string
  permissions: ExtensionPermission[]
  hooks: string[]
  polices: Polices
  /** Its declared hooks that can stop a save or a search. */
  policyHooks: PolicyHook[]
  /** Which of those start active when it is added. Absent: all. */
  defaultPolicies?: PolicyHook[]
  needsLocalRecords: boolean
}

type Json = Record<string, unknown>
const object = (v: unknown): Json => (v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Json : {})
const PACKAGE_NAME = /^(?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/
const VERSION = /^[0-9A-Za-z.+-]{1,64}$/

/**
 * Read the declaration, `plur.extension` in the package's own package.json:
 * `{ name, permissions, hooks, beforeServeMode, defaultPolicies,
 * needsLocalRecords }`. `name`
 * may be left out when the package name itself is usable. Throws, in plain
 * words, when it is not usable. With `tree`, what is read has to be the bytes
 * that were hashed.
 */
export function readExtensionManifest(dir: string, tree?: PackageTree): ExtensionManifest {
  const json = (rel: string): Json => {
    const bytes = readPlainFile(join(dir, ...rel.split('/')))
    if (tree && tree.files.get(rel) !== sha256(bytes)) throw new Error(`${rel} changed while it was being read`)
    return object(JSON.parse(bytes.toString('utf8')))
  }
  const own = object(json('package.json').plur)
  const pkg = own.package
  if (typeof pkg !== 'string' || !PACKAGE_NAME.test(pkg)) throw new Error('it was not installed by plur extensions add')
  const meta = json(`node_modules/${pkg}/package.json`)
  const declared = object(object(meta.plur).extension)
  const name = declared.name ?? pkg
  const problem = extensionNameProblem(name)
  if (problem) throw new Error(`${problem} (set plur.extension.name in its package.json)`)
  if (typeof meta.version !== 'string' || !VERSION.test(meta.version)) throw new Error('its package.json has no usable version')
  const list = (key: 'permissions' | 'hooks' | 'defaultPolicies', allowed: readonly string[]): string[] => {
    const value = declared[key] ?? []
    if (!Array.isArray(value)) throw new Error(`plur.extension.${key} in its package.json is not a list`)
    const unknown = value.find(v => !allowed.includes(v as string))
    if (unknown !== undefined) throw new Error(`plur.extension.${key} in its package.json lists ${JSON.stringify(unknown)}, ${key === 'defaultPolicies' ? 'which is not one of its policy hooks' : 'which this PLUR does not know'}`)
    return [...new Set(value as string[])]
  }
  const hooks = list('hooks', HOOKS)
  // A hook that an empty `policies` list would switch off is a policy.
  const policyHooks = hooks.filter(h => switchedOff(h, declared.beforeServeMode, [])) as PolicyHook[]
  const permissions = new Set(list('permissions', Object.keys(PERMISSIONS)) as ExtensionPermission[])
  // Said for it when it forgot to: these follow from what it registers.
  if (hooks.some(h => TEXT_HOOKS.includes(h))) permissions.add('memory-text')
  if (declared.needsLocalRecords === true) permissions.add('local-records')
  return {
    name: name as string,
    package: pkg,
    version: meta.version,
    source: typeof own.source === 'string' ? own.source : pkg,
    ...(typeof own.resolved === 'string' ? { resolved: own.resolved } : {}),
    permissions: (Object.keys(PERMISSIONS) as ExtensionPermission[]).filter(p => permissions.has(p)),
    hooks,
    polices: policesOf(hooks, declared.beforeServeMode),
    policyHooks,
    ...(declared.defaultPolicies !== undefined ? { defaultPolicies: list('defaultPolicies', policyHooks) as PolicyHook[] } : {}),
    needsLocalRecords: declared.needsLocalRecords === true,
  }
}

