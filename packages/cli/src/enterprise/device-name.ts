/**
 * The device name a sign-in sends (from core), and whether a browser can be
 * opened here. Pure: the caller passes the host name, platform and environment.
 */

// The device name itself is shared with the Claude Desktop extension (#1979).
export { deviceName, isWslRelease, DEVICE_NAME_MAX } from '@plur-ai/core'

/**
 * True when no browser can be opened for the user here: an SSH session
 * (`SSH_CONNECTION` or `SSH_TTY`), or Linux with neither `DISPLAY` nor
 * `WAYLAND_DISPLAY`. The sign-in link and code are printed either way.
 */
export function isHeadless(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): boolean {
  if (env.SSH_CONNECTION || env.SSH_TTY) return true
  return platform === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY
}

/**
 * True in a VS Code Remote-SSH terminal (`SSH_CONNECTION` and
 * `VSCODE_IPC_HOOK_CLI` both set): the tools in that window run on this remote
 * machine, so this is the right place to sign in and install.
 */
export function isVsCodeRemote(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.SSH_CONNECTION && env.VSCODE_IPC_HOOK_CLI)
}
