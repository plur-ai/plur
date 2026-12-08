import { memoryRefusal, type MemoryRefusal } from '@plur-ai/core'
import { outputJson, shouldOutputJson, exit } from '../output.js'
import type { GlobalFlags } from '../plur.js'
import { plurRoot } from './folder-gate.js'

/**
 * What the folder decision does to a command:
 *  - `gated`: reads, writes or prints memories (or the history and timeline
 *    about them). Refused where memory is off, undecided or the map is broken.
 *  - `admin`: settings and diagnostics. Works in every folder.
 *  - `hook`: an editor runs it; it decides by the folder its payload names
 *    (lib/folder-gate.ts), not by the one this process was started in.
 *  - a list: the subcommands that are admin ('' is the bare command); every
 *    other one is gated.
 *
 * The split is the MCP server's (FOLDER_GATED_TOOLS and ADMIN_UNGATED_TOOLS in
 * packages/mcp/src/folder-gate.ts). Commands with no MCP tool: store
 * maintenance (restore, migrate, reindex, rerank-eval, audit), the history
 * commands that write or list memories (checkpoint, manifest) and the
 * dashboard are gated; verify only re-hashes, so it is admin. `plur stores`,
 * `plur scopes` and `plur packs preview` are admin here and gated there.
 */
export type CommandAccess = 'gated' | 'admin' | 'hook' | readonly string[]

export const COMMAND_ACCESS: Readonly<Record<string, CommandAccess>> = {
  // save and change
  learn: 'gated', forget: 'gated', feedback: 'gated', capture: 'gated', ingest: 'gated', import: 'gated',
  promote: 'gated', rescope: 'gated', consolidate: 'gated', enrich: 'gated', tensions: 'gated',
  pin: 'gated', unpin: 'gated', pins: 'gated',
  // read
  recall: 'gated', inject: 'gated', list: 'gated', 'similarity-search': 'gated', timeline: 'gated',
  provenance: 'gated', receipt: 'gated', ui: 'gated', dashboard: 'gated', audit: 'gated', manifest: 'gated',
  ext: 'gated',
  // move memories, or rewrite the store
  sync: 'gated', outbox: 'gated', upload: 'gated', restore: 'gated', checkpoint: 'gated',
  'reindex-tokens': 'gated', 'reindex-hashes': 'gated', 'rerank-eval': 'gated',
  packs: ['', 'list', 'preview', 'inspect', 'discover'],
  migrate: ['status'],
  // settings and diagnostics
  status: 'admin', doctor: 'admin', verify: 'admin', init: 'admin', uninstall: 'admin', folders: 'admin', trust: 'admin', untrust: 'admin',
  stores: 'admin', scopes: 'admin', remote: 'admin', 'init-remote': 'admin', login: 'admin',
  // run-jobs runs extension code that may read and save memories; pending,
  // release and reject show held ones. doctor loads nothing where memory is off.
  extensions: ['', 'list', 'add', 'approve', 'disable', 'enable', 'remove', 'purge', 'records', 'doctor'],
  identity: 'admin', keys: 'admin', '_embedder-probe': 'admin',
  // the server decides per call (packages/mcp/src/folder-gate.ts)
  mcp: 'admin',
  // editor hooks
  'hook-inject': 'hook', 'hook-observe': 'hook', 'hook-learn-check': 'hook', 'hook-session-guard': 'hook',
  'hook-session-end': 'hook', 'hook-session-mark': 'hook', 'hook-session-remind': 'hook', 'hook-session-resume': 'hook',
  'hook-correction-detect': 'hook', 'hook-revert-detect': 'hook', 'hook-auto-rate': 'hook',
  'hook-cursor-session-start': 'hook', 'hook-cursor-guard': 'hook', 'hook-cursor-post-tool': 'hook', 'hook-cursor-stop': 'hook',
  'hook-codex-session-start': 'hook', 'hook-codex-inject': 'hook', 'hook-codex-guard': 'hook',
  'hook-codex-post-tool': 'hook', 'hook-codex-session-end': 'hook',
  'hook-agy-pre-invocation': 'hook', 'hook-agy-guard': 'hook',
}

/** True when the folder decision applies to this call. A command missing from the table is gated. */
export function commandIsGated(command: string, args: readonly string[]): boolean {
  // Without an input file it only prints its usage, which names --file.
  if (command === 'import' && !args.includes('--file')) return false
  const access = Object.prototype.hasOwnProperty.call(COMMAND_ACCESS, command) ? COMMAND_ACCESS[command] : 'gated'
  return typeof access === 'string' ? access === 'gated' : !access.includes(args[0] ?? '')
}

/** The store `plur import` writes: `--store`, an older name for the global `--path`. */
export function importStore(args: readonly string[], flags: GlobalFlags): GlobalFlags {
  const at = args.lastIndexOf('--store')
  return { ...flags, path: (at === -1 ? undefined : args[at + 1]) || flags.path }
}

/**
 * Stop a memory command where the folder decision does not allow it. Runs
 * before the command's module is loaded, so nothing is read, written or
 * dialled. With JSON output the refusal is
 * `{ success: false, error, code, plur, … }` on stdout; the words are on
 * stderr either way, for a client that reads only that. Exit code 1.
 */
export function refuseWhereMemoryIsOff(command: string, args: readonly string[], flags: GlobalFlags): void {
  if (!commandIsGated(command, args)) return
  const refusal: MemoryRefusal | null = memoryRefusal({ root: plurRoot(command === 'import' ? importStore(args, flags) : flags) })
  if (!refusal) return
  if (shouldOutputJson(flags)) {
    const { message, ...rest } = refusal
    outputJson({ success: false, error: message, ...rest })
  }
  exit(1, refusal.message)
}
