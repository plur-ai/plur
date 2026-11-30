/**
 * `plur-mcp desktop`: the start command of the Claude Desktop extension
 * (extensions/claude-desktop, an MCP Bundle). Claude Desktop passes the
 * install-time settings as environment variables; this applies them to the
 * PLUR home with the calls `plur login` and `plur folders set` use, then
 * starts the ordinary stdio server in the extension's own folder.
 *
 * Settings (all optional; with none set the extension is local-only):
 *   PLUR_PATH                 PLUR home (default ~/.plur)
 *   PLUR_DESKTOP_SERVER       the organisation's PLUR server address
 *   PLUR_DESKTOP_KEY          its key, or
 *   PLUR_DESKTOP_KEY_FILE     a file holding the key
 *   PLUR_DESKTOP_REMOTE_ONLY  "true": memory stays on the team server
 *   PLUR_DESKTOP_SCOPE        the team scope remote-only memory goes to
 *                             (optional when the key grants exactly one)
 *
 * Claude Desktop has no project folders, so the server runs in a folder of its
 * own, `<PLUR home>/claude-desktop`, and the folder map's decision for that
 * folder is the decision for the whole Claude Desktop install: `remote-only`
 * with the team scope, or `on`. The server binds to it as it binds to any
 * remote-only folder (see folder-remote-only.test.ts).
 *
 * The server entry is the one `plur login` writes: the key checked with
 * GET /api/v1/me, the personal scope taken from that answer, then
 * Plur.registerEnterpriseServer and a scope refresh.
 */
import { mkdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { Plur, normalizeEndpointUrl, redactToken, type FolderPolicy } from '@plur-ai/core'

export interface DesktopSettings {
  server?: string
  key?: string
  remoteOnly: boolean
  scope?: string
}

/** A setting Claude Desktop left unset arrives empty, or as its unexpanded `${user_config.x}` placeholder. */
function setting(v: string | undefined): string | undefined {
  const t = (v ?? '').trim()
  if (t === '' || /^\$\{user_config\.[^}]*\}$/.test(t)) return undefined
  return t
}

export class DesktopSetupError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'DesktopSetupError'
  }
}

/** The extension's settings from its environment. A key file is read here; its content is the key. */
export function readDesktopSettings(env: NodeJS.ProcessEnv): DesktopSettings {
  const server = setting(env.PLUR_DESKTOP_SERVER)
  let key = setting(env.PLUR_DESKTOP_KEY)
  const keyFile = setting(env.PLUR_DESKTOP_KEY_FILE)
  if (!key && keyFile) {
    try {
      key = setting(readFileSync(keyFile, 'utf8'))
    } catch (err) {
      throw new DesktopSetupError(`the key file ${JSON.stringify(keyFile)} could not be read (${(err as NodeJS.ErrnoException)?.code ?? (err as Error)?.message}).`)
    }
  }
  const remoteOnly = (setting(env.PLUR_DESKTOP_REMOTE_ONLY) ?? '').toLowerCase() === 'true'
  return { server, key, remoteOnly, scope: setting(env.PLUR_DESKTOP_SCOPE) }
}

interface MeOk { username: string; orgId: string; scopes: string[] }

/** GET /api/v1/me with the key, as `plur login` asks it (packages/cli/src/enterprise/sign-in-shared.ts). */
async function fetchMe(origin: string, key: string, f: typeof fetch, timeoutMs: number): Promise<MeOk> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    let r: Response
    try {
      r = await f(`${origin}/api/v1/me`, { signal: ctrl.signal, headers: { authorization: `Bearer ${key}`, accept: 'application/json' } })
    } catch (err) {
      throw new DesktopSetupError(`${origin} did not answer (${(err as Error)?.name === 'AbortError' ? 'timed out' : 'network error'}).`)
    }
    if (r.status === 401 || r.status === 403) throw new DesktopSetupError(`${origin} did not accept the key (HTTP ${r.status}).`)
    if (!r.ok) throw new DesktopSetupError(`${origin}/api/v1/me answered HTTP ${r.status}.`)
    const data = await r.json().catch(() => null) as { username?: unknown; org_id?: unknown; scopes?: unknown } | null
    if (typeof data?.username !== 'string' || !data.username || typeof data.org_id !== 'string' || !data.org_id) {
      throw new DesktopSetupError(`${origin}/api/v1/me names no user and organisation.`)
    }
    const scopes = Array.isArray(data.scopes) ? data.scopes.filter((s): s is string => typeof s === 'string') : []
    return { username: data.username, orgId: data.org_id, scopes }
  } finally {
    clearTimeout(timer)
  }
}

/** The personal scope `plur login` registers (personalScopeOf in the CLI). */
function personalScopeOf(me: MeOk): string {
  const want = `user:${me.orgId}:${me.username}`
  return me.scopes.find(s => s.toLowerCase() === want.toLowerCase()) ?? want
}

function serverOrigin(server: string): string {
  let u: URL
  try { u = new URL(server) } catch { throw new DesktopSetupError(`the server address ${JSON.stringify(server)} is not a URL.`) }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new DesktopSetupError('the server address must start with https://.')
  if (u.username || u.password) throw new DesktopSetupError('the server address carries a user name or password; put the key in the key setting.')
  return u.origin
}

export interface DesktopSetupResult {
  /** The folder the server runs in; its folder-map decision covers the Claude Desktop install. */
  folder: string
  /** What the setup did, one line each, for the log. No key appears in them. */
  notes: string[]
}

/**
 * Apply the settings to the PLUR home. Rerun on every start; a start whose
 * settings are already applied writes nothing and makes no request.
 */
export async function prepareDesktop(env: NodeJS.ProcessEnv, opts: { fetch?: typeof fetch; timeoutMs?: number } = {}): Promise<DesktopSetupResult> {
  const s = readDesktopSettings(env)
  const notes: string[] = []
  if (s.remoteOnly && !s.server) throw new DesktopSetupError('remote-only memory needs the server address and key.')
  if (s.server && !s.key) throw new DesktopSetupError('a server address is set but no key (set the key, or a key file).')
  const plur = new Plur({ path: setting(env.PLUR_PATH), actor: 'owner', autoDiscover: false })
  try {
    const folder = join(plur.storageRoot, 'claude-desktop')
    mkdirSync(folder, { recursive: true })
    let origin: string | undefined
    if (s.server && s.key) {
      origin = serverOrigin(s.server)
      const key = s.key
      const redact = (m: string): string => redactToken(m, key)
      const endpoint = normalizeEndpointUrl(origin)
      const signedIn = plur.remoteEndpointTokenGroups().some(g => normalizeEndpointUrl(g.url) === endpoint && g.token === key)
      if (!signedIn) {
        try {
          const me = await fetchMe(origin, key, opts.fetch ?? fetch, opts.timeoutMs ?? 10_000)
          const personalScope = personalScopeOf(me)
          await plur.registerEnterpriseServer(origin, { token: key, personalScope, actor: 'owner' })
          notes.push(`signed in to ${origin} as ${me.username} (${personalScope}).`)
          const d = (await plur.refreshServerScopes({ url: origin }).catch(() => []))[0]
          notes.push(d && (d.status === 'ok' || d.status === 'degraded')
            ? `scopes: ${d.scopes.length ? d.scopes.join(', ') : '(none yet)'}.`
            : 'scopes could not be fetched now; they are fetched at the next start.')
        } catch (err) {
          throw new DesktopSetupError(redact(`sign-in to ${origin} failed: ${(err as Error)?.message ?? err}`))
        }
      }
    }

    let policy: FolderPolicy | undefined
    try { policy = plur.resolveFolderPolicy(folder) } catch { policy = undefined }
    if (s.remoteOnly && origin) {
      const scope = s.scope ?? onlyTeamScope(plur, origin)
      if (!scope) {
        throw new DesktopSetupError(`remote-only memory needs a team scope, and the key for ${origin} does not grant exactly one. Set the team scope.`)
      }
      if (policy?.mode !== 'remote-only' || policy.scope !== scope) {
        try {
          plur.setFolder(folder, { mode: 'remote-only', scope })
        } catch (err) {
          throw new DesktopSetupError(`remote-only memory in ${scope} could not be set up: ${(err as Error)?.message ?? err}`)
        }
        notes.push(`memory in Claude Desktop stays on ${origin}, in ${scope}.`)
      }
    } else if (policy?.source !== 'map' || policy.mode === 'remote-only') {
      // Installing the extension is the decision to use memory in Claude
      // Desktop. A later `plur folders set <folder> --off` stays as it is.
      plur.setFolder(folder, { mode: 'on' })
      notes.push('memory is on in Claude Desktop.')
    }
    return { folder, notes }
  } finally {
    plur.close()
  }
}

/** The team scope the server entry for `origin` serves, when there is exactly one. */
function onlyTeamScope(plur: Plur, origin: string): string | undefined {
  const endpoint = normalizeEndpointUrl(origin)
  const scopes = new Set(plur.remoteEndpointTokenGroups()
    .filter(g => normalizeEndpointUrl(g.url) === endpoint)
    .flatMap(g => g.scopes)
    .filter(sc => !sc.startsWith('user:')))
  return scopes.size === 1 ? [...scopes][0] : undefined
}

/** Run the setup, then the stdio server in the extension's folder. A failed setup exits 1 with the reason on stderr. */
export async function runDesktop(): Promise<void> {
  let result: DesktopSetupResult
  try {
    result = await prepareDesktop(process.env)
  } catch (err) {
    process.stderr.write(`[plur] Claude Desktop setup: ${(err as Error)?.message ?? err} The server did not start; change the extension's settings and restart it.\n`)
    process.exit(1)
  }
  for (const n of result.notes) process.stderr.write(`[plur] Claude Desktop setup: ${n}\n`)
  process.chdir(result.folder)
  const { runStdio } = await import('./server.js')
  await runStdio()
}
