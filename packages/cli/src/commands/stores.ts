import { createPlur, type GlobalFlags } from '../plur.js'
import { AddRemoteStoreError, redactToken, redactTokenDeep, folderSetOnCommand, folderEscapedPath } from '@plur-ai/core'
import { plurRoot } from '../lib/folder-gate.js'
import { requirePinPolicyConfirmation } from '../lib/pin-confirm.js'
import { shouldOutputJson, outputJson, outputText, outputInfo, exit } from '../output.js'
import { readStdin } from '../lib/stdin.js'
import { parseFlags, type FlagSpec } from '../lib/parse-flags.js'

export const FLAG_SPEC = {
  url: { flag: '--url', kind: 'string' },
  scope: { flag: '--scope', kind: 'string' },
  token: { flag: '--token', kind: 'string', allowDashValue: true },
  tokenEnv: { flag: '--token-env', kind: 'string' },
  readonly: { flag: '--readonly', kind: 'boolean' },
  overwriteScope: { flag: '--overwrite-scope', kind: 'boolean' },
  shared: { flag: '--shared', kind: 'boolean' },
  register: { flag: '--register', kind: 'boolean' },
} as const satisfies FlagSpec

const REMOTE_USAGE =
  'Usage: plur stores add --url <url> --scope <scope> (--token <token> | --token-env <VAR> | --token -) [--overwrite-scope]'

/**
 * `plur stores add --url <u> --scope <s> --token <t>|--token-env <VAR>|--token -`
 * Verifies the token against the server's /me before anything is
 * written (Plur.addRemoteStore); refuses, writing nothing, when the token is
 * rejected or the scope is not one it is authorised for. The token is never
 * printed: not in text output, not in --json, not in an error.
 */
async function addRemote(
  v: ReturnType<typeof parseFlags<typeof FLAG_SPEC>>['values'],
  plur: ReturnType<typeof createPlur>,
  flags: GlobalFlags,
): Promise<void> {
  const { url, scope, token: tokenArg, tokenEnv, readonly, overwriteScope } = v
  if (!url || !scope) exit(1, REMOTE_USAGE)
  if (tokenArg !== undefined && tokenEnv !== undefined) exit(1, 'Pass one of --token or --token-env, not both.\n' + REMOTE_USAGE)

  let token: string
  if (tokenEnv !== undefined) {
    if (!tokenEnv) exit(1, REMOTE_USAGE)
    token = (process.env[tokenEnv] ?? '').trim()
    if (!token) exit(1, `--token-env ${tokenEnv}: that environment variable is unset or empty. Nothing was written.`)
  } else if (tokenArg === '-') {
    token = (await readStdin()).trim()
    if (!token) exit(1, '--token -: no token on stdin. Nothing was written.')
  } else if (tokenArg) {
    token = tokenArg
  } else {
    exit(1, REMOTE_USAGE)
  }

  let result: Awaited<ReturnType<typeof plur.addRemoteStore>>
  try {
    result = await plur.addRemoteStore({
      url: url!, token, scope: scope!,
      // Only the variable's name goes into config.yaml.
      ...(tokenEnv ? { tokenEnv } : {}),
      ...(readonly ? { readonly } : {}),
      ...(overwriteScope ? { overwriteScope: true } : {}),
    })
  } catch (err) {
    // AddRemoteStoreError messages are already token-free; anything else (an
    // addStore scope conflict, a write failure) is scrubbed here as well —
    // every encoding of the token, not only the exact string.
    const raw = err instanceof Error ? err.message : String(err)
    // Core names its option; a CLI user needs the flag.
    const msg = redactToken(err instanceof AddRemoteStoreError && err.holder
      ? `scope "${scope}" is already registered to a different store (${err.holder}); re-run with --overwrite-scope to replace that entry`
      : raw, token).replace(/\.$/, '')
    const code = err instanceof AddRemoteStoreError ? err.code : 'error'
    if (shouldOutputJson(flags)) {
      outputJson(redactTokenDeep({
        success: false, error: msg, code, url, scope,
        ...(err instanceof AddRemoteStoreError && err.authorised.length ? { authorised: err.authorised } : {}),
      }, token))
    }
    exit(1, redactToken(`Not registered: ${msg}.${/Nothing was/i.test(msg) ? '' : ' Nothing was written.'}`, token))
  }

  const kept = tokenEnv ? ` config.yaml records only the variable name (${tokenEnv}); it must be set wherever PLUR runs.` : ''
  const message = {
    added: `Added store: ${url} (scope: ${result.scope})`,
    already_registered: `Already registered: ${url} (scope: ${result.scope}) — nothing changed.`,
    updated: `Updated: ${url} (scope: ${result.scope}) is now read-only.`,
    token_rotated: `Updated the token for ${url} (scope: ${result.scope}) after it verified.`,
    overwritten: `Reassigned scope ${result.scope} to ${url}.`,
  }[result.status] + (result.status === 'already_registered' ? '' : kept) +
    // A server entry has one key for all its scopes: say which ones it now serves.
    (result.token_scopes ? ` The key is shared by every scope of that server entry: ${result.token_scopes.join(', ')}.` : '') +
    (result.stranded_outbox ? ` ${result.stranded_outbox} queued write(s) were for the old server; they stay queued and are not sent to this one (\`plur outbox\`).` : '')
  if (shouldOutputJson(flags)) {
    outputJson(redactTokenDeep({
      success: true, status: result.status, url, scope: result.scope,
      ...(result.username ? { username: result.username } : {}),
      ...(result.stranded_outbox ? { stranded_outbox: result.stranded_outbox } : {}),
      message,
    }, token))
  } else {
    outputInfo(redactToken(
      message + (result.username && result.status !== 'already_registered' ? ` — verified as ${result.username}` : ''),
      token,
    ), flags)
  }
}

export async function run(args: string[], flags: GlobalFlags): Promise<void> {
  const plur = createPlur(flags)
  const parsed = parseFlags(args, FLAG_SPEC)
  const v = parsed.values
  const subcommand = parsed.positionals[0]

  // Finding 4 (0.24 audit): a store's pinned engrams load into every session,
  // so under pinning.agents request/deny registering one is an owner action.
  // Core refuses an agent; PLUR_ACTOR=owner still needs the confirmation
  // typed at an interactive terminal. That stops an agent acting through the
  // MCP server or a non-interactive shell; against an agent with a shell it
  // is friction, not a boundary (a pseudo-terminal passes it, and such an
  // agent can edit config.yaml directly).
  if (subcommand === 'add' && plur.defaultActor === 'owner') {
    await requirePinPolicyConfirmation(plur, 'Register a store (its pinned engrams load into every session)')
  }

  const isRemote = v.url !== undefined || v.token !== undefined || v.tokenEnv !== undefined
    || parsed.errorFlag === '--url' || parsed.errorFlag === '--token' || parsed.errorFlag === '--token-env'
  if (subcommand === 'add' && isRemote) {
    if (parsed.error) exit(1, REMOTE_USAGE)
    await addRemote(v, plur, flags)
    return
  }

  if (subcommand === 'add') {
    const path = parsed.positionals[1]
    const scope = parsed.positionals[2]
    if (!path || !scope) {
      exit(1, 'Usage: plur stores add <path> <scope> [--shared] [--readonly]\n' + REMOTE_USAGE)
    }
    const { shared, readonly } = v
    let result: ReturnType<typeof plur.addStore>
    try {
      result = plur.addStore(path, scope, { shared, readonly })
    } catch (err) {
      exit(1, (err as Error).message)
    }

    // A local store is keyed by its PATH, so adding a NEW scope to an
    // already-registered path is a no-op for that scope (the existing entry's
    // scope wins). Don't report a plain success — say the requested scope was
    // not added.
    const scopeDropped = result.status === 'already_registered' && result.scope !== scope

    if (shouldOutputJson(flags)) {
      outputJson({
        success: !scopeDropped,
        status: result.status,
        path,
        scope: result.scope,
        ...(scopeDropped ? { requested_scope: scope } : {}),
      })
    } else if (scopeDropped) {
      outputText(
        `This path is already registered under scope "${result.scope}". A local store is keyed by its path, ` +
        `so the requested scope "${scope}" was NOT added. Use a separate store file for a different scope.`,
      )
    } else {
      const verb = {
        already_registered: 'Already registered',
        updated: 'Now read-only',
        overwritten: 'Reassigned',
        token_rotated: 'Rotated token for',
        added: 'Added',
      }[result.status] ?? 'Added'
      // Confirmation of the requested add → suppressed by --quiet. The
      // scopeDropped branch above stays loud: the requested scope was NOT added.
      outputInfo(`${verb} store: ${path} (scope: ${result.scope})`, flags)
    }
    return
  }

  if (subcommand === 'discover') {
    const register = v.register
    // Each new scope is a new store: the same owner rule as `stores add`
    // (0.24 review round 2).
    if (register && plur.defaultActor === 'owner') {
      await requirePinPolicyConfirmation(plur, 'Register the discovered scopes as stores (their pinned engrams load into every session)')
    }
    const discoveries = await plur.discoverRemoteScopes()
    let registered: Awaited<ReturnType<typeof plur.registerDiscoveredScopes>> = []
    if (register) {
      try {
        registered = await plur.registerDiscoveredScopes()
      } catch (err) {
        exit(1, (err as Error).message)
      }
    }

    if (shouldOutputJson(flags)) {
      outputJson({ discovered: discoveries, ...(register ? { registered } : {}) })
      return
    }
    if (discoveries.length === 0) {
      outputText(
        'No remote stores configured. Add one scope first, then run discover:\n' +
        '  plur stores add --url <url> --scope <scope> --token-env <VAR>',
      )
      return
    }
    discoveries.forEach(d => {
      if (!d.ok) {
        outputText(`${d.url}: discovery failed — ${d.error}`)
        return
      }
      outputText(`${d.url} (${d.username || 'unknown'}, role ${d.role || 'unknown'})`)
      outputText(`  registered:   ${d.registered.join(', ') || '(none)'}`)
      outputText(`  unregistered: ${d.unregistered.join(', ') || '(none)'}`)
    })
    if (register) {
      registered.forEach(r => {
        if (!r.ok) { outputText(`${r.url}: register failed — ${r.error}`); return }
        outputText(`${r.url}: added ${r.added.length} scope(s)${r.added.length ? ` (${r.added.join(', ')})` : ''}`)
        // `skipped` has three causes (a refused personal-family scope, a scope
        // whose addStore threw — e.g. an endpoint conflict — or a dismissed
        // scope), so the label stays neutral rather than asserting one cause.
        if (r.skipped.length) outputText(`  skipped ${r.skipped.length} scope(s) (not auto-registered): ${r.skipped.join(', ')}`)
      })
    } else {
      const total = discoveries.reduce((n, d) => n + d.unregistered.length, 0)
      if (total > 0) outputInfo(`\nRun \`plur stores discover --register\` to register all ${total} unregistered scope(s).`, flags)
    }
    return
  }

  if (subcommand === 'prune') {
    // Removes ONLY entries that name the primary engrams file. They are
    // ignored at load but warn on every run until they are gone. Any other store is left alone.
    let removed
    try {
      removed = plur.removeDuplicatePrimaryStores()
    } catch (err) {
      exit(1, `plur stores prune: ${(err as Error).message}`)
    }
    if (shouldOutputJson(flags)) {
      outputJson({ removed: removed.map(s => ({ path: s.path, scope: s.scope })), count: removed.length })
    } else if (removed.length === 0) {
      outputText('Nothing to prune: config.yaml lists no store that is the primary store file.')
    } else {
      for (const s of removed) outputText(`Removed store "${s.scope}" (${s.path}): it is the primary store file, which is always loaded.`)
    }
    return
  }

  if (!subcommand || subcommand === 'list') {
    // Async variant — accurate remote store engram_count
    const storeList = await plur.listStoresAsync()
    // Stores found from here that were not added because their folder has no
    // decision of its own, with the command that adds them.
    let skipped: Array<{ path: string; folder: string }> = []
    try { skipped = plur.skippedProjectStores(process.cwd()) } catch { /* a hint never fails the list */ }
    if (shouldOutputJson(flags)) {
      outputJson({ stores: storeList, count: storeList.length, skipped })
    } else {
      if (storeList.length === 0) {
        outputText('No stores configured.')
      }
      storeList.forEach(s => {
        const flags_str = [s.shared ? 'shared' : '', s.readonly ? 'readonly' : ''].filter(Boolean).join(', ')
        outputText(`${s.path} [${s.scope}] ${s.engram_count} engrams${flags_str ? ` (${flags_str})` : ''}`)
      })
      for (const line of skippedStoreLines(skipped, plurRoot(flags))) outputText(line)
    }
    return
  }

  exit(1, 'Usage: plur stores <add|list|discover|prune>')
}

/**
 * The text for project stores that were found but not added.
 * Shared with `plur doctor`. The command is built by core's
 * `folderSetOnCommand`: the folder quoted for the shell, `--path` when the
 * store `root` is not ~/.plur, and no command at all for a folder the folder
 * question refuses, whose path is shown escaped.
 */
export function skippedStoreLines(skipped: Array<{ path: string; folder: string }>, root: string): string[] {
  if (skipped.length === 0) return []
  const lines = ['', `Found ${skipped.length === 1 ? 'a memory store that was' : `${skipped.length} memory stores that were`} not added, because ${skipped.length === 1 ? 'its folder has' : 'their folders have'} no decision of ${skipped.length === 1 ? 'its' : 'their'} own:`]
  for (const s of skipped) {
    const command = folderSetOnCommand(s.folder, root)
    // The path is data, never a shell word: escaped, so a pasted line runs
    // nothing hidden in a folder name.
    lines.push(`   - ${folderEscapedPath(s.path)}`)
    lines.push(command
      ? `     To use it: ${command}`
      : '     Its folder name cannot be offered as a command here. To use it, turn that folder on by hand from a terminal.')
  }
  return lines
}
