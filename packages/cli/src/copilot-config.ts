/**
 * GitHub Copilot's user files, shared by Copilot CLI and VS Code's Copilot agent. Copilot runs every `hooks/*.json`, so PLUR's
 * hooks get a file of their own, in the flat `{ version, hooks }` shape Cursor uses.
 */
import { existsSync } from 'fs'
import { homedir, platform } from 'os'
import { join } from 'path'
import type { CursorHookEntry } from './cursor-hooks.js'

export function copilotHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.COPILOT_HOME || join(homedir(), '.copilot')
}
/** Is Copilot CLI or VS Code (stable or Insiders) set up here? VS Code users need not have `~/.copilot` yet. */
export function copilotDetected(): boolean {
  const base = platform() === 'darwin' ? join(homedir(), 'Library', 'Application Support')
    : platform() === 'win32' ? process.env.APPDATA || join(homedir(), 'AppData', 'Roaming')
      : join(homedir(), '.config')
  return [copilotHome(), join(base, 'Code', 'User'), join(base, 'Code - Insiders', 'User')].some(p => existsSync(p))
}

export const copilotHooksPath = (env?: NodeJS.ProcessEnv) => join(copilotHome(env), 'hooks', 'plur.json')
export const copilotMcpPath = (env?: NodeJS.ProcessEnv) => join(copilotHome(env), 'mcp-config.json')
export const copilotInstructionsPath = (env?: NodeJS.ProcessEnv) => join(copilotHome(env), 'copilot-instructions.md')

/**
 * PascalCase event names select the snake_case payload. Never add `PreToolUse`:
 * Copilot denies the tool when that hook cannot start, so a broken PLUR install
 * would block every tool call.
 */
export function buildCopilotHooks(cmd: string): Record<string, CursorHookEntry[]> {
  const hook = (event: string, timeout: number): CursorHookEntry[] => [{ type: 'command', command: `${cmd} hook-host copilot ${event}`, timeout }]
  return { SessionStart: hook('session-start', 25), PostToolUse: hook('post-tool', 10), SessionEnd: hook('session-end', 10) }
}
