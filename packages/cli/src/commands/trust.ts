import { createPlur, type GlobalFlags } from '../plur.js'
import { shouldOutputJson, outputJson, outputText, outputInfo, exit } from '../output.js'
import { canonicalize, findProjectConfigPath, readProjectConfigFromPath, FolderMapError } from '@plur-ai/core'
import { fail, nonceSession, connectRepository, requireOwnerForFolder } from './folders.js'
import { parseFlags, type FlagSpec } from '../lib/parse-flags.js'

export const FLAG_SPEC = {
  list: { flag: '--list', kind: 'boolean' },
  nonce: { flag: '--nonce', kind: 'string' },
} as const satisfies FlagSpec

/**
 * Split `[dir] [--nonce <n>]`. Returns null on a malformed argument
 * list so the caller can print its usage.
 */
export function parseTrustArgs(args: string[]): { dir?: string; nonce?: string } | null {
  const parsed = parseFlags(args, { nonce: FLAG_SPEC.nonce }, { rejectDashAfterSeparator: 'trust' })
  if (parsed.error || parsed.unknown.length > 0 || parsed.positionals.length > 1) return null
  const dir = parsed.positionals[0]
  const nonce = parsed.values.nonce
  return { ...(dir !== undefined ? { dir } : {}), ...(nonce !== undefined ? { nonce } : {}) }
}

/**
 * `plur trust [dir]` — vouch for a directory, like `direnv allow` or VS Code
 * workspace trust. Adapters (e.g. `packages/opencode/src/scope.ts`) check it
 * before adopting a `.plur.yaml` scope/domain found there; a project file can
 * never grant itself trust. `--list` prints trusted directories; no dir means cwd.
 */
/** What a grant covers, and what it does not. */
export const TRUST_COVERS =
  'Trust covers the .plur.yaml files in every folder below it. A repository\'s own memory store (.plur/engrams.yaml) is still added only after you decide on that repository: plur folders set <repo> --on, or plur trust <repo>. '
  + 'Under pinning.agents request or deny, that store and the server a .plur.yaml names are connected only by the owner at a terminal (plur trust without --nonce), after a typed yes.'

export async function run(args: string[], flags: GlobalFlags): Promise<void> {
  const listCheck = parseFlags(args, FLAG_SPEC, { rejectDashAfterSeparator: 'trust' })
  if (listCheck.error) return exit(1, listCheck.error)
  if (listCheck.values.list) {
    const plur = createPlur(flags)
    const dirs = plur.listTrustedDirectories()
    if (shouldOutputJson(flags)) {
      outputJson({ trusted: dirs, count: dirs.length })
      return
    }
    if (dirs.length === 0) {
      outputText('No trusted directories.')
      return
    }
    dirs.forEach(d => outputText(d))
    return
  }

  const parsed = parseTrustArgs(args)
  if (!parsed) return exit(1, 'Usage: plur trust [dir] [--nonce <n>] | plur trust --list\n' + TRUST_COVERS)
  const dir = parsed.dir || process.cwd()
  // The owner check `plur folders set` has: outside an interactive terminal
  // a grant needs a `--nonce` issued for this folder and `{ trusted: true }`;
  // a person at a terminal needs none. `plur untrust` is not gated: a
  // revocation only removes trust.
  const session = parsed.nonce !== undefined ? nonceSession() : {}
  const pass = requireOwnerForFolder('plur trust', flags, shouldOutputJson(flags), canonicalize(dir), { trusted: true }, parsed.nonce, session.session, {
    literal: true, byHand: 'Run plur trust yourself in a terminal to grant trust by hand.',
  })
  const plur = createPlur(flags)
  // The grant is `trusted: true` in the folder map. A map that cannot
  // be read is refused rather than overwritten.
  let trusted: string
  try {
    trusted = plur.trustDirectory(dir, parsed.nonce !== undefined ? { nonce: parsed.nonce, ...session } : undefined)
  } catch (err) {
    if (err instanceof FolderMapError && err.code.startsWith('nonce-')) return fail(err, shouldOutputJson(flags))
    return exit(1, (err as Error).message)
  }

  // This is the one moment a human is in the loop before a `.plur.yaml`'s
  // scope/domain (and, if it declares one, a REMOTE store URL) starts being
  // honored, so show what the grant enables, as `direnv allow` shows the
  // `.envrc`. Look for a `.plur.yaml` at or above the trusted directory (the
  // same walk `resolveTrustedScope` uses) and show what it declares — or say
  // plainly that there is nothing to show yet.
  const configPath = findProjectConfigPath(dir)
  const config = readProjectConfigFromPath(configPath)
  const declares = configPath && (config.scope || config.domain || config.remote_url)
  // Under pinning.agents request or deny, the folder's own store and the
  // server its .plur.yaml names are connected only by the owner at a
  // terminal (0.24 review round 9, part of #1947).
  const connected = await connectRepository(plur, dir, pass.via === 'terminal')

  if (shouldOutputJson(flags)) {
    outputJson({
      success: true,
      trusted,
      ...(configPath ? { config_path: configPath } : {}),
      ...(config.scope ? { scope: config.scope } : {}),
      ...(config.domain ? { domain: config.domain } : {}),
      ...(config.remote_url ? { remote_url: config.remote_url } : {}),
      ...connected.json,
    })
    return
  }

  outputInfo(`Trusted: ${trusted}`, flags)
  outputInfo(TRUST_COVERS, flags)
  if (declares) {
    outputInfo(`This authorizes ${configPath}:`, flags)
    if (config.scope) outputInfo(`  scope:  ${config.scope}`, flags)
    if (config.domain) outputInfo(`  domain: ${config.domain}`, flags)
    if (config.remote_url) outputInfo(`  remote_url: ${config.remote_url}  (writes/recalls for this scope can reach this remote store)`, flags)
  } else if (configPath) {
    outputInfo(`${configPath} exists but declares no scope/domain/remote_url — nothing for adapters to adopt yet.`, flags)
  } else {
    outputInfo('No .plur.yaml found here (or above, within this project) — nothing for an adapter to adopt yet. This grant takes effect if one is added later.', flags)
  }
  outputInfo('Recorded in folders.yaml, and in trust.yaml for adapters on an older core (the opencode plugin). A .plur.yaml in this directory (or below it) may now use the remote it names (under pinning.agents request or deny, once the owner has added that server), and adapters that check trust honour its scope/domain.', flags)
  for (const l of connected.lines) outputInfo(l, flags)
  for (const n of connected.notes) outputText(n)
}
