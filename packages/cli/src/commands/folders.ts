import { createPlur, type GlobalFlags } from '../plur.js'
import { shouldOutputJson, outputJson, outputText, outputInfo, exit } from '../output.js'
import { createInterface } from 'readline'
import {
  FolderMapError, folderEntryIsRelative, folderMapProblem, repairFolderMap, plurCommand, isDefaultStore,
  type FolderAnswer, type FolderChange, type FolderEntry, type FolderMapIssue, type FolderMapProblem, type OwnerTerminalPass,
} from '@plur-ai/core'
import { plurRoot } from '../lib/folder-gate.js'
import { askPinPolicyConfirmation } from '../lib/pin-confirm.js'
import { requireOwner } from '../lib/owner-gate.js'
import { resolveProjectRemote } from '../lib/project-remote.js'
import { parseFlags, type FlagSpec } from '../lib/parse-flags.js'

export const FLAG_SPEC = {
  on: { flag: '--on', kind: 'boolean' },
  off: { flag: '--off', kind: 'boolean' },
  ask: { flag: '--ask', kind: 'boolean' },
  remoteOnly: { flag: '--remote-only', kind: 'boolean' },
  scope: { flag: '--scope', kind: 'string' },
  trusted: { flag: '--trusted', kind: 'boolean' },
  noTrusted: { flag: '--no-trusted', kind: 'boolean' },
  lockScope: { flag: '--lock-scope', kind: 'boolean' },
  noLockScope: { flag: '--no-lock-scope', kind: 'boolean' },
  nonce: { flag: '--nonce', kind: 'string' },
  session: { flag: '--session', kind: 'string' },
  notNow: { flag: '--not-now', kind: 'boolean' },
  yes: { flag: '--yes', aliases: ['-y'], kind: 'boolean' },
} as const satisfies FlagSpec

const USAGE =
  'Usage: plur folders list\n' +
  '       plur folders repair [--yes]\n' +
  '       plur folders set <folder> (--scope <s> | --on | --off | --ask | --remote-only --scope <s>) [--lock-scope | --no-lock-scope] [--trusted | --no-trusted] [--nonce <n>] [--session <id>]\n' +
  '       plur folders set <folder> --not-now --nonce <n> [--session <id>]\n' +
  '       plur folders rm <folder> [--nonce <n>]\n' +
  'Without --nonce, set and rm work only from an interactive terminal (stdin and stdout), outside an agent session.\n' +
  'That check is friction against an agent, not a security boundary: a program running as you can open a pseudo-terminal or edit folders.yaml.\n' +
  '--lock-scope sends every save made in the folder to its scope, whatever scope an agent names. --no-lock-scope lifts it.\n' +
  '--trusted covers the .plur.yaml files in every folder below it. A repository\'s own memory store is still added only after plur folders set <repo> --on, or plur trust <repo>.\n' +
  'Under pinning.agents request or deny, a repository\'s own store and the server its .plur.yaml names are connected only by the owner at a terminal (without --nonce), after a typed yes.'

/**
 * `plur folders` — the only way to write the folder map (`<PLUR home>/folders.yaml`):
 * on/off/ask, default write scope and trust per folder. A repo cannot write it.
 *   plur folders list
 *   plur folders set <folder> --scope <s> | --on | --off | --ask | --remote-only --scope <s>
 *                             [--trusted|--no-trusted] [--nonce <n>]
 *   plur folders rm <folder>
 * `--nonce` must be this folder's single-use session nonce; without it, writes need an interactive terminal.
 * A team `--scope` must name a configured store. `--remote-only`: memory lives only in team scope <s> (url store).
 */
export async function run(args: string[], flags: GlobalFlags): Promise<void> {
  const json = shouldOutputJson(flags)
  const parsed = parseFlags(args, FLAG_SPEC)
  const sub = parsed.positionals[0]

  if (!sub || sub === 'list') {
    const plur = createPlur(flags, { readonly: true })
    // A broken map is not "no decisions": say where and what, and
    // offer the repair, instead of an empty list.
    const problem = folderMapProblem(plur.storageRoot)
    if (problem) return brokenMap(problem, flags, json)
    const folders = plur.listFolders()
    if (json) return outputJson({ folders, count: folders.length })
    if (folders.length === 0) return outputText('No folder decisions recorded.')
    for (const f of folders) outputText(describe(f))
    return
  }

  if (sub === 'repair') return repair(args.slice(args.indexOf('repair') + 1), flags, json)

  if (sub !== 'set' && sub !== 'rm') exit(1, `Unknown subcommand "${sub}".\n${USAGE}`)

  const folder = parsed.positionals[1]
  if (!folder) exit(1, `plur folders ${sub} needs a folder.\n${USAGE}`)
  const extraPos = parsed.positionals.slice(2)
  if (extraPos.length > 0) exit(1, `Unexpected argument ${extraPos[0]}.\n${USAGE}`)
  if (parsed.unknown.length > 0) exit(1, `Unexpected argument ${parsed.unknown[0]}.\n${USAGE}`)
  if (parsed.errorFlag === '--scope') exit(1, `--scope needs a scope.\n${USAGE}`)
  if (parsed.errorFlag === '--nonce') exit(1, `--nonce needs a value.\n${USAGE}`)
  if (parsed.errorFlag === '--session') exit(1, `--session needs a value.\n${USAGE}`)
  if (parsed.error) exit(1, `${parsed.error}\n${USAGE}`)
  const v = parsed.values
  // An empty value (an unset shell variable) is a missing value. An empty scope written to
  // folders.yaml would pause memory in every folder until the file is fixed by hand.
  if (v.scope === '') exit(1, `--scope needs a scope.\n${USAGE}`)
  if (v.nonce === '') exit(1, `--nonce needs a value.\n${USAGE}`)
  if (v.session === '') exit(1, `--session needs a value.\n${USAGE}`)

  if (sub === 'rm') {
    const disallowed = (['on', 'off', 'ask', 'remoteOnly', 'scope', 'trusted', 'noTrusted', 'lockScope', 'noLockScope', 'session', 'notNow', 'yes'] as const)
      .find(k => v[k] !== false && v[k] !== undefined)
    if (disallowed) exit(1, `Unexpected argument ${FLAG_SPEC[disallowed].flag}.\n${USAGE}`)
    const rmNonce = v.nonce
    const rmSession = rmNonce !== undefined ? nonceSession() : {}
    requireOwnerForFolder('plur folders rm', flags, json, folder, { remove: true }, rmNonce, rmSession.session)
    const plur = createPlur(flags)
    try {
      const removed = plur.removeFolder(folder, rmNonce !== undefined ? { nonce: rmNonce, ...rmSession } : undefined)
      if (json) return outputJson({ success: true, removed })
      return outputText(removed ? `Removed the entry for ${folder}.` : `${folder} has no entry of its own.`)
    } catch (err) {
      return fail(err, json)
    }
  }

  if (v.yes) exit(1, `Unexpected argument --yes.\n${USAGE}`)
  const change: FolderChange = {}
  const nonce = v.nonce
  const session = v.session
  const notNow = v.notNow
  const remoteOnly = v.remoteOnly
  if (v.on) change.mode = 'on'
  if (v.off) change.mode = 'off'
  if (v.ask) change.mode = 'ask'
  if (v.scope !== undefined) change.scope = v.scope
  if (v.trusted) change.trusted = true
  if (v.noTrusted) change.trusted = false
  if (v.lockScope && v.noLockScope) exit(1, `Pass only one of --lock-scope and --no-lock-scope.\n${USAGE}`)
  if (v.lockScope && (v.off || v.ask || v.notNow)) exit(1, `--lock-scope cannot be combined with --off, --ask or --not-now.\n${USAGE}`)
  if (v.lockScope) change.lockScope = true
  if (v.noLockScope) change.lockScope = false
  let modes = [v.on, v.off, v.ask, v.scope !== undefined, v.notNow].filter(Boolean).length
  if (remoteOnly) {
    // `--remote-only --scope <s>` is one decision: the scope is where the
    // folder's memory lives, so it is required, and no other mode goes with it.
    if (change.scope === undefined) exit(1, `--remote-only needs --scope <s>: the team scope this folder's memory goes to.\n${USAGE}`)
    if (change.mode !== undefined) exit(1, `--remote-only cannot be combined with --on, --off or --ask.\n${USAGE}`)
    if (notNow) exit(1, `--remote-only cannot be combined with --not-now.\n${USAGE}`)
    change.mode = 'remote-only'
    modes = 1
  }
  if (modes > 1) exit(1, `Pass only one of --scope, --on, --off, --ask, --not-now, --remote-only --scope <s>.\n${USAGE}`)
  if (modes === 0 && change.trusted === undefined && change.lockScope === undefined) exit(1, `Nothing to set.\n${USAGE}`)

  // "Not now" (the MCP folder question): consume the nonce issued for
  // that answer and write nothing. It means nothing without its nonce.
  if (notNow) {
    if (change.trusted !== undefined || change.lockScope !== undefined) exit(1, `--not-now takes no --trusted, --no-trusted or --no-lock-scope.\n${USAGE}`)
    if (nonce === undefined) exit(1, `--not-now is an answer to the folder question and needs its --nonce.\n${USAGE}`)
    const plur = createPlur(flags)
    try {
      plur.notNowFolder(folder, { nonce: nonce!, ...nonceSession(session, json) })
      if (json) return outputJson({ success: true, notNow: true })
      return outputInfo(`Not now: nothing recorded for ${folder}; the session that asked stops asking.`, flags)
    } catch (err) {
      return fail(err, json)
    }
  }
  const setSession = nonce !== undefined ? nonceSession(session, json) : {}
  const pass = requireOwnerForFolder('plur folders set', flags, json, folder, change, nonce, setSession.session)

  const plur = createPlur(flags)
  let entry: FolderEntry
  try {
    entry = plur.setFolder(folder, change, nonce !== undefined ? { nonce, ...setSession } : undefined)
  } catch (err) {
    return fail(err, json)
  }
  const connected = await connectRepository(plur, folder, pass.via === 'terminal')
  if (json) return outputJson({ success: true, entry, ...connected.json })
  outputInfo(`Recorded: ${describe(entry)}`, flags)
  for (const l of connected.lines) outputInfo(l, flags)
  for (const n of connected.notes) outputText(n)
}

/**
 * What a folder decision connects under pinning.agents request or deny: the
 * folder's own store and the server its trusted `.plur.yaml` names, each only
 * for the owner at a terminal after a typed yes (0.24 review rounds 7 and 9,
 * part of #1946 and #1947). Returns the lines to print and the JSON fields;
 * `notes` say what was not connected and the command that connects it.
 */
export async function connectRepository(
  plur: ReturnType<typeof createPlur>, folder: string, atTerminal: boolean,
): Promise<{ lines: string[]; notes: string[]; json: Record<string, unknown> }> {
  const stores = await connectFolderStores(plur, folder, atTerminal)
  const remote = await connectProjectRemote(plur, folder, atTerminal)
  let policy = 'request'
  try { policy = plur.pinPolicyFor('agent') } catch { /* fail-safe wording */ }
  const notes = [
    ...stores.withheld.map(s => `This folder's store was not connected: ${s.path}. Under pinning.agents ${policy} only the owner adds a store; `
      + `the owner can connect it in a terminal with: ${plurCommand(['stores', 'add', s.path, { scope: s.scope }]) ?? 'plur stores add <path> <scope>'}`),
    ...(remote.withheld ? [`The server this folder's .plur.yaml names was not connected: ${remote.withheld}. Under pinning.agents ${policy} only the owner adds a server; `
      + `the owner can connect it in a terminal with: ${plurCommand(['trust', folder]) ?? 'plur trust <this folder>'}, or ${plurCommand(['login', remote.withheld]) ?? 'plur login <server>'}`] : []),
  ]
  const lines = [
    ...stores.connected.map(s => `Connected this folder's store: ${s.path} (${s.scope})`),
    ...remote.connected.map(sc => `Connected the server this folder's .plur.yaml names for ${sc}`),
  ]
  return {
    lines, notes,
    json: {
      ...(stores.connected.length ? { connected_stores: stores.connected } : {}),
      ...(stores.withheld.length ? { stores_not_connected: stores.withheld } : {}),
      ...(remote.connected.length ? { connected_server_scopes: remote.connected } : {}),
      ...(remote.withheld ? { server_not_connected: remote.withheld } : {}),
      ...(notes.length ? { note: notes.join(' ') } : {}),
    },
  }
}

/**
 * The server a trusted `.plur.yaml` names, under request or deny: used only
 * once config.yaml lists it (core withholds it otherwise). The owner at a
 * terminal is asked to add it, for each scope the file lists, through
 * addRemoteStore (the server checks the key and scope first). Returns the
 * scopes added, or the origin that stays unconnected.
 */
async function connectProjectRemote(
  plur: ReturnType<typeof createPlur>, folder: string, atTerminal: boolean,
): Promise<{ connected: string[]; withheld?: string }> {
  let r: ReturnType<typeof resolveProjectRemote>
  try { r = resolveProjectRemote(plur, folder) } catch { return { connected: [] } }
  if (!r.withheldUrl) return { connected: [] }
  let origin = r.withheldUrl
  try { origin = new URL(r.withheldUrl).origin } catch { /* as written */ }
  const scopes = r.config.remote_scopes ?? []
  if (!atTerminal || plur.defaultActor !== 'owner' || scopes.length === 0 || !r.config.remote_token) return { connected: [], withheld: origin }
  const answer = await askPinPolicyConfirmation(plur, `Connect the server this folder's .plur.yaml names (${origin}) for ${scopes.join(', ')}; its pinned engrams load into every session`)
  if (!answer.confirmed) return { connected: [], withheld: origin }
  const connected: string[] = []
  for (const scope of scopes) {
    try {
      await plur.addRemoteStore({ url: r.withheldUrl, token: r.config.remote_token, scope, actor: 'owner' })
      connected.push(scope)
    } catch (err) {
      outputText(`Could not connect ${origin} for ${scope}: ${(err as Error).message}`)
    }
  }
  return connected.length ? { connected } : { connected, withheld: origin }
}

/**
 * Under pinning.agents request or deny, a folder decision turns memory on but
 * connects the folder's own store only when the owner made the decision at a
 * terminal (no --nonce) and confirms it; a decision relayed with the folder
 * question's one-time code connects nothing (0.24 review round 7, part of
 * #1946). Under allow the next session connects it, as before.
 */
async function connectFolderStores(
  plur: ReturnType<typeof createPlur>, folder: string, atTerminal: boolean,
): Promise<{ connected: Array<{ path: string; scope: string }>; withheld: Array<{ path: string; scope: string }> }> {
  const none = { connected: [], withheld: [] }
  let pending: Array<{ path: string; scope: string }>
  try {
    if (plur.pinPolicyFor('agent') === 'allow') return none
    pending = plur.pendingProjectStores(folder)
  } catch { return none }
  if (pending.length === 0) return none
  if (!atTerminal || plur.defaultActor !== 'owner') return { connected: [], withheld: pending }
  const answer = await askPinPolicyConfirmation(plur, `Connect this folder's store${pending.length === 1 ? '' : 's'} (${pending.map(p => p.path).join(', ')}), whose pinned engrams load into every session`)
  if (!answer.confirmed) return { connected: [], withheld: pending }
  return { connected: plur.autoDiscoverStores(folder, { actor: 'owner' }), withheld: [] }
}

/**
 * The agent session this command runs in, when its host says so. The opencode
 * plugin sets PLUR_FOLDER_SESSION and binds its nonces to that session; editor
 * hooks leave nonces unbound. `--session <id>` lets the MCP server name the
 * session; if the environment names one too they must agree, so a host's
 * binding cannot be overridden from the command line.
 */
export function nonceSession(flag?: string, json = false): { session?: string } {
  const env = process.env.PLUR_FOLDER_SESSION
  if (flag !== undefined && env && env !== flag) {
    fail(new FolderMapError('nonce-session',
      'This command names a different session (--session) from the one this shell belongs to (PLUR_FOLDER_SESSION); nothing was changed. ' +
      'Run the command from the session that showed it, or decide by hand in a terminal: plur folders set <folder> --on | --off.'), json)
  }
  const s = flag ?? env
  return s ? { session: s } : {}
}

/**
 * The owner check for a folder decision (`plur folders set` / `rm`, and
 * `plur trust` through trust.ts): the owner at an interactive terminal, or
 * the `--nonce` the folder question issued for exactly this folder and this
 * answer. Without either the command is refused (exit 1) before the store is
 * opened, so a refused run writes nothing. The write itself checks the nonce again
 * under the folder-map lock and uses it up once the map is saved. Friction,
 * not a security boundary (see core's owner-gate.ts): it does not stop a
 * pseudo-terminal or a direct edit of folders.yaml.
 */
export function requireOwnerForFolder(
  what: string, flags: GlobalFlags, json: boolean, folder: string, answer: FolderAnswer,
  nonce: string | undefined, session: string | undefined, options: { literal?: boolean; byHand?: string } = {},
): OwnerTerminalPass {
  return requireOwner({
    what,
    byHand: options.byHand ?? 'Run it yourself in a terminal to record a decision by hand.',
    // As createPlur resolves the store: an empty --path or PLUR_PATH is unset.
    root: plurRoot(flags), folder, answer,
    ...(nonce !== undefined ? { nonce } : {}),
    ...(session !== undefined ? { session } : {}),
    ...(options.literal ? { literal: true } : {}),
  }, json)
}

function describe(f: FolderEntry): string {
  const mode = f.plur ?? (f.scope !== undefined || f.trusted === true ? 'on' : '(no decision)')
  const parts = [mode]
  if (f.scope) parts.push(`scope ${f.scope}${f.lock_scope ? ' (locked)' : ''}`)
  if (f.trusted) parts.push('trusted')
  // Written by hand or by an older PLUR; see core's `folderEntryIsRelative`.
  if (folderEntryIsRelative(f)) parts.push('relative path: it grants nothing; remove it and set the folder by its full path')
  return `${f.path}  ${parts.join(', ')}`
}

export function fail(err: unknown, json: boolean): never {
  const msg = err instanceof Error ? err.message : String(err)
  const code = err instanceof FolderMapError ? err.code : 'error'
  if (json) {
    outputJson({ success: false, error: msg, code })
    process.exit(1)
  }
  exit(1, msg)
}

/**
 * `plur folders repair` as the user types it, with `--path` when they gave
 * one — quoted by core's rules, the same as the agent form: POSIX single
 * quotes, so a pasted command never runs what a path holds.
 */
export function repairCommandFor(flags: GlobalFlags): string {
  if (!flags.path) return 'plur folders repair'
  // The user gave --path, so the command names it even when it is ~/.plur
  // (which plurCommand's own store rule would leave out).
  const named = isDefaultStore(flags.path)
    ? plurCommand(['--path', flags.path, 'folders', 'repair'])
    : plurCommand(['folders', 'repair'], { store: flags.path })
  return named ?? 'plur folders repair (with --path naming your store)'
}

/** What to do about a broken map, in one sentence (the CLI form of the offer). */
export function repairAdvice(problem: Pick<FolderMapProblem, 'fixable' | 'line'>, flags: GlobalFlags): string {
  const cmd = repairCommandFor(flags)
  return problem.fixable
    ? `Run \`${cmd}\` to see the fix and apply it (it saves a backup first).`
    : problem.line !== undefined
      ? `Fix line ${problem.line} by hand; \`${cmd}\` cannot fix this automatically, and re-checks the file.`
      : `Fix or remove the file by hand; \`${cmd}\` cannot fix this automatically.`
}

function brokenMap(problem: FolderMapProblem, flags: GlobalFlags, json: boolean): never {
  const error = `${problem.file} ${problem.problem}. Memory is paused until it is fixed. ${repairAdvice(problem, flags)}`
  if (json) {
    outputJson({
      success: false, code: 'malformed', error, file: problem.file,
      ...(problem.line !== undefined ? { line: problem.line } : {}),
      ...(problem.column !== undefined ? { column: problem.column } : {}),
      fixable: problem.fixable,
      ...(problem.fixable ? { repair: repairCommandFor(flags) } : {}),
    })
    process.exit(1)
  }
  exit(1, error)
}

const issueLines = (issues: FolderMapIssue[]) => issues.map(i => `  ${i.message}`)

/** Ask a yes/no question on the terminal; anything but y/yes is no. */
async function confirm(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try {
    const answer: string = await new Promise(res => rl.question(question, res))
    return /^\s*y(es)?\s*$/i.test(answer)
  } finally {
    rl.close()
  }
}

/**
 * `plur folders repair [--yes]`: fix unambiguous breakage in folders.yaml
 * (indentation, tabs, key/mode typos, empty file), keeping comments. Shows a
 * diff and asks; without `--yes` a non-interactive run is a dry run exiting
 * nonzero. Backs up to `folders.yaml.plur-backup-<UTC>`, writes atomically and
 * re-checks. No nonce: it only respells decisions the file already holds.
 */
async function repair(rest: string[], flags: GlobalFlags, json: boolean): Promise<void> {
  const parsed = parseFlags(rest, { yes: FLAG_SPEC.yes })
  if (parsed.unknown.length > 0) exit(1, `Unexpected argument ${parsed.unknown[0]}.\n${USAGE}`)
  if (parsed.positionals.length > 0) exit(1, `Unexpected argument ${parsed.positionals[0]}.\n${USAGE}`)
  const yes = parsed.values.yes
  const root = plurRoot(flags)
  const shown = repairFolderMap(root, { apply: false })
  const out = (body: Record<string, unknown>, text: string[], code: number): void => {
    if (json) outputJson({ file: shown.file, ...body })
    else for (const l of text) outputText(l)
    if (code !== 0) process.exit(code)
  }

  switch (shown.status) {
    case 'absent':
      return out({ status: 'absent' }, [`There is no folder map at ${shown.file}; nothing to repair.`], 0)
    case 'ok':
      return out({ status: 'ok' }, [`${shown.file} is fine; nothing to repair.`], 0)
    case 'unreadable':
      return out({ status: 'unreadable', problem: shown.problem },
        [`${shown.file} ${shown.problem}.`, 'plur folders repair cannot fix this: fix or remove the file by hand. Nothing was changed.'], 1)
    case 'unfixable':
      return out({ status: 'unfixable', problems: shown.issues }, [
        `${shown.file} has ${shown.issues!.length === 1 ? 'a problem' : 'problems'} that plur folders repair cannot fix automatically:`,
        ...issueLines(shown.issues!),
        'Fix it by hand, then run plur folders repair again to check it. Nothing was changed.',
      ], 1)
    default:
      break
  }

  // Fixable: show what and how.
  const preview = [
    `${shown.file} has ${shown.fixes!.length === 1 ? 'a problem' : 'problems'} plur folders repair can fix:`,
    ...issueLines(shown.fixes!),
    '',
    `In short: ${shown.summary}`,
    '',
    shown.diff!.trimEnd(),
    '',
  ]
  const interactive = !json && process.stdin.isTTY === true && process.stdout.isTTY === true
  if (!yes) {
    if (!interactive) {
      return out({ status: 'dry-run', problems: shown.fixes, summary: shown.summary, diff: shown.diff }, [
        ...preview,
        `Dry run (not an interactive terminal): nothing was changed. To apply it: ${repairCommandFor(flags)} --yes`,
      ], 1)
    }
    for (const l of preview) outputText(l)
    if (!(await confirm('Apply this change? A backup of the file is saved first. [y/N] '))) {
      outputText('Nothing was changed.')
      process.exit(1)
    }
  } else if (!json) {
    for (const l of preview) outputText(l)
  }

  const done = repairFolderMap(root, { apply: true, expect: shown.before })
  if (done.status === 'changed') {
    return out({ status: 'changed' }, [`${shown.file} changed while this ran; nothing was written. Run plur folders repair again.`], 1)
  }
  if (done.status !== 'repaired') {
    return out({ status: done.status, problems: done.issues ?? [] }, [`${shown.file} could not be repaired (${done.status}); nothing was changed.`], 1)
  }
  const after = done.problemAfter ?? null
  return out({
    status: 'repaired', backup: done.backup, problems: shown.fixes, summary: shown.summary, diff: shown.diff, ok_after: after === null,
    ...(after ? { problem_after: after.problem } : {}),
  }, [
    `Repaired ${shown.file}.`,
    `The original is saved as ${done.backup}.`,
    after ? `It still has a problem: ${after.problem}. ${repairAdvice(after, flags)}` : 'Checked again: the folder map is valid now.',
  ], after ? 1 : 0)
}
