import { existsSync } from 'fs'
import { join, dirname } from 'path'
import { homedir, hostname, release } from 'os'
import {
  doctorRemoteRemediation, normalizeEndpointUrl, redactToken, detectPlurStorage, PersonalScopeTakenError,
  resolveScopeTarget, loadConfig, deviceSignIn, openUrl,
  type RemoteHealth, type DeviceSignInResult,
  describeHeldClaims,
} from '@plur-ai/core'
import { deriveFlags, parseFlags, type FlagSpec } from '../lib/parse-flags.js'
import { readConfig } from '../mcp-config.js'
import { createPlur, type GlobalFlags } from '../plur.js'
import { outputText, outputInfo, outputError, outputJson, shouldOutputJson } from '../output.js'
import { deviceName, isHeadless, isWslRelease } from '../enterprise/device-name.js'
import { migrateLegacyLogin } from '../enterprise/legacy-login.js'
import { requirePinPolicyConfirmation } from '../lib/pin-confirm.js'
import {
  normaliseHost, fetchMe, personalScopeOf, holderLine, takeoverMessage, backupSecretFile, redactConsoleWith,
  type MeAnswer,
} from '../enterprise/sign-in-shared.js'

// Shared with enterprise/legacy-login.ts through sign-in-shared.ts (no import
// cycle); re-exported here for callers and tests.
export { normaliseHost, fetchMe, personalScopeOf, takeoverMessage, type MeAnswer }

/**
 * plur login — enterprise token status and device sign-in.
 * `--status`: one row per distinct (url, token) group with display-only JWT subject/org/expiry,
 * a live `/api/v1/me` probe (`checkRemoteHealth`) and mounted scopes; tokens are never
 * printed. Exit 1 if any is EXPIRED or INVALID.
 * `plur login <host>`: OAuth device flow (RFC 8628): request a code, show/open the sign-in
 * page, poll for the token (honouring slow_down and Retry-After), read the personal scope
 * from `/me`, then register the server and refresh its scopes. The key is never printed and
 * is written only after an `ok` answer, so ctrl-C leaves config.yaml unchanged.
 */

const HELP = `plur login — sign this device in to a PLUR server, or check the tokens you have

USAGE
  plur login <host>              Sign in with the device flow and save the server
  plur login <host> --no-open    Print the sign-in page and code; do not open a browser
  plur login <host> --timeout N  Stop waiting for approval after N seconds
  plur login <host> --remove-stale
                                 Also remove an entry in config.yaml that holds your
                                 personal scope (config.yaml is backed up first)
  plur login --status            Show enterprise token validity per host
  plur login --status --json     Machine-readable status report

SIGNING IN
  Prints a sign-in page on <host> and a code. Open the page (on any device),
  sign in, and enter the code. The device key the server sends is saved as the
  server's entry in ~/.plur/config.yaml (never printed), with your personal
  scope from the server's /me answer. Nothing is written until the key
  arrives, so ctrl-C changes nothing.

WHAT --status DOES
  For every distinct (url, token) credential in ~/.plur/config.yaml stores:
    - decodes the JWT (display only, unverified): subject, org, expiry
    - live-probes GET <host>/api/v1/me with a short timeout
    - reports VALID / EXPIRING SOON (<7d) / EXPIRED / UNREACHABLE / INVALID
    - lists the scopes mounted locally for that host
  Token values are never printed. Exit code: 0 when all credentials are
  valid, 1 when any is EXPIRED or INVALID (or none are configured).

~/.plur/config.json
  Older versions of \`plur login\` wrote ~/.plur/config.json. It is no longer
  written. A remaining one is moved into config.yaml once (when the server
  still accepts it), with a notice, and set aside under ~/.plur/backups/.
`

// ── Types ────────────────────────────────────────────────────────────────────

interface PlurConfig {
  enterprise?: {
    url: string
    token: string
    username?: string
    scopes?: string[]
    authed_at?: string
  }
  [key: string]: unknown
}

// ── Legacy config.json (read only) ───────────────────────────────────────────

/** `~/.plur/config.json`, written by older `plur login` versions; read only. */
export function plurConfigPath(baseDir?: string): string {
  return join(baseDir ?? homedir(), '.plur', 'config.json')
}

export function readPlurConfig(baseDir?: string): PlurConfig {
  return readConfig(plurConfigPath(baseDir)) as PlurConfig
}

// ── Reload signal ─────────────────────────────────────────────────────────────

export function serverPidPath(baseDir?: string): string {
  return join(baseDir ?? homedir(), '.plur', 'server.pid')
}

/**
 * Say how a running MCP server picks up the new key. Nothing is signalled:
 * ~/.plur/server.pid is never removed, so its PID may name an unrelated
 * process by now (SIGUSR1 kills most processes and opens Node's debugger in
 * others), and no server acts on a reload request. The key is already saved;
 * a server started from now on reads it.
 */
export function signalReload(baseDir?: string): string {
  return existsSync(serverPidPath(baseDir))
    ? 'key saved — restart PLUR in your tools (or start a new session) to use it'
    : 'no running server detected (no PID file) — token saved, will be picked up on next start'
}

// ── OAuth device flow (RFC 8628) ─────────────────────────────────────────────
// The client lives in core, shared with the Claude Desktop extension's
// `plur-mcp desktop` (#1979); re-exported here for callers and tests.
export {
  requestDeviceCode, pollForToken, deviceSignIn, DEVICE_CLIENT_ID, DEVICE_KEY_RE,
  type DeviceCodeResponse, type TokenResponse, type DeviceSignInOptions, type DeviceSignInResult,
} from '@plur-ai/core'

// ── Token status ──────────────────────────────────────────────────────────────

/** Live `/me` probe budget for --status — short: a status readout must not hang. */
export const STATUS_PROBE_TIMEOUT_MS = 3000

/** Days-to-expiry below which a valid token is flagged EXPIRING SOON. */
export const EXPIRING_SOON_DAYS = 7

export type TokenStatusLabel = 'VALID' | 'EXPIRING SOON' | 'EXPIRED' | 'UNREACHABLE' | 'INVALID'

export interface HostTokenStatus {
  url: string
  status: TokenStatusLabel
  /** JWT `sub` (unverified) or, when the probe succeeded, the server's username. */
  subject?: string
  /** JWT org claim (unverified) or the server's org_id. */
  org?: string
  tokenExpiresAt?: string
  tokenExpiresInDays?: number | null
  /** Human-readable relative expiry: "expires in 23d" / "EXPIRED 3d ago". */
  expiry: string
  probe: {
    /** False when the probe was skipped (token already expired locally). */
    probed: boolean
    reachable?: boolean
    /** Scopes the server reports granted to this token (probe ok only). */
    grantedScopes?: number
    reason?: string
  }
  /** Scopes mounted locally (config.yaml stores) for this (url, token) group. */
  mountedScopes: string[]
  remediation?: string
}

export interface LoginStatusReport {
  hosts: HostTokenStatus[]
  /** A `plur login`-written ~/.plur/config.json token not mounted as a store —
   *  it has no consumers on the recall path, so flag it instead of probing it. */
  legacyLogin?: { url: string; mounted: boolean }
  /** True when at least one credential is configured and none is EXPIRED/INVALID. */
  ok: boolean
}

/**
 * Classify one probed credential. EXPIRED means the JWT itself is past its
 * `exp` (locally decodable — the strongest signal); INVALID means the server
 * rejected a token that is not visibly expired (revoked, wrong, or opaque);
 * UNREACHABLE is a network-class failure and deliberately NOT an auth verdict.
 */
export function classifyTokenStatus(h: Pick<RemoteHealth, 'status' | 'tokenExpiresInDays'>): TokenStatusLabel {
  if (h.status === 'ok') {
    const d = h.tokenExpiresInDays
    return typeof d === 'number' && d >= 0 && d < EXPIRING_SOON_DAYS ? 'EXPIRING SOON' : 'VALID'
  }
  if (h.status === 'auth_expired') {
    return typeof h.tokenExpiresInDays === 'number' && h.tokenExpiresInDays < 0 ? 'EXPIRED' : 'INVALID'
  }
  return 'UNREACHABLE'
}

/** "expires in 23d" / "EXPIRED 3d ago" / opaque-key fallback. */
export function formatRelativeExpiry(days: number | null | undefined): string {
  if (typeof days !== 'number') return 'no expiry claim (not a JWT)'
  if (days < 0) return `EXPIRED ${-days}d ago`
  if (days === 0) return 'expires in <1d'
  return `expires in ${days}d`
}

/**
 * Remediation per label — REUSES the doctor strings (remote-recall.ts) so
 * every surface gives the same instruction: sign in at <host>/auth and re-add
 * via plur_stores_add. Never suggests running `plur login` — enterprise
 * servers have no device-flow endpoints (the doctor strings say so).
 */
function remediationFor(label: TokenStatusLabel, url: string, expiresInDays?: number | null): string | undefined {
  const host = normalizeEndpointUrl(url)
  switch (label) {
    case 'EXPIRED':
    case 'INVALID':
      return doctorRemoteRemediation({ host, status: 'auth_expired' }) ?? undefined
    case 'UNREACHABLE':
      return doctorRemoteRemediation({ host, status: 'unreachable' }) ?? undefined
    case 'EXPIRING SOON':
      return `Token for ${host} expires in ${expiresInDays}d — sign in at ${host}/auth and re-add the store via plur_stores_add before it expires.`
    case 'VALID':
      return undefined
  }
}

/** Build the full --status report from checkRemoteHealth results. Pure. */
export function buildStatusReport(
  health: RemoteHealth[],
  legacyLogin?: { url: string; mounted: boolean },
): LoginStatusReport {
  const hosts: HostTokenStatus[] = health.map(h => {
    const status = classifyTokenStatus(h)
    const locallyExpired = typeof h.tokenExpiresInDays === 'number' && h.tokenExpiresInDays < 0
    const probe: HostTokenStatus['probe'] =
      h.status === 'ok'
        ? { probed: true, reachable: true, ...(h.grantedScopes !== undefined ? { grantedScopes: h.grantedScopes } : {}) }
        : h.status === 'auth_expired' && locallyExpired
          ? { probed: false, reason: 'skipped — token already expired' }
          : h.status === 'auth_expired'
            ? { probed: true, reachable: true, ...(h.reason ? { reason: h.reason } : {}) }
            : { probed: true, reachable: false, ...(h.reason ? { reason: h.reason } : {}) }
    // An unset token_env variable is fixed by setting it, not by re-authenticating.
    const remediation = h.misconfigured ? `${h.reason}.` : h.tokenEnvUnset
      ? `Set the environment variable ${h.tokenEnvUnset} where PLUR runs — it holds the token for ${normalizeEndpointUrl(h.url)}.`
      : remediationFor(status, h.url, h.tokenExpiresInDays)
    return {
      url: h.url,
      status,
      ...(h.tokenSubject ?? h.username ? { subject: h.tokenSubject ?? h.username } : {}),
      ...(h.tokenOrg ?? h.orgId ? { org: h.tokenOrg ?? h.orgId } : {}),
      ...(h.tokenExpiresAt ? { tokenExpiresAt: h.tokenExpiresAt } : {}),
      tokenExpiresInDays: h.tokenExpiresInDays ?? null,
      expiry: formatRelativeExpiry(h.tokenExpiresInDays),
      probe,
      mountedScopes: h.scopes,
      ...(remediation ? { remediation } : {}),
    }
  })
  return {
    hosts,
    ...(legacyLogin ? { legacyLogin } : {}),
    ok: hosts.length > 0 && hosts.every(h => h.status !== 'EXPIRED' && h.status !== 'INVALID'),
  }
}

const STATUS_MARK: Record<TokenStatusLabel, string> = {
  'VALID': '✓',
  'EXPIRING SOON': '!',
  'UNREACHABLE': '?',
  'EXPIRED': '✗',
  'INVALID': '✗',
}

/** Human-readable --status lines. Pure (testable); never includes token values. */
export function formatStatusLines(report: LoginStatusReport): string[] {
  const lines: string[] = []
  if (report.hosts.length === 0) {
    lines.push('No enterprise tokens configured (no remote stores in ~/.plur/config.yaml).')
    lines.push('To connect: sign in at your enterprise server\'s /auth page and add the store with `plur stores add --url <server> --scope <scope>`.')
  } else {
    lines.push(`Enterprise token status — ${report.hosts.length} credential(s)`)
    for (const h of report.hosts) {
      lines.push('')
      lines.push(`${STATUS_MARK[h.status]} ${h.url} — ${h.status}`)
      if (h.subject || h.org) {
        lines.push(`    identity: ${h.subject ?? '(unknown)'}${h.org ? ` (org: ${h.org})` : ''}`)
      }
      lines.push(`    token:    ${h.expiry}${h.tokenExpiresAt ? ` (${h.tokenExpiresAt.slice(0, 10)})` : ''}`)
      if (!h.probe.probed) {
        lines.push(`    server:   not probed — token already expired`)
      } else if (h.probe.reachable && (h.status === 'VALID' || h.status === 'EXPIRING SOON')) {
        lines.push(`    server:   reachable — ${h.probe.grantedScopes ?? 0} scope(s) granted`)
      } else if (h.probe.reachable) {
        lines.push(`    server:   reachable — token rejected${h.probe.reason ? ` (${h.probe.reason})` : ''}`)
      } else {
        lines.push(`    server:   unreachable${h.probe.reason ? ` (${h.probe.reason})` : ''}`)
      }
      lines.push(`    mounted:  ${h.mountedScopes.length > 0 ? h.mountedScopes.join(', ') : '(none)'}`)
      if (h.remediation) lines.push(`    fix:      ${h.remediation}`)
    }
  }
  if (report.legacyLogin && !report.legacyLogin.mounted) {
    lines.push('')
    lines.push(`Note: ~/.plur/config.json holds a legacy \`plur login\` token for ${report.legacyLogin.url} that is`)
    lines.push('not mounted as a store — nothing reads it. Sign in at the server\'s /auth page and add the')
    lines.push('store with `plur stores add --url <server> --scope <scope>` instead.')
  }
  return lines
}

/** `plur login --status` — build, print, and exit (0 all valid / 1 otherwise). */
async function runStatus(flags: GlobalFlags): Promise<never> {
  // A status readout writes nothing: no project-store discovery.
  const plur = createPlur(flags, { autoDiscover: false })
  let health: RemoteHealth[] = []
  try {
    health = await plur.checkRemoteHealth({ timeoutMs: STATUS_PROBE_TIMEOUT_MS })
  } catch { /* belt-and-braces: checkRemoteHealth captures per-endpoint failures itself */ }

  // Legacy `plur login`-written token (config.json): note-only — it is not on
  // the recall path, so it is flagged rather than probed.
  let legacyLogin: { url: string; mounted: boolean } | undefined
  const ent = readPlurConfig().enterprise
  if (ent?.url && ent?.token) {
    let mounted = false
    try {
      const key = normalizeEndpointUrl(ent.url)
      mounted = plur.remoteEndpointTokenGroups()
        .some(g => normalizeEndpointUrl(g.url) === key && (g.token ?? '') === ent.token)
    } catch { /* unparseable legacy URL → report as unmounted */ }
    legacyLogin = { url: ent.url, mounted }
  }

  const report = buildStatusReport(health, legacyLogin)
  if (shouldOutputJson(flags)) {
    outputJson(report)
  } else {
    // Primary output of --status — never suppressed by --quiet.
    for (const line of formatStatusLines(report)) outputText(line)
  }
  process.exit(report.ok ? 0 : 1)
}

// ── Args parser ───────────────────────────────────────────────────────────────

export const FLAG_SPEC = {
  help: { flag: '--help', aliases: ['-h'], kind: 'boolean' },
  noOpen: { flag: '--no-open', kind: 'boolean' },
  status: { flag: '--status', kind: 'boolean' },
  removeStale: { flag: '--remove-stale', kind: 'boolean' },
  timeout: { flag: '--timeout', kind: 'string' },
} as const satisfies FlagSpec

export const { FLAGS, FLAGS_WITH_VALUES } = deriveFlags(FLAG_SPEC)

interface ParsedArgs {
  host?: string
  noOpen?: boolean
  timeoutSecs?: number
  status?: boolean
  removeStale?: boolean
  help?: boolean
  error?: string
}

function parseArgs(args: string[]): ParsedArgs {
  const parsed = parseFlags(args, FLAG_SPEC)
  if (parsed.unknown.length > 0) return { error: `unknown flag: ${parsed.unknown[0]}` }
  if (parsed.errorFlag === '--timeout') return { error: '--timeout requires a value (number of seconds)' }
  if (parsed.error) return { error: parsed.error }
  if (parsed.positionals.length > 1) return { error: `unexpected positional argument: ${parsed.positionals[1]}` }
  const out: ParsedArgs = {
    ...(parsed.values.help ? { help: true } : {}),
    ...(parsed.values.noOpen ? { noOpen: true } : {}),
    ...(parsed.values.status ? { status: true } : {}),
    ...(parsed.values.removeStale ? { removeStale: true } : {}),
    ...(parsed.positionals[0] ? { host: parsed.positionals[0] } : {}),
  }
  if (parsed.values.timeout !== undefined) {
    const n = parseInt(parsed.values.timeout, 10)
    if (Number.isNaN(n) || n <= 0) return { error: `--timeout must be a positive integer, got: ${parsed.values.timeout}` }
    out.timeoutSecs = n
  }
  return out
}

// ── Sign-in: write the server entry ──────────────────────────────────────────

async function runSignIn(origin: string, parsed: ParsedArgs, flags: GlobalFlags): Promise<never> {
  // Nothing is written until the key has arrived, been checked and its /me
  // answered; registration is then one locked, atomic write. A ctrl-C before
  // it leaves config.yaml as it was; after it, the entry is complete.
  let saved = false
  process.once('SIGINT', () => {
    outputError(saved
      ? `\nCancelled. ${origin} was already saved to config.yaml.`
      : '\nSign-in cancelled. Nothing was changed.')
    process.exit(130)
  })

  const rerunHint = 'Run `plur login` again.'
  let signedIn: DeviceSignInResult
  try {
    signedIn = await deviceSignIn({
      server: origin,
      deviceName: deviceName(hostname(), process.platform, isWslRelease(release(), process.env)),
      fetch,
      sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
      print: outputText,
      openBrowser: openUrl,
      headless: parsed.noOpen === true || isHeadless(process.env, process.platform),
      rerunHint,
      timeoutSecs: parsed.timeoutSecs,
    })
  } catch (err) {
    outputError(`Error: ${(err as Error).message}`)
    process.exit(1)
  }
  const key = signedIn.key
  // Core logs some server text itself (during registration and the scope
  // refresh); the key is redacted from every line this process prints.
  redactConsoleWith(key)
  const fail = (lines: string[]): never => {
    for (const l of lines) outputError(redactToken(l, key))
    process.exit(1)
  }

  const me = await fetchMe(origin, key)
  if (me.status !== 'ok') {
    fail([
      `Signed in as ${signedIn.username}, but ${origin}/api/v1/me ${me.status === 'rejected' ? `refused the new key (HTTP ${me.httpStatus})` : `did not answer (${me.reason})`},`,
      'so your personal scope is not known. Nothing was changed, and the key from this sign-in was not saved.',
      rerunHint,
    ])
  }
  const personalScope = personalScopeOf(me as Extract<MeAnswer, { status: 'ok' }>)

  const configPath = detectPlurStorage(flags.path).config
  const plur = createPlur(flags, { autoDiscover: false })
  // Every line from here on is redacted with the key: the server's user
  // name, key name, scopes and errors are its own text and could repeat it.
  const say = (line: string): void => outputText(redactToken(line, key))
  let backup: string | undefined
  let result: Awaited<ReturnType<typeof plur.registerEnterpriseServer>>
  try {
    // The backup is taken under registration's config lock, from the file it
    // is about to rewrite, and only when stale entries are removed; a backup
    // that cannot be made owner-only refuses the whole write.
    result = await plur.registerEnterpriseServer(origin, {
      token: key, personalScope, removeStale: parsed.removeStale === true,
      beforeRemove: p => { backup = backupSecretFile(dirname(p), p) },
    })
    saved = true
  } catch (err) {
    if (err instanceof PersonalScopeTakenError) fail(takeoverMessage(err, origin, configPath))
    fail([
      `Signed in, but ${origin} could not be saved: ${(err as Error).message}`,
      'The key from this sign-in was not saved.',
    ])
  }

  say(`Signed in to ${origin} as ${signedIn.username}. Saved as the server's entry in ${configPath} (key "${signedIn.keyName}").`)
  if (result!.removed.length) {
    say(`Removed ${result!.removed.length === 1 ? 'the entry' : 'the entries'} that held ${personalScope}:`)
    for (const h of result!.removed) say(holderLine(h))
    if (backup) say(`The previous config.yaml was saved to ${backup}`)
  }
  // Older entries of this server for other scopes keep their own key (#1730).
  const oldKey = result!.fold.kept_separate.filter(k => k.why === 'different-token' && k.scope.toLowerCase() !== personalScope.toLowerCase()).map(k => k.scope)
  if (oldKey.length) {
    say(`These scopes have their own entries for ${origin} in ${configPath}, with another key, and keep using it: ${oldKey.join(', ')}.`)
    say('To use this sign-in for them, remove those entries.')
  }
  // Registration refuses only a takeover. An entry that keeps serving the
  // personal scope ahead of the new one (an older entry for this server with
  // another key, say) still gets the personal writes: say so, and exit 1.
  let elsewhere: string | undefined
  try {
    const t = resolveScopeTarget(personalScope, loadConfig(configPath).stores ?? [])
    if (t.kind === 'remote' && !(typeof t.entry.url === 'string' && normalizeEndpointUrl(t.entry.url) === normalizeEndpointUrl(origin) && t.entry.token === key)) {
      let where = 'a server'
      try { if (typeof t.entry.url === 'string') where = new URL(t.entry.url).origin } catch { /* unnamed */ }
      elsewhere = `another entry for ${where}${t.entry.token !== key ? ' with another key' : ''}`
    } else if (t.kind === 'local') {
      elsewhere = 'a local store (a path entry)'
    } else if (t.kind === 'conflict') {
      elsewhere = `no server: ${t.servers.length} servers claim it, so personal writes are refused`
    }
  } catch { /* the route could not be read; the entry is saved */ }
  if (elsewhere) {
    for (const l of [
      `Your personal scope ${personalScope} is still served by ${elsewhere} in ${configPath},`,
      `so your personal writes do not use this sign-in.`,
      ...(parsed.removeStale
        ? [`That entry also serves other scopes, so it was left as it is. Remove it (or its ${personalScope} scope) from ${configPath} by hand.`]
        : [`To remove it (config.yaml is backed up first), run:  plur login ${origin} --remove-stale`]),
    ]) outputError(redactToken(l, key))
  }
  let discovery: Awaited<ReturnType<typeof plur.refreshServerScopes>> = []
  try { discovery = await plur.refreshServerScopes({ url: origin }) } catch { /* reported below */ }
  const d = discovery[0]
  if (d?.status === 'ok' || d?.status === 'degraded') {
    say(`Scopes: ${d.scopes.length ? d.scopes.join(', ') : '(none yet)'}`)
    if (d.accepted?.git_host && d.accepted.git_groups.length) {
      say(`Repositories: this server may take saves from ${d.accepted.git_groups.map(g => `${d.accepted!.git_host}/${g}/…`).join(', ')}, in folders you trust. Another host or group needs your yes.`)
    }
    for (const line of describeHeldClaims(plur.heldServerClaims())) say(line)
  } else if (d?.status === 'not_synced') {
    say('Your account is not in the server\'s graph yet; its scopes will be fetched at a later session start.')
  } else {
    say(`Scopes could not be fetched now${d?.error ? ` (${d.error})` : ''}; they are fetched at the next session start.`)
  }
  outputInfo(redactToken(`Server: ${signalReload()}`, key), flags)
  process.exit(elsewhere ? 1 : 0)
}

// ── Main ──────────────────────────────────────────────────────────────────────

export async function run(args: string[], flags: GlobalFlags): Promise<void> {
  const parsed = parseArgs(args)

  if (parsed.error) {
    outputError(`Error: ${parsed.error}\n\n${HELP}`)
    process.exit(1)
  }

  if (parsed.help) {
    outputText(HELP)
    return
  }

  // The host is read first: `plur login <url>` asks the owner's confirmation
  // once, before both the config.json move and the sign-in.
  let origin: string | undefined
  if (!parsed.status && parsed.host) {
    try {
      origin = normaliseHost(parsed.host)
    } catch (err) {
      outputError(`Error: ${(err as Error).message}`)
      process.exit(1)
    }
  }

  // A server entry is a store whose pinned engrams load into every session:
  // under pinning.agents request/deny the owner confirms at a terminal, as
  // for `plur stores add`, before anything is written or the device sign-in
  // starts; core turns away an agent's write (0.24 review rounds 4 and 8).
  const plur = createPlur(flags, { autoDiscover: false })
  let ownerConfirmed = false
  if (origin !== undefined && plur.defaultActor === 'owner') {
    await requirePinPolicyConfirmation(plur, `Sign in to ${origin} and register it as a store (its pinned engrams load into every session)`)
    ownerConfirmed = true
  }

  // A remaining ~/.plur/config.json is moved into config.yaml once. Under
  // request/deny it moves only with the confirmation above; `--status` has no
  // confirmation step, so there it stays for a later `plur login`.
  await migrateLegacyLogin({
    home: homedir(), plur: () => createPlur(flags, { autoDiscover: false }), print: outputError,
    ownerConfirmed: async () => ownerConfirmed,
  })

  // --status: token validity per configured (url, token) credential
  if (parsed.status) {
    await runStatus(flags)
  }

  if (origin === undefined) {
    outputError(`Missing required argument: <host>\n\n${HELP}`)
    process.exit(1)
  }

  outputInfo(`Signing in to ${origin}…`, flags)
  await runSignIn(origin, parsed, flags)
}
