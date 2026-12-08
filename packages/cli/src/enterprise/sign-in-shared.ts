/**
 * What `plur login` (commands/login.ts) and the one-time config.json move
 * (enterprise/legacy-login.ts) share: the server origin rule, the
 * `/me` probe and the personal scope it gives, the message for a refused
 * takeover of the personal scope, and the owner-only backup of a file that
 * holds a key. Kept apart so neither of those modules imports the other.
 */
import { readFileSync } from 'fs'
import { join } from 'path'
import { currentWindowsAccount, redactToken, redactTokenDeep, type OwnerOnlyExec, type PersonalScopeTakenError, type ScopeHolder } from '@plur-ai/core'
import { backupWriter } from './backup.js'

// The origin rule, JSON reader, `/me` probe and personal-scope helper belong
// to the shared device sign-in client in core (used by `plur login` and
// `plur-mcp desktop`).
export { normaliseHost, readJson, fetchMe, personalScopeOf, type FetchFn, type MeAnswer } from '@plur-ai/core'

/** How one registered entry is named to the user: origin or path, scope, readonly. */
export function holderLine(h: ScopeHolder): string {
  const where = h.url ?? (h.path ? `path ${h.path}` : '(an entry without url or path)')
  return `  - ${where} (scope ${h.scope}${h.readonly ? ', read-only' : ''}${h.sameServer ? ', this server\'s own entry' : ''})`
}

/**
 * The message for a refused takeover of the personal scope. Names every
 * entry that holds the scope and the command that removes them.
 */
export function takeoverMessage(err: PersonalScopeTakenError, origin: string, configPath: string,
  wording: { lead?: string; notSaved?: string; rerun?: string } = {}): string[] {
  const one = err.holders.length === 1
  const lines = [
    `${wording.lead ?? `Signed in, but ${origin} was not saved:`} your personal scope ${err.personalScope} is already served by`,
    `${one ? 'another entry' : 'other entries'} in ${configPath}:`,
    ...err.holders.map(holderLine),
    `Saving ${origin} would move your personal writes away from ${one ? 'it' : 'them'}. Nothing was changed${wording.notSaved ?? ', and the key from this sign-in was not saved'}.`,
  ]
  if (err.removable) {
    lines.push(
      `To remove ${one ? 'that entry' : 'those entries'} and sign in again (config.yaml is backed up first):`,
      `  plur login ${origin} --remove-stale`,
    )
  } else {
    lines.push(
      `${origin}'s own entry serves your personal scope in another spelling. Remove that spelling from its`,
      `scope, scopes or pinned_scopes in ${configPath}, then ${wording.rerun ?? `run \`plur login ${origin}\` again`}.`,
    )
  }
  return lines
}

/** The host the owner-only protection runs on; tests drive the Windows path. */
export interface BackupHost {
  platform?: NodeJS.Platform
  exec?: OwnerOnlyExec
  account?: string | null
}

/**
 * Copy `source` (a file that holds a key: config.yaml, config.json) to
 * `<root>/backups/<stamp>/<name>` and return the copy's path. The folder and
 * the copy are owner-only from the outset — 0700/0600 on Unix, an owner-only
 * access list on Windows, verified — through the cleanup's backup writer,
 * which uses core's `protectOwnerOnly`. Throws, leaving no copy with
 * content, when that protection cannot be established.
 */
export function backupSecretFile(root: string, source: string, host: BackupHost = {}): string {
  const dir = join(root, 'backups', new Date().toISOString().replace(/[:.]/g, '-'))
  const write = backupWriter(dir, {
    platform: host.platform ?? process.platform,
    exec: host.exec,
    account: host.account !== undefined ? host.account : currentWindowsAccount(process.env),
  })
  return write(source, readFileSync(source))
}

/**
 * From now on, every console line this process prints is redacted with
 * `key`: core logs some server-supplied text itself (scope names, metadata
 * values), and a server could repeat the key there. Returns the undo.
 */
export function redactConsoleWith(key: string): () => void {
  const methods = ['log', 'info', 'warn', 'error', 'debug'] as const
  const saved = methods.map(m => console[m])
  methods.forEach((m, i) => {
    const orig = saved[i]
    console[m] = (...args: unknown[]) => orig(...args.map(a => (typeof a === 'string' ? redactToken(a, key) : a)))
  })
  return () => { methods.forEach((m, i) => { console[m] = saved[i] }) }
}

/** Scrub every form of every known token from `text`. */
export function scrubAll(text: string, tokens: Array<string | undefined>): string {
  let out = String(text)
  for (const t of tokens) if (t) out = redactToken(out, t)
  return out
}

/** Deep copy of `value` with every form of every known token scrubbed. */
export function scrubDeep<T>(value: T, tokens: Array<string | undefined>): T {
  let out = value
  for (const t of tokens) if (t) out = redactTokenDeep(out, t)
  return out
}
