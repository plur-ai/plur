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
 *   PLUR_DESKTOP_KEY_FILE     a file holding the key; with neither, the
 *                             device sign-in (below)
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
 *
 * With a server address and no key, and no entry for that server yet (#1979):
 * the server starts at once and the device sign-in `plur login` uses runs in
 * the background (Claude Desktop may give up on a slow start). The browser is
 * opened at the server's approve page, and until the sign-in is approved every
 * tool call answers with one line: approve at <link>, code <code>. The key
 * that arrives is then applied exactly as a key from the settings (above). A
 * code that expires is replaced on the next tool call.
 */
import { appendFileSync, mkdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { hostname, release } from 'os'
import {
  plurRoot,
  Plur, normalizeEndpointUrl, normaliseHost, redactToken, startDeviceSignIn, finishDeviceSignIn, openUrl, deviceName, isWslRelease,
  type FolderPolicy, type DeviceSignInStart,
  authenticatedFetch, RemoteConfigurationError,
} from '@plur-ai/core'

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
      r = await authenticatedFetch(`${origin}/api/v1/me`, { signal: ctrl.signal, headers: { authorization: `Bearer ${key}`, accept: 'application/json' } }, f)
    } catch (err) {
      if (err instanceof RemoteConfigurationError) throw new DesktopSetupError(`${err.message}.`)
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
  // The rule `plur login` applies: plain http only to this machine, so a key
  // goes over a network only encrypted.
  try { normaliseHost(u.origin) } catch { throw new DesktopSetupError('the server address must start with https:// (http:// only for localhost).') }
  return u.origin
}

export interface DesktopSetupResult {
  /** The folder the server runs in; its folder-map decision covers the Claude Desktop install. */
  folder: string
  /** What the setup did, one line each, for the log. No key appears in them. */
  notes: string[]
  /** Set when the device sign-in is needed: a server address, no key, and no entry for that server yet. */
  signIn?: { origin: string }
}

/**
 * Apply the settings to the PLUR home. Rerun on every start; a start whose
 * settings are already applied writes nothing and makes no request.
 */
export async function prepareDesktop(env: NodeJS.ProcessEnv, opts: { fetch?: typeof fetch; timeoutMs?: number } = {}): Promise<DesktopSetupResult> {
  const s = readDesktopSettings(env)
  const notes: string[] = []
  if (s.remoteOnly && !s.server) throw new DesktopSetupError('remote-only memory needs the server address and key.')
  const { PLUR_PATH } = env
  const plur = new Plur({ path: plurRoot(setting(PLUR_PATH), {}), actor: 'owner', autoDiscover: false })
  try {
    const folder = join(plur.storageRoot, 'claude-desktop')
    mkdirSync(folder, { recursive: true })
    let origin: string | undefined
    if (s.server && !s.key) {
      origin = serverOrigin(s.server)
      // No key: an entry for this server (from an earlier device sign-in, or
      // `plur login`) is used as it is; without one, the sign-in runs once the
      // server is up, and the folder decision waits for it.
      const endpoint = normalizeEndpointUrl(origin)
      if (!plur.remoteEndpointTokenGroups().some(g => normalizeEndpointUrl(g.url) === endpoint)) {
        return { folder, notes, signIn: { origin } }
      }
    } else if (s.server && s.key) {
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
      // The server's scope names go into these errors, and the errors into the log.
      const fail = (m: string): DesktopSetupError => new DesktopSetupError(s.key ? redactToken(m, s.key) : m)
      const granted = teamScopes(plur, origin)
      const grants = `It grants: ${granted.join(', ') || 'no team scope (or its list could not be fetched)'}.`
      const scope = s.scope ?? (granted.length === 1 ? granted[0] : undefined)
      if (!scope) throw fail(`remote-only memory needs a team scope, and the key for ${origin} does not grant exactly one. ${grants} Set the team scope.`)
      if (policy?.mode !== 'remote-only' || policy.scope !== scope) {
        if (!granted.includes(scope)) throw fail(`the key for ${origin} does not grant the team scope ${scope}. ${grants} Change the team scope, or ask the server's admin for access.`)
        try {
          plur.setFolder(folder, { mode: 'remote-only', scope })
        } catch (err) {
          throw fail(`remote-only memory in ${scope} could not be set up: ${(err as Error)?.message ?? err}`)
        }
        notes.push(`memory in Claude Desktop stays on ${origin}, in ${scope}.`)
      }
    } else if (policy?.source !== 'map' || policy.mode === 'remote-only') {
      // Installing the extension is the decision to use memory in Claude
      // Desktop. A later `plur folders set <folder> --off` stays as it is.
      plur.setFolder(folder, { mode: 'on' })
      notes.push('memory is on in Claude Desktop.')
    }
    // Notes carry the server's own words (user name, scopes) and go to the
    // log: redacted, as the errors are, in case a server echoes the key.
    const key = s.key
    return { folder, notes: key ? notes.map(n => redactToken(n, key)) : notes }
  } finally {
    plur.close()
  }
}

/** The team scopes the server entry for `origin` serves. */
function teamScopes(plur: Plur, origin: string): string[] {
  const endpoint = normalizeEndpointUrl(origin)
  return [...new Set(plur.remoteEndpointTokenGroups()
    .filter(g => normalizeEndpointUrl(g.url) === endpoint)
    .flatMap(g => g.scopes)
    .filter(sc => !sc.startsWith('user:')))]
}

type SignInState =
  | { kind: 'idle' }
  | { kind: 'starting'; done: Promise<void> }
  | { kind: 'waiting'; start: DeviceSignInStart }
  | { kind: 'finishing'; done: Promise<void> }
  | { kind: 'done' }
  /** `retry`: the next tool call requests a new code (an expired or refused code, a server that did not answer). */
  | { kind: 'failed'; line: string; retry: boolean }

export interface DesktopSignInDeps {
  fetch?: typeof fetch
  /** Open the approve link in the browser; a failure to open is not fatal (the link is in every tool reply). */
  open?: (url: string) => Promise<boolean>
  /** One line for the log (stderr). */
  log?: (line: string) => void
  deviceName?: string
}

/**
 * The background device sign-in of `plur-mcp desktop` with a server address
 * and no key. {@link begin} requests a code and opens the browser, then polls;
 * {@link gate} is asked before every tool call and answers the one line the
 * call returns instead, or null once the sign-in is complete. The key that
 * arrives is applied by {@link prepareDesktop}, as a key from the settings.
 */
export class DesktopSignIn {
  private state: SignInState = { kind: 'idle' }
  private readonly open: (url: string) => Promise<boolean>
  private readonly log: (line: string) => void

  constructor(private readonly env: NodeJS.ProcessEnv, private readonly origin: string, private readonly deps: DesktopSignInDeps = {}) {
    this.open = deps.open ?? openUrl
    this.log = deps.log ?? (() => {})
  }

  /** Request a code (unless one is pending or the sign-in is complete), open the browser and start polling. Does not wait. */
  begin(): void {
    if (this.state.kind !== 'idle' && !(this.state.kind === 'failed' && this.state.retry)) return
    const done = (async () => {
      let start: DeviceSignInStart
      try {
        start = await startDeviceSignIn({ server: this.origin, deviceName: this.deps.deviceName, fetch: this.deps.fetch, rerunHint: 'It is tried again on the next tool call.' })
      } catch (err) {
        const why = (err as Error)?.message ?? String(err)
        this.log(`sign-in to ${this.origin} could not start: ${why}`)
        this.state = { kind: 'failed', retry: true, line: `Connect PLUR: the sign-in to ${this.origin} could not start (${why}). It is tried again on the next tool call.` }
        return
      }
      this.state = { kind: 'waiting', start }
      this.log(`approve the sign-in at ${start.link}, code ${start.userCode}.`)
      this.open(start.link).then(ok => { if (!ok) this.log('the browser could not be opened; the link is in the tool replies.') }, () => {
        this.log('the browser could not be opened; the link is in the tool replies.')
      })
      void this.poll(start)
    })()
    this.state = { kind: 'starting', done }
  }

  private async poll(start: DeviceSignInStart): Promise<void> {
    let key: string
    let username: string
    try {
      ({ key, username } = await finishDeviceSignIn(start, { fetch: this.deps.fetch, rerunHint: 'A new code is requested on the next tool call.' }))
    } catch (err) {
      if (this.state.kind !== 'waiting' || this.state.start !== start) return
      const why = (err as Error)?.message ?? String(err)
      this.log(`sign-in to ${this.origin} ended: ${why}`)
      // A denial in the browser is the user's answer: no new code until they restart.
      this.state = (err as { code?: string })?.code === 'access_denied'
        ? { kind: 'failed', retry: false, line: 'PLUR is not connected: the sign-in was denied in the browser. To try again, restart Claude Desktop (or turn the PLUR extension off and on).' }
        : { kind: 'failed', retry: true, line: `Connect PLUR: ${why}` }
      return
    }
    const done = (async () => {
      try {
        const r = await prepareDesktop({ ...this.env, PLUR_DESKTOP_KEY: key }, { fetch: this.deps.fetch })
        this.log(redactToken(`approved in the browser by ${username}.`, key))
        for (const n of r.notes) this.log(n)
        this.state = { kind: 'done' }
      } catch (err) {
        const why = redactToken((err as Error)?.message ?? String(err), key)
        this.log(`${why} Change the extension's settings and restart it.`)
        this.state = { kind: 'failed', retry: false, line: `PLUR is not connected: the sign-in was approved, but ${why} Change the extension's settings and restart Claude Desktop.` }
      }
    })()
    this.state = { kind: 'finishing', done }
  }

  /** The one line a tool call answers with while the sign-in is not complete, else null. */
  async gate(): Promise<string | null> {
    let begun = false
    for (;;) {
      const st = this.state
      if (st.kind === 'done') return null
      if (st.kind === 'waiting') return `Connect PLUR: approve at ${st.start.link}, code ${st.start.userCode}`
      if (st.kind === 'starting' || st.kind === 'finishing') { await st.done; continue }
      if (st.kind === 'failed' && (!st.retry || begun)) return st.line
      // Not started, or a code that expired or was refused: one new code, now.
      begun = true
      this.begin()
    }
  }
}

/** The browser opener; PLUR_TEST_URL_OPENER (tests) appends the link to that file instead. */
function desktopOpener(env: NodeJS.ProcessEnv): (url: string) => Promise<boolean> {
  const record = setting(env.PLUR_TEST_URL_OPENER)
  if (!record) return openUrl
  return async url => { appendFileSync(record, `${url}\n`); return true }
}

/** Run the setup, then the stdio server in the extension's folder. A failed setup exits 1 with the reason on stderr. */
export async function runDesktop(): Promise<void> {
  const log = (line: string): void => { process.stderr.write(`[plur] Claude Desktop setup: ${line}\n`) }
  let result: DesktopSetupResult
  try {
    result = await prepareDesktop(process.env)
  } catch (err) {
    log(`${(err as Error)?.message ?? err} The server did not start; change the extension's settings and restart it.`)
    process.exit(1)
  }
  for (const n of result.notes) log(n)
  process.chdir(result.folder)
  let toolGate: (() => Promise<string | null>) | undefined
  if (result.signIn) {
    // Started, not awaited: the server answers Claude Desktop at once.
    const signIn = new DesktopSignIn(process.env, result.signIn.origin, {
      open: desktopOpener(process.env), log,
      deviceName: deviceName(hostname(), process.platform, isWslRelease(release(), process.env)),
    })
    signIn.begin()
    toolGate = () => signIn.gate()
  }
  const { runStdio } = await import('./server.js')
  await runStdio({ toolGate, host: 'claude-desktop' })
}
