/**
 * The device sign-in client (OAuth 2.0 device flow, RFC 8628) against a PLUR
 * server's `POST /api/v1/auth/device` and `POST /api/v1/auth/token`, shared
 * by `plur login <host>` (packages/cli) and the Claude Desktop extension's
 * `plur-mcp desktop` (packages/mcp). Writes nothing: the key is returned to
 * the caller, which saves it.
 *
 * Moved here from packages/cli/src/commands/login.ts (#1979); the CLI
 * re-exports every name it had.
 */
import { authenticatedFetch, isLoopback, RemoteConfigurationError } from './store/authenticated-fetch.js'

export { isLoopback }

/**
 * The command that opens `url` in the default browser, as an argument array
 * for a no-shell spawn. Windows uses `rundll32 url.dll,FileProtocolHandler`,
 * never `cmd /c start`, which would split a URL at `&`.
 */
export function urlOpener(url: string, plat: NodeJS.Platform = process.platform): [string, string[]] {
  if (plat === 'darwin') return ['open', [url]]
  if (plat === 'win32') return ['rundll32.exe', ['url.dll,FileProtocolHandler', url]]
  return ['xdg-open', [url]]
}

export type FetchFn = typeof fetch


/**
 * Normalise the host to an origin URL (strips trailing slashes and paths).
 * Rejects http:// for non-localhost hosts — enterprise tokens must not travel over plaintext.
 */
export function normaliseHost(host: string): string {
  let origin: string
  try {
    origin = new URL(host).origin
  } catch {
    // If missing scheme, try prepending https://
    try {
      origin = new URL(`https://${host}`).origin
    } catch {
      throw new Error(`Invalid host: ${host}. Provide a full URL, e.g. https://plur.example.com`)
    }
  }
  if (origin === 'null') throw new Error(`Invalid host: ${host}. Provide a full URL, e.g. https://plur.example.com`)
  const parsed = new URL(origin)
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback(parsed.hostname))) {
    throw new Error(`Insecure host: ${host}. Use https:// (http:// is only permitted for localhost).`)
  }
  return origin
}

/** A JSON object body, else undefined (never throws). */
export async function readJson(r: Response): Promise<Record<string, unknown> | undefined> {
  try {
    const v = await r.json() as unknown
    return v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : undefined
  } catch {
    return undefined
  }
}

export type MeAnswer =
  | { status: 'ok'; username: string; orgId: string; scopes: string[] }
  | { status: 'rejected'; httpStatus: number }
  | { status: 'unknown'; reason: string }

/**
 * The system error code of a failed fetch (`ECONNRESET`, `ENOTFOUND`,
 * `UND_ERR_CONNECT_TIMEOUT`), from the error or its cause; only a code-shaped
 * value, never the message (which can quote a server's text).
 */
function fetchErrorCode(err: unknown): string | undefined {
  for (let e = err as { code?: unknown; cause?: unknown } | undefined, i = 0; e && i < 3; e = e.cause as typeof e, i++) {
    if (typeof e.code === 'string' && /^[A-Z][A-Z0-9_]{1,40}$/.test(e.code)) return e.code
  }
  return undefined
}

/**
 * GET /api/v1/me with the key: who the key belongs to. 401/403 → rejected;
 * a network error, a timeout, another status or an answer without a username
 * and org → unknown. Never throws; the reason never carries the key.
 */
export async function fetchMe(origin: string, key: string, opts: { fetch?: FetchFn; timeoutMs?: number } = {}): Promise<MeAnswer> {
  const f = opts.fetch ?? fetch
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? 5_000)
  try {
    const r = await authenticatedFetch(`${origin}/api/v1/me`, {
      signal: ctrl.signal,
      headers: { 'authorization': `Bearer ${key}`, 'accept': 'application/json' },
    }, f)
    if (r.status === 401 || r.status === 403) return { status: 'rejected', httpStatus: r.status }
    if (!r.ok) return { status: 'unknown', reason: `HTTP ${r.status}` }
    const data = await readJson(r)
    const username = data?.username
    const orgId = data?.org_id
    if (typeof username !== 'string' || !username || typeof orgId !== 'string' || !orgId) {
      return { status: 'unknown', reason: 'the answer names no user and org' }
    }
    const scopes = Array.isArray(data!.scopes) ? (data!.scopes as unknown[]).filter((s): s is string => typeof s === 'string') : []
    return { status: 'ok', username, orgId, scopes }
  } catch (err) {
    if (err instanceof RemoteConfigurationError) return { status: 'unknown', reason: err.message }
    if ((err as Error)?.name === 'AbortError') return { status: 'unknown', reason: 'timed out' }
    const code = fetchErrorCode(err)
    return { status: 'unknown', reason: code ? `network error (${code})` : 'network error' }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * The personal scope of a /me answer: the one the server lists for this
 * user (its own spelling), else `user:<org>:<username>`.
 */
export function personalScopeOf(me: { username: string; orgId: string; scopes: string[] }): string {
  const want = `user:${me.orgId}:${me.username}`
  return me.scopes.find(s => s.toLowerCase() === want.toLowerCase()) ?? want
}

// ── Types ────────────────────────────────────────────────────────────────────

export interface DeviceCodeResponse {
  device_code: string
  user_code: string
  verification_uri: string
  /** The page with the code filled in (RFC 8628 §3.3.1); optional, and not sent by every server. */
  verification_uri_complete?: string
  expires_in: number
  interval: number
}

/** The `200` answer of `/api/v1/auth/token`, delivered once. */
export interface TokenResponse {
  access_token: string
  token_type: string
  username: string
  key_id: string
  key_name: string
}

interface TokenErrorResponse {
  error: string
  error_description?: string
}

// ── OAuth device flow (RFC 8628) ─────────────────────────────────────────────

/** The client id the server knows this CLI by. */
export const DEVICE_CLIENT_ID = 'plur-cli'
const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code'
/** User codes: two groups of four consonants (no vowels, no digits). */
const USER_CODE_RE = /^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/
/** A PLUR device key: `plur_sk_` and at least 16 base64url characters. */
export const DEVICE_KEY_RE = /^plur_sk_[A-Za-z0-9_-]{16,}$/
const KEY_RE = DEVICE_KEY_RE
const UNEXPECTED = 'unexpected answer from the server'
/** RFC 8628 §3.5: each slow_down (and a 429 without Retry-After) adds 5 s. */
const SLOW_DOWN_MS = 5_000
/** Longest Retry-After honoured; a longer one is capped so a run cannot hang. */
const RETRY_AFTER_MAX_S = 120
/** Network errors and 5xx answers in a row before the poll gives up. */
const TRANSIENT_MAX = 3
const REQUEST_TIMEOUT_MS = 10_000
const DEFAULT_RERUN_HINT = 'Run `plur login` again.'

export type SleepFn = (ms: number) => Promise<void>

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function lcFirst(s: string): string {
  return s ? s[0].toLowerCase() + s.slice(1) : s
}

/** Retry-After in whole seconds (the form the server sends), capped; else undefined. */
function retryAfterSeconds(r: Response): number | undefined {
  const v = r.headers.get('retry-after')
  if (!v || !/^\d{1,6}$/.test(v.trim())) return undefined
  return Math.min(Number(v.trim()), RETRY_AFTER_MAX_S)
}

/**
 * POST a JSON body and read the JSON answer, both under one timeout: the
 * abort stays armed until the body is read, so a server that sends headers
 * and then trickles the body cannot hold the run (a body cut off by the
 * timeout reads as no JSON).
 */
async function postJson(f: FetchFn, url: string, body: unknown, timeoutMs: number = REQUEST_TIMEOUT_MS): Promise<{ r: Response; data: Record<string, unknown> | undefined }> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const r = await authenticatedFetch(url, {
      method: 'POST',
      signal: ctrl.signal,
      headers: { 'content-type': 'application/json', 'accept': 'application/json' },
      body: JSON.stringify(body),
    }, f)
    return { r, data: await readJson(r) }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * POST /api/v1/auth/device — request device & user codes. A `429` is
 * retried once, after Retry-After (else 5 s); a second one is refused with a
 * plain message.
 */
export async function requestDeviceCode(
  origin: string,
  opts: { deviceName?: string; fetch?: FetchFn; sleep?: SleepFn; rerunHint?: string; requestTimeoutMs?: number } = {},
): Promise<DeviceCodeResponse> {
  const f = opts.fetch ?? fetch
  const pause = opts.sleep ?? sleep
  const url = `${origin}/api/v1/auth/device`
  const body = { client_id: DEVICE_CLIENT_ID, ...(opts.deviceName ? { device_name: opts.deviceName } : {}) }
  for (let attempt = 0; ; attempt++) {
    let r: Response
    let data: Record<string, unknown> | undefined
    try {
      ({ r, data } = await postJson(f, url, body, opts.requestTimeoutMs))
    } catch (err) {
      if (err instanceof RemoteConfigurationError) throw err
      throw new Error(`Could not reach ${origin} (${(err as Error)?.name === 'AbortError' ? 'timed out' : 'network error'}).`)
    }
    if (r.status === 429) {
      if (attempt === 0) {
        await pause((retryAfterSeconds(r) ?? 5) * 1000)
        continue
      }
      throw new Error(`The PLUR server is busy with sign-ins from your network. Wait a minute, then ${lcFirst(opts.rerunHint ?? DEFAULT_RERUN_HINT)}`)
    }
    if (!r.ok) {
      throw new Error(`Device code request failed (HTTP ${r.status}).`)
    }
    if (!data || typeof data.device_code !== 'string' || !data.device_code ||
      typeof data.user_code !== 'string' || typeof data.verification_uri !== 'string') {
      throw new Error('Unexpected response from the device code endpoint.')
    }
    return data as unknown as DeviceCodeResponse
  }
}

/**
 * Poll /api/v1/auth/token until the key arrives, the server refuses, or
 * `timeoutSecs` pass (callers pass the code's `expires_in`). Waits `interval`
 * before each poll; `slow_down` adds 5 s for the rest of the run, a `429`
 * waits its Retry-After once (else counts as slow_down), and up to three
 * network errors or 5xx answers in a row are waited out. Returns the `200`
 * answer as sent; {@link deviceSignIn} checks it. No error message carries
 * the key or a server-supplied text.
 */
export async function pollForToken(
  origin: string,
  deviceCode: string,
  intervalSecs: number,
  timeoutSecs: number,
  onPoll?: () => void,
  opts: { fetch?: FetchFn; sleep?: SleepFn; rerunHint?: string } = {},
): Promise<TokenResponse> {
  const f = opts.fetch ?? fetch
  const pause = opts.sleep ?? sleep
  const rerun = opts.rerunHint ?? DEFAULT_RERUN_HINT
  const url = `${origin}/api/v1/auth/token`
  const limitMs = Math.max(0, timeoutSecs) * 1000
  const started = Date.now()
  let waited = 0
  let intervalMs = (Number.isFinite(intervalSecs) && intervalSecs >= 1 ? intervalSecs : 1) * 1000
  let nextWaitMs: number | undefined
  let transient = 0

  const expired = (): Error => new Error(`Sign-in timed out: the code expired before it was entered. ${rerun}`)
  // Time used: the waits (as asked of `sleep`), or the wall clock if that is
  // more. One deadline: no wait and no request runs past it (a request's
  // timeout is the time left), and no answer that arrives after it counts.
  const remaining = (): number => limitMs - Math.max(Date.now() - started, waited)
  const late = (sent: number): boolean => remaining() <= 0 || waited + (Date.now() - sent) >= limitMs
  for (;;) {
    if (remaining() <= 0) throw expired()
    const ms = Math.min(nextWaitMs ?? intervalMs, remaining())
    nextWaitMs = undefined
    await pause(ms)
    waited += ms
    if (remaining() <= 0) throw expired()
    onPoll?.()

    let r: Response
    let data: Record<string, unknown> | undefined
    const sent = Date.now()
    try {
      ({ r, data } = await postJson(f, url, { grant_type: DEVICE_GRANT, device_code: deviceCode, client_id: DEVICE_CLIENT_ID },
        Math.max(1, Math.min(REQUEST_TIMEOUT_MS, remaining()))))
    } catch (err) {
      if (err instanceof RemoteConfigurationError) throw err
      if (late(sent)) throw expired()
      if (++transient > TRANSIENT_MAX) throw new Error(`Could not reach ${origin} while waiting for the sign-in. ${rerun}`)
      continue
    }
    if (late(sent)) throw expired()
    if (r.status === 429) {
      // Never sooner than the interval: a Retry-After of 0 must not turn the
      // poll into a tight loop against the server.
      const ra = retryAfterSeconds(r)
      if (ra !== undefined) nextWaitMs = Math.max(ra * 1000, intervalMs)
      else intervalMs += SLOW_DOWN_MS
      continue
    }
    if (r.status >= 500) {
      if (++transient > TRANSIENT_MAX) throw new Error(`The server could not complete the sign-in (HTTP ${r.status}). ${rerun}`)
      continue
    }
    transient = 0
    if (r.ok && data && typeof data.access_token === 'string' && data.access_token) {
      return data as unknown as TokenResponse
    }
    const err = (data as TokenErrorResponse | undefined)?.error
    if (err === 'authorization_pending') continue
    if (err === 'slow_down') { intervalMs += SLOW_DOWN_MS; continue }
    if (err === 'access_denied') throw Object.assign(new Error('Sign-in was cancelled in the browser. Nothing was changed.'), { code: 'access_denied' as const })
    if (err === 'expired_token') throw new Error(`The code expired before it was entered. ${rerun}`)
    if (err === 'invalid_grant') throw new Error(`The server no longer knows this sign-in request (already used or unknown). ${rerun}`)
    // Only a code this client knows is named; any other text is the server's
    // and could carry anything, a key included.
    const known = ['invalid_request', 'invalid_client', 'unsupported_grant_type', 'unauthorized_client', 'server_error']
    const named = typeof err === 'string' && known.includes(err) ? `: ${err}` : ''
    throw new Error(`Sign-in failed, ${UNEXPECTED}${named} (HTTP ${r.status}). ${rerun}`)
  }
}

export interface DeviceSignInOptions {
  /** The server's origin (see {@link normaliseHost}). */
  server: string
  deviceName: string
  fetch: FetchFn
  sleep: SleepFn
  print: (line: string) => void
  openBrowser: (url: string) => Promise<boolean>
  headless: boolean
  rerunHint: string
  /** Stop waiting after this many seconds, if sooner than the code's expiry. */
  timeoutSecs?: number
}

export interface DeviceSignInResult {
  key: string
  keyId: string
  keyName: string
  username: string
}

/** A device code the server issued and this client checked; what the user approves. */
export interface DeviceSignInStart {
  /** The server's origin (see {@link normaliseHost}). */
  origin: string
  deviceCode: string
  /** The code the user enters (or sees filled in) on the approve page. */
  userCode: string
  /** `verification_uri`: the approve page, where the code is entered. */
  page: string
  /** The link to give the user: `verification_uri_complete` when the server sent one on its own origin, else {@link page}. */
  link: string
  /** Poll interval in seconds. */
  interval: number
  /** Lifetime of the code in seconds, from {@link issuedAt}. */
  expiresIn: number
  /** `Date.now()` when the code arrived. */
  issuedAt: number
}

/** Minimum length of `device_code` accepted in device sign-in (#1989). */
export const MIN_DEVICE_CODE_LENGTH = 16

function decodePercentOnce(s: string): string {
  try {
    return decodeURIComponent(s)
  } catch {
    return s.replace(/%([0-9a-fA-F]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
  }
}

function linkCarriesDeviceCode(raw: string, parsed: URL, deviceCode: string): boolean {
  const needle = deviceCode.toLowerCase()
  const candidates = new Set<string>([raw, parsed.href, parsed.pathname, parsed.search, parsed.hash])
  for (const val of parsed.searchParams.values()) candidates.add(val)
  for (const initial of candidates) {
    let cur = initial
    for (let pass = 0; pass < 3; pass++) {
      if (cur.toLowerCase().includes(needle)) return true
      const decoded = decodePercentOnce(cur)
      if (decoded === cur) break
      cur = decoded
    }
  }
  return false
}

/**
 * Request a device code and check the answer: a page off the server's own
 * origin, or a code outside the user-code alphabet, is refused. A
 * `verification_uri_complete` off the server's origin is not used (the link
 * falls back to the page, with the code alongside).
 */
export async function startDeviceSignIn(opts: {
  server: string; deviceName?: string; fetch?: FetchFn; sleep?: SleepFn; rerunHint?: string; requestTimeoutMs?: number
}): Promise<DeviceSignInStart> {
  const origin = normaliseHost(opts.server)
  const dev = await requestDeviceCode(origin, { deviceName: opts.deviceName, fetch: opts.fetch, sleep: opts.sleep, rerunHint: opts.rerunHint, requestTimeoutMs: opts.requestTimeoutMs })
  // The code's lifetime runs from here, the browser wait included (whole
  // seconds: the lifetime is given in seconds).
  const issuedAt = Date.now()

  if (!USER_CODE_RE.test(dev.user_code)) throw new Error(UNEXPECTED)
  if (dev.device_code.length < MIN_DEVICE_CODE_LENGTH) throw new Error(UNEXPECTED)
  const onOrigin = (v: unknown): URL | undefined => {
    if (typeof v !== 'string') return undefined
    let u: URL
    try { u = new URL(v) } catch { return undefined }
    // The device code is what the client polls with: a link that carries it
    // (logged, opened in a browser, put in tool replies) would hand it out.
    return u.origin === origin && !u.username && !u.password && !linkCarriesDeviceCode(v, u, dev.device_code) ? u : undefined
  }
  let page: URL
  try { page = new URL(dev.verification_uri) } catch { throw new Error(UNEXPECTED) }
  if (!onOrigin(dev.verification_uri)) {
    throw new Error(`${UNEXPECTED}: the sign-in page is not on ${origin}`)
  }
  const complete = onOrigin(dev.verification_uri_complete)
  return {
    origin,
    deviceCode: dev.device_code,
    userCode: dev.user_code,
    page: page.href,
    link: (complete ?? page).href,
    interval: Number.isFinite(dev.interval) && dev.interval > 0 ? dev.interval : 5,
    expiresIn: Number.isFinite(dev.expires_in) && dev.expires_in > 0 ? dev.expires_in : 600,
    issuedAt,
  }
}

/**
 * Poll for the key of a started sign-in until it arrives, the server turns it down,
 * or the code expires (or `timeoutSecs` pass, if sooner), then check the
 * `200` answer: token_type Bearer, a PLUR device key, the required fields.
 * The key is returned, not printed.
 */
export async function finishDeviceSignIn(start: DeviceSignInStart, opts: {
  fetch?: FetchFn; sleep?: SleepFn; rerunHint?: string; timeoutSecs?: number
} = {}): Promise<DeviceSignInResult> {
  const timeout = opts.timeoutSecs !== undefined ? Math.min(opts.timeoutSecs, start.expiresIn) : start.expiresIn
  const tok = await pollForToken(start.origin, start.deviceCode, start.interval, timeout - Math.floor((Date.now() - start.issuedAt) / 1000), undefined,
    { fetch: opts.fetch, sleep: opts.sleep, rerunHint: opts.rerunHint })

  // These are printed (the user name and key name): no control characters,
  // so a server answer cannot drive the terminal.
  const str = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 256 && !/\p{Cc}/u.test(v)
  if (typeof tok.token_type !== 'string' || tok.token_type.toLowerCase() !== 'bearer' ||
    !KEY_RE.test(tok.access_token) || !str(tok.username) || !str(tok.key_id) || !str(tok.key_name)) {
    throw new Error(UNEXPECTED)
  }
  return { key: tok.access_token, keyId: tok.key_id, keyName: tok.key_name, username: tok.username }
}

/**
 * The device sign-in, shared by `plur login <host>` and `plur-enterprise
 * init`: request a code, print the page and code (a page off the server's own
 * origin, or a code outside the user-code alphabet, is refused before anything is
 * printed), open the page unless headless, poll for the key, and check the
 * `200` answer (token_type Bearer, a PLUR device key, the required fields). Writes
 * nothing; the key is returned, never printed.
 */
export async function deviceSignIn(opts: DeviceSignInOptions): Promise<DeviceSignInResult> {
  const start = await startDeviceSignIn({ server: opts.server, deviceName: opts.deviceName, fetch: opts.fetch, sleep: opts.sleep, rerunHint: opts.rerunHint })

  opts.print(`Go to  ${start.page}  and enter the code  ${start.userCode}`)
  if (!opts.headless) {
    const opened = await opts.openBrowser(start.page).catch(() => false)
    if (opened) opts.print('A browser window was opened. If it did not open, use the page above.')
  }
  opts.print('Waiting for you to approve the sign-in…')

  return finishDeviceSignIn(start, { fetch: opts.fetch, sleep: opts.sleep, rerunHint: opts.rerunHint, timeoutSecs: opts.timeoutSecs })
}

/**
 * Open a URL in the system default browser, best-effort.
 * Returns true if the open command was dispatched, false if unsupported.
 * Uses spawn with an argument array (no shell) to prevent command injection
 * via a server-controlled verification_uri.
 */
export async function openUrl(url: string): Promise<boolean> {
  // Validate scheme — only open http(s) URLs.
  let scheme: string
  try { scheme = new URL(url).protocol } catch { return false }
  if (scheme !== 'http:' && scheme !== 'https:') return false

  const { spawn } = await import('child_process')
  // spawn with an arg array: no shell interpolation, no injection vector.
  const [cmd, cmdArgs] = urlOpener(url)
  return new Promise(resolve => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(cmd, cmdArgs, { detached: true, stdio: 'ignore' })
    } catch {
      resolve(false)
      return
    }
    child.unref()
    child.on('error', () => resolve(false))
    child.on('spawn', () => resolve(true))
  })
}
