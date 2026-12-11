/**
 * Argument parsing and bind planning for `plur ui`.
 *
 * The server itself lives in `@plur-ai/ui/server` — the DeepSeek Harness
 * plugin serves the same viewer, and one implementation beats two that drift.
 * What stays here is the part that is genuinely CLI-shaped: the flags, and
 * what they mean for the socket, the printed URL and the `Host` allowlist.
 * That translation is pure, so it is tested without a socket.
 *
 * @module
 */
import { isIPv6 } from 'node:net'
import { networkInterfaces } from 'node:os'
import { canonicalHostName, isLoopbackName, isUnspecifiedName } from '@plur-ai/ui/server'
import { deriveFlags, parseFlags, type FlagSpec } from '../lib/parse-flags.js'
export { createUiServer, LINKS, type UiServerOptions } from '@plur-ai/ui/server'

export const FLAG_SPEC = {
  port: { flag: '--port', kind: 'string' },
  host: { flag: '--host', kind: 'string' },
  allowHost: { flag: '--allow-host', kind: 'strings' },
  noOpen: { flag: '--no-open', kind: 'boolean' },
} as const satisfies FlagSpec

export const { FLAGS, FLAGS_WITH_VALUES } = deriveFlags(FLAG_SPEC)

/** Options accepted by `plur ui`. */
export interface UiArgs {
  port: number
  /** The bind address or hostname, canonical, without IPv6 brackets. */
  host: string
  /** Extra names the viewer answers to, canonical, without IPv6 brackets. */
  allowHosts: string[]
  open: boolean
}

const DEFAULT_PORT = 7777

/**
 * Validate one host-shaped flag value and fold it to canonical form, the way a
 * browser folds a URL host (`canonicalHostName`), so `listen()`, the printed URL
 * and the `Host` allowlist agree. Anything but a bare hostname or IP literal is
 * refused (the URL parser would silently drop a port or path).
 * @param raw - the flag's value, possibly missing.
 * @param flag - the flag's name, for the error.
 * @returns the canonical name, IPv6 without brackets.
 * @throws when the value is missing or is not a bare hostname or IP literal.
 */
export function parseHostValue(raw: string | undefined, flag: string): string {
  const v = String(raw ?? '').trim()
  // A hostname cannot start with a dash, so a value that does is the next
  // flag: `--host --port 8080` forgot the host and must not bind `--port`.
  if (v === '' || v.startsWith('-')) throw new Error(`${flag} needs a value`)
  const bracketed = v.match(/^\[([^\]]*)\](.*)$/)
  if (v.startsWith('[') && !bracketed) throw new Error(`${flag}: brackets enclose only an IPv6 literal, got "${v}"`)
  const inner = bracketed ? bracketed[1]! : v
  if (isIPv6(inner) && inner.includes('%')) {
    throw new Error(`${flag}: "${v}" carries a zone id, which no browser can put in a URL. Bind the address without it.`)
  }
  if (bracketed) {
    if (!isIPv6(inner)) throw new Error(`${flag}: brackets enclose only an IPv6 literal, got "${v}"`)
    if (bracketed[2] !== '') throw new Error(`${flag} takes no port — use --port. Nothing may follow the closing bracket in "${v}"`)
  } else if (/[\s/\\?#@%]/.test(v)) {
    throw new Error(`${flag} must be a bare hostname or IP address, got "${v}" — no scheme, path, or credentials`)
  } else if (v.includes(':') && !isIPv6(v)) {
    throw new Error(`${flag} takes no port — use --port. Got "${v}"`)
  }
  const canonical = canonicalHostName(v)
  if (canonical === undefined) throw new Error(`${flag}: "${v}" is not a valid hostname or IP address`)
  return canonical
}

/**
 * Parse `plur ui` arguments.
 *
 * @param args - argv after the command name.
 * @returns the resolved options.
 * @throws when `--port` is not a usable TCP port, or a host value is not a
 *   bare hostname or IP literal.
 */
export function parseUiArgs(args: readonly string[]): UiArgs {
  const parsed = parseFlags(args, FLAG_SPEC, { rejectFlagAsValue: false })
  if (parsed.errorFlag === '--port') throw new Error(`--port must be a number between 1 and 65535, got ${String(parsed.errorRaw)}`)
  if (parsed.errorFlag === '--host' || parsed.errorFlag === '--allow-host') throw new Error(`${parsed.errorFlag} needs a value`)
  if (parsed.error) throw new Error(parsed.error)

  let port = DEFAULT_PORT
  if (parsed.values.port !== undefined) {
    const n = Number(parsed.values.port)
    if (!Number.isInteger(n) || n < 1 || n > 65535) {
      throw new Error(`--port must be a number between 1 and 65535, got ${String(parsed.values.port)}`)
    }
    port = n
  }
  // Loopback by default, and only widened explicitly: this serves an entire
  // memory store, so binding 0.0.0.0 by default would
  // hand it to anyone on the network.
  const host = parsed.values.host !== undefined ? parseHostValue(parsed.values.host, '--host') : '127.0.0.1'
  const allowHosts = parsed.values.allowHost.map(raw => {
    const name = parseHostValue(raw, '--allow-host')
    // No client can carry the unspecified address in Host: a browser will
    // not navigate to it, and the server has nothing to match it against.
    if (isUnspecifiedName(name)) throw new Error(`--allow-host: "${name}" is the unspecified address, not a name a client can use`)
    return name
  })
  return { port, host, allowHosts, open: !parsed.values.noOpen }
}

/** What `plur ui` does with its flags: the socket, the URL, the allowlist. */
export interface ViewerPlan {
  /** Handed to `listen()`. Canonical, no brackets. */
  bind: string
  /** The bind reaches past loopback: warn, and never reveal the folder. */
  widened: boolean
  /**
   * Serve the folder-reveal route. Only on a loopback bind, and only when
   * every `--allow-host` is loopback too — a server that answers to a network
   * name is reachable from the network, whatever it is bound to.
   */
  revealFolder: boolean
  /**
   * Ask for an access token: the bind reaches past loopback, or an
   * `--allow-host` names a network name (a proxy or tunnel in front).
   */
  needsToken: boolean
  /** Every name the viewer answers to, beyond the built-in loopback set. */
  allowedHosts: string[]
  /** A host a browser can navigate to, brackets included for IPv6. */
  urlHost: string
}

/** Addresses of every interface that is not loopback. */
function interfaceAddresses(): string[] {
  const out: string[] = []
  for (const addrs of Object.values(networkInterfaces())) {
    for (const a of addrs ?? []) if (!a.internal) out.push(a.address)
  }
  return out
}

/**
 * The host a browser can actually navigate to for a given bind.
 *
 * The unspecified address is reachable at every interface but AT none of
 * them: `http://0.0.0.0/` is not a page. Print the loopback address of the
 * same family instead, which the bind always covers. An IPv6 literal is
 * bracketed — `http://::1:7777/` is not a URL, and `new URL()` refuses it.
 */
export function urlHostFor(bind: string): string {
  const h = canonicalHostName(bind) ?? bind
  if (isUnspecifiedName(h)) return h === '::' ? '[::1]' : '127.0.0.1'
  return h.includes(':') ? `[${h}]` : h
}

/**
 * Decide the socket, the URL and the `Host` allowlist from the parsed flags.
 * The allowlist is: the literal `--host` value (the only way spellings such as
 * `localhost.` pass, since the built-in set treats them as spoofs); every
 * interface address when bound to all interfaces (never the unspecified address);
 * and every `--allow-host` — names are vouched for by the operator, never trusted on request.
 * @param args - the parsed flags.
 * @param deps - the interface enumerator, injectable for tests.
 * @returns the plan.
 */
export function planViewer(
  args: Pick<UiArgs, 'host' | 'allowHosts'>,
  deps: { interfaces?: () => string[] } = {},
): ViewerPlan {
  const bind = canonicalHostName(args.host) ?? args.host
  const extras = args.allowHosts.map(h => canonicalHostName(h) ?? h)
  const widened = !isLoopbackName(bind)
  const revealFolder = !widened && extras.every(isLoopbackName)
  const names = new Set<string>()
  if (isUnspecifiedName(bind)) {
    for (const a of (deps.interfaces ?? interfaceAddresses)()) {
      const c = canonicalHostName(a)
      // Link-local IPv6 needs a zone id to be reachable, and no browser can
      // put one in a URL, so it can never arrive as a Host header. Listing it
      // would only bury the useful names under a dozen fe80:: entries.
      if (c !== undefined && !isUnspecifiedName(c) && !/^fe[89ab][0-9a-f]:/.test(c)) names.add(c)
    }
  } else {
    names.add(bind)
  }
  for (const e of extras) names.add(e)
  return { bind, widened, revealFolder, needsToken: !revealFolder, allowedHosts: [...names], urlHost: urlHostFor(bind) }
}
