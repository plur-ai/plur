import { createPlur, type GlobalFlags } from '../plur.js'
import { shouldOutputJson, outputJson, outputText, outputInfo, exit } from '../output.js'
import { confirmOwner } from '@plur-ai/core'
import { requirePinPolicyConfirmation } from '../lib/pin-confirm.js'
import { parseFlags, type FlagSpec } from '../lib/parse-flags.js'

export const FLAG_SPEC = {
  reoffer: { flag: '--reoffer', kind: 'boolean' },
} as const satisfies FlagSpec

/**
 * `plur scopes` — where a human decides on authorized-but-unregistered shared scopes:
 *   plur scopes                 list them
 *   plur scopes register <s>    register one scope
 *   plur scopes dismiss  <s>    stop offering it (persisted; also hides it from the session-start hint)
 *   plur scopes refresh         copy what the servers say about registered scopes into config.yaml
 *   plur scopes --reoffer       clear all dismissals
 *   plur scopes accept          accept the repositories and scopes a team server added after sign-in (owner only)
 * Personal-family scopes are never offered. A refused `register` exits 1 in text and JSON mode; JSON still goes
 * to stdout.
 */
export async function run(args: string[], flags: GlobalFlags): Promise<void> {
  const plur = createPlur(flags)
  const json = shouldOutputJson(flags)
  const parsed = parseFlags(args, FLAG_SPEC)

  // --reoffer: clear dismissals (works as a flag on the bare command).
  if (parsed.values.reoffer) {
    const cleared = plur.getDismissedScopes()
    await plur.reofferScopes()
    if (json) return outputJson({ success: true, action: 'reoffer', cleared })
    return outputInfo(cleared.length
      ? `Re-offering ${cleared.length} previously dismissed scope(s): ${cleared.join(', ')}`
      : 'No dismissed scopes to re-offer.', flags)
  }

  const subcommand = parsed.positionals[0]

  if (subcommand === 'register') {
    const scope = parsed.positionals[1]
    if (!scope) exit(1, 'Usage: plur scopes register <scope>')
    // A new scope is a new store: under pinning.agents request/deny core
    // refuses an agent, and PLUR_ACTOR=owner asks the confirmation
    // `plur stores add` asks (0.24 review round 2).
    if (plur.defaultActor === 'owner') {
      await requirePinPolicyConfirmation(plur, 'Register a scope as a store (its pinned engrams load into every session)')
    }
    try {
      const { url, status } = await plur.registerScope(scope)
      if (json) return outputJson({ success: true, action: 'register', scope, url, status })
      const verb = status === 'added' ? 'Registered' : status === 'token_rotated' ? 'Rotated token for' : 'Already registered'
      return outputInfo(`${verb} scope "${scope}" (${url}).`, flags)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (json) {
        // exitCode, not process.exit(), so the piped JSON body is never truncated.
        process.exitCode = 1
        return outputJson({ success: false, action: 'register', scope, error: msg })
      }
      return exit(1, msg)
    }
  }

  if (subcommand === 'refresh') {
    const discoveries = await plur.discoverRemoteScopes()
    const missing = plur.scopesMissingCovers(discoveries)
    plur.persistScopeMetadata(discoveries)
    const failed = discoveries.filter(d => !d.ok).map(d => d.url)
    if (failed.length) process.exitCode = 1
    if (json) return outputJson({ success: failed.length === 0, action: 'refresh', updated: missing, failed })
    outputInfo(missing.length ? `Updated ${missing.join(', ')}.` : 'Every reachable scope was up to date.', flags)
    if (failed.length) outputText(`Could not ask: ${failed.join(', ')}`)
    return
  }

  if (subcommand === 'accept') {
    const held = plur.heldServerClaims()
    if (held.length === 0) {
      if (json) return outputJson({ success: true, action: 'accept', accepted: [] })
      return outputText('Nothing to accept: no team server asks for more than you accepted at sign-in.')
    }
    const asked = held.flatMap(h => [
      ...Object.entries(h.paths).map(([scope, path]) => `  ${h.git_host}/${path}: saves without a scope go to ${scope} on ${h.server}`),
      ...(h.git_host ? [`  Other repositories in ${[...new Set(Object.values(h.paths).map(p => `${h.git_host}/${p.split('/')[0]}/`))].join(', ')} are then accepted too.`] : []),
      ...(h.not_mounted ?? []).map(s => `  ${s} on ${h.server}: its memories, pinned ones included, are then read here, and saves can go there`),
      ...h.scopes.map(s => `  ${s}: saves without a scope may be routed there, on ${h.server}`),
    ])
    const r = await confirmOwner({
      what: 'plur scopes accept', because: 'it decides which team scopes are used, and where saves without a scope are sent',
      question: `${asked.join('\n')}\nAccept this? Type "yes": `,
    })
    if (!r.confirmed) {
      const error = r.reason === 'refused' ? r.refusal.message : 'Nothing was changed.'
      if (json) {
        process.exitCode = 1
        return outputJson({ success: false, action: 'accept', error, held })
      }
      return exit(1, error)
    }
    plur.acceptServerClaims(held)
    if (json) return outputJson({ success: true, action: 'accept', accepted: held })
    return outputInfo('Accepted.', flags)
  }

  if (subcommand === 'dismiss') {
    const scope = parsed.positionals[1]
    if (!scope) exit(1, 'Usage: plur scopes dismiss <scope>')
    await plur.dismissScope(scope)
    if (json) return outputJson({ success: true, action: 'dismiss', scope })
    return outputInfo(`Dismissed "${scope}" — it won't be offered again. Run \`plur scopes --reoffer\` to undo.`, flags)
  }

  // Default (or `list`): show the offerable set.
  if (subcommand && subcommand !== 'list') {
    exit(1, `Unknown subcommand "${subcommand}". Usage: plur scopes [list] | register <scope> | dismiss <scope> | refresh | accept | --reoffer`)
  }

  const { scopes: offered, failures } = await plur.offerableScopes()
  if (json) {
    return outputJson({ success: failures.length === 0, action: 'list', scopes: offered, failures })
  }

  // If nothing is offerable AND a remote failed, that is an error (the remote
  // was unreachable), not "nothing to do".
  if (offered.length === 0 && failures.length > 0) {
    const urls = failures.map(f => f.url).join(', ')
    return exit(1, `Could not reach ${failures.length} remote store(s): ${urls}. ` +
      `Check connectivity/VPN and that the token is valid (\`plur doctor\`).`)
  }
  if (offered.length === 0) {
    return outputText('No authorized-but-unregistered scopes to offer. (Nothing to register.)')
  }
  outputText(`${offered.length} scope(s) authorized but not yet registered:\n`)
  for (const o of offered) {
    outputText(`  ${o.scope}${o.description ? ` — ${o.description}` : ''}`)
  }
  // Some remotes returned scopes but others failed — say so, don't hide it.
  if (failures.length > 0) {
    outputText(`\n(warning: could not reach ${failures.map(f => f.url).join(', ')} — that store's scopes may be missing above.)`)
  }
  // Next-step hints are suppressed by --quiet; the listing above stays.
  outputInfo(`\nRegister one:  plur scopes register <scope>`, flags)
  outputInfo(`Dismiss one:   plur scopes dismiss <scope>`, flags)
}
