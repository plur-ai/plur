/**
 * The one way a PLUR key leaves this machine for a team server. Every request
 * that carries a team key (or the device code that becomes one) goes through
 * {@link authenticatedFetch}; test/authenticated-fetch.test.ts scans the
 * sources for one that does not.
 */

import { PlurError, type PlurErrorCode } from '../errors.js'

/** True for a loopback host (as `URL.hostname` spells it), the only place http:// is allowed. */
export function isLoopback(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]'
}

/**
 * `scheme://host[:port]` of a url, without userinfo, path or query: the only
 * form of a configured url that goes into a log line or a message, since the
 * configured url can carry credentials.
 */
export function safeOrigin(url: string): string {
  try { return new URL(url).origin } catch { return '<invalid url>' }
}

/** The store's address or key has to be changed by the owner; a retry cannot help and says nothing about the host. */
export class RemoteConfigurationError extends PlurError {
  constructor(message: string, code: PlurErrorCode = 'remote_configuration') {
    super(code, message)
    this.name = 'RemoteConfigurationError'
  }
}

/**
 * The request could not be built on this machine (a key or address with
 * characters HTTP does not allow), so nothing was sent and it says nothing
 * about the host. The platform's own message quotes the header value, which is
 * the key, so it is left out.
 */
export class RemoteRequestError extends PlurError {
  constructor(url: string) {
    super('remote_request', `the request to ${safeOrigin(url)} could not be built: the configured key or address has characters HTTP does not allow`)
    this.name = 'RemoteRequestError'
  }
}

/** Plain http to another machine: the key would cross the network readable. Nothing was sent. */
export class InsecureTransportError extends RemoteConfigurationError {
  constructor(url: string) {
    super(insecureTransportMessage(url), 'insecure_transport')
    this.name = 'InsecureTransportError'
  }
}

/** The server answered with a redirect. It was not followed. */
export class RemoteRedirectError extends RemoteConfigurationError {
  constructor(url: string, location: string | null) {
    const from = safeOrigin(url)
    let to = 'an address it did not name'
    try { if (location) to = new URL(location, url).origin } catch { /* not an address */ }
    super(`the team store ${from} redirects to ${to === from ? `another path on ${to}` : to}; PLUR does not follow it with your key. ` +
      'If that is the right address, set it as the url of this store in config.yaml', 'remote_redirect')
    this.name = 'RemoteRedirectError'
  }
}

/** Would a key sent to `url` cross a network unencrypted? */
export function isInsecureTransport(url: string): boolean {
  try {
    const u = new URL(url)
    return u.protocol === 'http:' && !isLoopback(u.hostname)
  } catch { return false }
}

export function insecureTransportMessage(url: string): string {
  return `the team store ${safeOrigin(url)} uses plain http, so PLUR does not send your key to it. ` +
    'Change its url to https:// in config.yaml'
}

const REDIRECTS: ReadonlySet<number> = new Set([301, 302, 303, 307, 308])

/**
 * `fetch` for a request that carries a key. Throws before anything is sent for
 * plain http to another machine, and on a redirect answer instead of following it.
 */
export async function authenticatedFetch(url: string, init: RequestInit, fetchImpl: typeof fetch = fetch): Promise<Response> {
  if (isInsecureTransport(url)) throw new InsecureTransportError(url)
  const guarded: RequestInit = { ...init, redirect: 'manual' }
  // Built here first: fetch's own error for a bad header quotes the key.
  try { new Request(url, guarded) } catch { throw new RemoteRequestError(url) }
  const res = await fetchImpl(url, guarded)
  if (REDIRECTS.has(res.status) || res.type === 'opaqueredirect') {
    void res.body?.cancel().catch(() => {})
    throw new RemoteRedirectError(url, res.headers?.get('location') ?? null)
  }
  return res
}
