import { shouldOutputJson, outputJson, setQuiet, exit } from './output.js'
import { helpText, commandHelpText } from './help.js'
import { parseGlobalFlags, createPlur, setCliActor, settleExtensions } from './plur.js'
import { unknownFlagMessage } from './known-flags.js'
import { refuseWhereMemoryIsOff } from './lib/command-access.js'
import { exitWhenStoreIdle } from './lib/store-lock-exit.js'

export type { GlobalFlags } from './plur.js'
export { parseGlobalFlags, createPlur } from './plur.js'

import { CLI_VERSION as VERSION } from './version.js'

// --- Main ---
const argv = process.argv.slice(2)
// `--` ends option parsing: a statement
// such as `plur learn -- "--help"` is data, not a request for help.
const sep = argv.indexOf('--')
const options = sep === -1 ? argv : argv.slice(0, sep)

// Hook probe (for the Windows CI job): with PLUR_HOOK_PROBE set to a file
// path, a hook-* invocation appends its subcommand to that file and exits 0
// without running. The job runs every hook string `plur init` generates
// through bash, pwsh and cmd, and this proves each one reached the CLI with
// the right subcommand. Unset (always, outside that job), it does nothing.
if (process.env.PLUR_HOOK_PROBE && /^hook-/.test(argv[0] ?? '')) {
  const { appendFileSync } = await import('fs')
  appendFileSync(process.env.PLUR_HOOK_PROBE, `${argv[0]}\n`)
  process.exit(0)
}

if (options.includes('--version') || options.includes('-v')) {
  console.log(VERSION)
  process.exit(0)
}

if (options.includes('--help') || options.includes('-h') || argv.length === 0) {
  // `plur <command> --help`: that command's forms; otherwise the overview.
  const named = argv[0] && !argv[0].startsWith('-') ? commandHelpText(VERSION, argv[0]) : null
  console.log(named ?? helpText(VERSION, { all: options.includes('--all') }))
  process.exit(0)
}

const { flags, args, error: flagError } = parseGlobalFlags(argv)
// Before anything runs. A mistyped global flag must never reach a command that
// would then act on the wrong store.
if (flagError) exit(1, flagError)
// Arm --quiet globally so no output site can forget it. Commands still
// pass `flags` to outputInfo where available; this covers the ones that don't.
// hook-* commands are unaffected: their stdout is protocol JSON written
// directly, never through outputInfo.
setQuiet(flags.quiet === true)
// `plur -- learn x`: `--` ends option parsing, so what follows it is data —
// including the word that would have been the command. Say where it goes
// instead of reporting "Unknown command: --".
if (args[0] === '--') {
  exit(1, args[1]
    ? `\`--\` goes after the command, not before it: plur ${args[1]} -- <value>`
    : "`--` goes after the command, not before it: plur <command> -- <value>. Run 'plur --help' for usage.")
}
const command = args[0]
const commandArgs = separatedArgs(command, args.slice(1))

const COMMANDS: Record<string, string> = {
  learn: './commands/learn.js',
  recall: './commands/recall.js',
  inject: './commands/inject.js',
  list: './commands/list.js',
  forget: './commands/forget.js',
  feedback: './commands/feedback.js',
  capture: './commands/capture.js',
  timeline: './commands/timeline.js',
  status: './commands/status.js',
  ui: './commands/ui.js',
  // `dashboard` is the documented canonical; `ui` remains as an alias.
  // Both names users guess land here — `dashboard` (minikube's convention,
  // and the word the release copy teaches) and `ui` (mlflow's convention).
  dashboard: './commands/ui.js',
  provenance: './commands/provenance.js',
  identity: './commands/identity.js',
  receipt: './commands/receipt.js',
  sync: './commands/sync.js',
  restore: './commands/restore.js',
  packs: './commands/packs.js',
  ingest: './commands/ingest.js',
  import: './commands/import.js',
  promote: './commands/promote.js',
  rescope: './commands/rescope.js',
  consolidate: './commands/consolidate.js',
  enrich: './commands/enrich.js',
  upload: './commands/upload.js',
  'similarity-search': './commands/similarity-search.js',
  stores: './commands/stores.js',
  remote: './commands/remote.js',
  // Hidden from --help: trust is granted by the ask flow,
  // `plur folders set <dir> --trusted` or the trust.yaml import. Both keep
  // working for existing scripts and runbooks.
  trust: './commands/trust.js',
  untrust: './commands/untrust.js',
  folders: './commands/folders.js',
  extensions: './commands/extensions.js',
  ext: './commands/ext.js',
  scopes: './commands/scopes.js',
  outbox: './commands/outbox.js',
  checkpoint: './commands/checkpoint.js',
  verify: './commands/verify.js',
  manifest: './commands/manifest.js',
  keys: './commands/keys.js',
  'reindex-tokens': './commands/reindex-tokens.js',
  'reindex-hashes': './commands/reindex-hashes.js',
  migrate: './commands/migrate.js',
  init: './commands/init.js',
  uninstall: './commands/uninstall.js',
  mcp: './commands/mcp.js',
  // Hidden alias of `remote`; `--verify` is bare `plur remote`.
  'init-remote': './commands/init-remote.js',
  // `login --status` (token validity per host) and `login <host>`, the
  // device sign-in that saves the server's entry in config.yaml.
  login: './commands/login.js',
  doctor: './commands/doctor.js',
  'rerank-eval': './commands/rerank-eval.js',
  tensions: './commands/tensions.js',
  audit: './commands/audit.js',
  pin: './commands/pin.js',
  unpin: './commands/unpin.js',
  pins: './commands/pins.js',
  'hook-inject': './commands/hook-inject.js',
  'hook-observe': './commands/hook-observe.js',
  'hook-learn-check': './commands/hook-learn-check.js',
  'hook-session-guard': './commands/hook-session-guard.js',
  'hook-session-end': './commands/hook-session-end.js',
  'hook-session-mark': './commands/hook-session-mark.js',
  'hook-session-remind': './commands/hook-session-remind.js',
  'hook-session-resume': './commands/hook-session-resume.js',
  'hook-correction-detect': './commands/hook-correction-detect.js',
  'hook-revert-detect': './commands/hook-revert-detect.js',
  'hook-cursor-session-start': './commands/hook-cursor-session-start.js',
  'hook-cursor-guard': './commands/hook-cursor-guard.js',
  'hook-cursor-post-tool': './commands/hook-cursor-post-tool.js',
  'hook-cursor-stop': './commands/hook-cursor-stop.js',
  'hook-auto-rate': './commands/hook-auto-rate.js',
  'hook-codex-session-start': './commands/hook-codex-session-start.js',
  'hook-codex-inject': './commands/hook-codex-inject.js',
  'hook-codex-guard': './commands/hook-codex-guard.js',
  'hook-codex-post-tool': './commands/hook-codex-post-tool.js',
  'hook-codex-session-end': './commands/hook-codex-session-end.js',
  'hook-agy-pre-invocation': './commands/hook-agy-pre-invocation.js',
  'hook-agy-guard': './commands/hook-agy-guard.js',
  // Hidden internal subcommand — spawned by `plur doctor` to isolate the
  // ONNX embedder probe. If the probe crashes with SIGABRT
  // on libc++ thread pool cleanup, only the subprocess dies; doctor stays alive.
  '_embedder-probe': './commands/embedder-probe.js',
}

/**
 * Await any background derived-index work started during this process.
 *
 * Deliberately swallows failures: the index is derived, YAML is the source of
 * truth, and a command that already produced correct output must not exit
 * non-zero because a cache could not be warmed. Core records the failure for
 * `plur doctor` either way.
 */
/** Resolves once everything written to stdout so far has been handed to the OS (bounded). */
function stdoutFlushed(maxMs = 2_000): Promise<void> {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, maxMs)
    process.stdout.write('', () => { clearTimeout(timer); resolve() })
  })
}

async function drainPendingIndexWork(): Promise<void> {
  try {
    const { getLastPlurInstance } = await import('./plur.js')
    const plur = getLastPlurInstance?.()
    if (plur && typeof plur.waitForIndex === 'function') await plur.waitForIndex()
  } catch { /* derived index — never fail a command over it */ }
}

/**
 * `--` for the commands that do not parse it themselves.
 *
 * The global parser passes `--` through so a command can see where values
 * start. Eight commands read it (below); every other one would take `--` as
 * its first positional (`plur trust -- <dir>` would trust a directory named
 * `--`). For those the separator is dropped and the values after it stay
 * positional. They parse
 * any `-…` token as one of their own flags, so a value that begins with `-`
 * after `--` is refused rather than silently read as a flag.
 */
function separatedArgs(cmd: string | undefined, rest: string[]): string[] {
  const SEPARATOR_AWARE = new Set([
    'learn', 'recall', 'inject', 'forget', 'capture', 'timeline', 'similarity-search', 'ingest',
  ])
  const at = rest.indexOf('--')
  if (!cmd || at === -1 || SEPARATOR_AWARE.has(cmd) || cmd.startsWith('hook-')) return rest
  const values = rest.slice(at + 1)
  const dashed = values.find(v => v.startsWith('-'))
  if (dashed !== undefined) {
    exit(1, `plur ${cmd} cannot take a value that begins with "-" (got ${JSON.stringify(dashed)}), even after \`--\`.`)
  }
  return [...rest.slice(0, at), ...values]
}

if (!command || !COMMANDS[command]) {
  exit(1, `Unknown command: ${command}. Run 'plur --help' for usage.`)
}

// Overhaul D2: hooks run inside an agent session, so their writes are an agent's.
if (command.startsWith('hook-')) setCliActor('agent')

// The folder decision, before the command is loaded (lib/command-access.ts).
refuseWhereMemoryIsOff(command, commandArgs, flags)

try {
  const mod = await import(COMMANDS[command])
  // A command that declares its flags gets them checked; one that does not
  // is left alone, so this is adopted per command.
  if (Array.isArray(mod.FLAGS)) {
    const complaint = unknownFlagMessage(
      commandArgs, mod.FLAGS as string[], (mod.FLAGS_WITH_VALUES as string[]) ?? [])
    if (complaint) exit(1, complaint)
  }
  await mod.run(commandArgs, flags)
  // Drain background index work (the PGLite initial sync when that backend
  // is opted into, and the Postgres auto-embed pass — both tracked on
  // waitForIndex()). Abandoning it on every exit would restart and kill a
  // full-corpus pass on each invocation, so the index would never converge.
  // The default SQLite tier does no constructor-time background sync, so for
  // most installs this is a no-op; where it isn't, the fingerprint guard
  // makes an unchanged YAML nearly free.
  await drainPendingIndexWork()
  // A hook exits when its work is done, not when the event loop drains. An
  // outbox flush abandoned at its budget can leave a socket connecting (undici
  // rejects the aborted fetch but keeps its connector going until its own 10s
  // connect timeout), and that handle alone can hold the process past Claude
  // Code's 5s SessionEnd budget ("Hook cancelled"). Through exitWhenStoreIdle,
  // as on the error path below, so the exit never lands in a store write.
  // Stdout first: on macOS a pipe is written asynchronously, and an exit with
  // the injection still buffered would hand the editor a truncated document.
  if (command.startsWith('hook-')) {
    await stdoutFlushed()
    await settleExtensions()
    await exitWhenStoreIdle()
  }
} catch (err: any) {
  // Hook commands never print errors to stdout. An editor parses a hook's stdout as its result
  // and shows a non-zero exit as a hook error, so an `{"error"}` document
  // there — e.g. from an injection that threw after the watchdog had stopped
  // the run — breaks the turn instead of failing open. Stderr, exit 0.
  // Every other command keeps its error document and exit 1.
  //
  // The exit goes through exitWhenStoreIdle: the throw can arrive
  // while a store write of this process is still in flight (the hybrid search
  // a hook abandoned at its deadline records its injection under
  // `engrams.yaml.lock`), and exiting there leaves that lock behind for every
  // later writer. Bounded, and immediate when the store is idle.
  if (command.startsWith('hook-')) {
    process.stderr.write(`[plur] ${command} failed: ${err?.message ?? 'unknown error'}\n`)
    await stdoutFlushed()
    await exitWhenStoreIdle()
  }
  if (shouldOutputJson(flags)) {
    outputJson({ error: err.message })
  } else {
    exit(1, `Error: ${err.message}`)
  }
  process.exit(1)
}
