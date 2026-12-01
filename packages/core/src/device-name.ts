/**
 * The device name a sign-in sends. Pure: the caller passes the host name and
 * platform. Shared by `plur login` (packages/cli) and the Claude Desktop
 * extension (packages/mcp).
 */

/** Longest device name the server accepts (`/api/v1/auth/device`). */
export const DEVICE_NAME_MAX = 80

const PLATFORM_LABEL: Partial<Record<NodeJS.Platform, string>> = {
  win32: 'Windows',
  darwin: 'macOS',
  linux: 'Linux',
}

/**
 * The characters the server refuses in a device name (it is shown to the
 * approving user): control, format (bidi overrides), surrogate, line and
 * paragraph separator characters. The server's own rule, `deviceNameOf`.
 */
const SERVER_REFUSED = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu

/**
 * `"<host> (Windows|macOS|Linux|Linux (WSL))"`, at most 80 characters (UTF-16
 * units, as the server counts). A long host name is cut so the platform suffix
 * survives, never inside a surrogate pair; the characters the server refuses
 * are dropped from the host name.
 */
export function deviceName(hostname: string, platform: NodeJS.Platform, isWsl: boolean): string {
  const label = platform === 'linux' && isWsl ? 'Linux (WSL)' : PLATFORM_LABEL[platform] ?? platform
  const suffix = ` (${label})`
  const host = hostname.replace(SERVER_REFUSED, '').trim() || 'unknown host'
  const room = Math.max(1, DEVICE_NAME_MAX - suffix.length)
  let cut = ''
  for (const ch of host) {   // whole code points
    if (cut.length + ch.length > room) break
    cut += ch
  }
  return (cut.trim() || 'unknown host').slice(0, room) + suffix
}


/** True under WSL: the kernel release names Microsoft, or WSL set its distro variable. */
export function isWslRelease(osRelease: string, env: NodeJS.ProcessEnv): boolean {
  return /microsoft/i.test(osRelease) || Boolean(env.WSL_DISTRO_NAME)
}
