import { homedir } from 'os'
import { join } from 'path'

/**
 * The PLUR home: the path given (`--path`), else `PLUR_PATH`, else `~/.plur`.
 * An empty value means "not set": taken as a path it would be the current
 * directory. The one place that reads `PLUR_PATH`.
 */
export function plurRoot(flagPath?: string, env: NodeJS.ProcessEnv = process.env): string {
  return flagPath || env.PLUR_PATH || join(homedir(), '.plur')
}
