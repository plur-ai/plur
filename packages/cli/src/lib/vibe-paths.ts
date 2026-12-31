import { homedir } from 'os'
import { join, resolve } from 'path'

export function vibeHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.VIBE_HOME ? resolve(env.VIBE_HOME.replace(/^~(?=[\\/]|$)/, homedir())) : join(homedir(), '.vibe')
}
export const vibeConfigPath = (env?: NodeJS.ProcessEnv) => join(vibeHome(env), 'config.toml')
export const vibeHooksPath = (env?: NodeJS.ProcessEnv) => join(vibeHome(env), 'hooks.toml')
