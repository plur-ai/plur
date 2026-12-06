import { mkdirSync, readFileSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'
import { atomicWrite } from '@plur-ai/core'

/** The folders `plur init` wrote project files into (`--project`, Cursor), so `plur uninstall` finds them again. */
export const initProjectsPath = (): string => join(homedir(), '.plur', 'bin', 'plur-projects.json')

export function readInitProjects(): string[] {
  try {
    const list: unknown = JSON.parse(readFileSync(initProjectsPath(), 'utf8'))
    return Array.isArray(list) ? list.filter((p): p is string => typeof p === 'string') : []
  } catch { return [] }
}

/** Best effort: without the record, `plur uninstall` still cleans the folder it is run in. */
export function recordInitProject(folder: string): void {
  const known = readInitProjects()
  if (known.includes(folder)) return
  try {
    mkdirSync(join(homedir(), '.plur', 'bin'), { recursive: true })
    atomicWrite(initProjectsPath(), JSON.stringify([...known, folder], null, 2) + '\n')
  } catch { /* see above */ }
}
