/**
 * Where the embedding library (@huggingface/transformers and its native
 * runtime) comes from. No PLUR package depends on it: `plur init` installs it
 * into `~/.plur/embedder` (the CLI does that; core makes no network call). A
 * copy the host application itself depends on is used first.
 *
 * Layout: `~/.plur/embedder/<version>/node_modules`, `current.json` naming the
 * version in use, and `models/`, the model cache, which outlives an upgrade.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { createRequire } from 'module'
import { homedir } from 'os'
import { dirname, join } from 'path'

const LIBRARY = '@huggingface/transformers'

/** `~/.plur/embedder`: per machine, like `~/.plur/bin`, whatever PLUR_PATH says. */
export function embedderHome(): string {
  return join(homedir(), '.plur', 'embedder')
}

/** The version `current.json` names, or null when nothing is installed. */
export function installedEmbedderVersion(home: string = embedderHome()): string | null {
  try {
    const { version } = JSON.parse(readFileSync(join(home, 'current.json'), 'utf8')) as { version?: unknown }
    return typeof version === 'string' && /^[0-9a-f]{12}$/.test(version) ? version : null
  } catch { return null }
}

/** The installed library's module file, or null. */
export function embedderEntry(home: string = embedderHome()): string | null {
  const version = installedEmbedderVersion(home)
  const file = version && join(home, version, 'node_modules', LIBRARY, 'dist', 'transformers.node.mjs')
  return file && existsSync(file) ? file : null
}

/** Does the native runtime beside `entry` have a build for this machine? */
export function hasNativeRuntime(entry: string): boolean {
  try {
    const dir = dirname(dirname(createRequire(entry).resolve('onnxruntime-node')))
    return ['napi-v6', 'napi-v3'].some(abi => existsSync(join(dir, 'bin', abi, process.platform, process.arch, 'onnxruntime_binding.node')))
  } catch { return false }
}

/**
 * Which library a load would use, without loading it: `package` when the host
 * application provides one that can run here, `embedder` for
 * `~/.plur/embedder`, null when there is none (keyword search only).
 */
export function embeddingLibrary(): { source: 'package' | 'embedder'; path: string } | null {
  try {
    const path = createRequire(import.meta.url).resolve(LIBRARY)
    if (hasNativeRuntime(path)) return { source: 'package', path }
  } catch { /* the usual case: no PLUR package depends on it */ }
  const entry = embedderEntry()
  return entry && hasNativeRuntime(entry) ? { source: 'embedder', path: entry } : null
}

export const EMBEDDER_MISSING = 'the embedding library is not installed, so search is keyword only; run `npx @plur-ai/plur init` to install it'

const noticeFile = (): string => join(homedir(), '.plur', 'cache', 'semantic-search-notice')

/** Record that this machine's user was told semantic search is off. True when this call recorded it. */
export function claimSemanticSearchNotice(): boolean {
  try {
    mkdirSync(dirname(noticeFile()), { recursive: true })
    writeFileSync(noticeFile(), new Date().toISOString() + '\n', { flag: 'wx' })
    return true
  } catch { return false }
}
