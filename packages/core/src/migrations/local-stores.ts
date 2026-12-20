import * as fs from 'fs'
import { dirname, resolve } from 'path'
import { readConfig } from '../config.js'
import { findGitRoot, within } from '../git-probe.js'

const realOr = (path: string): string => { try { return fs.realpathSync(path) } catch { return resolve(path) } }

/** `path`: the real file. `lock`: the spelling in config.yaml, which the engine locks. */
export interface LocalStore {
  path: string
  lock: string
  scope: string
  readonly: boolean
  /** In a git work tree other than the PLUR home: a project's file, which only `plur migrate` or a save rewrites. */
  committed: boolean
}

/**
 * The local stores config.yaml names besides the primary one: files that
 * exist, each once. A remote store has no file here and is not migrated.
 */
export function otherLocalStores(engramsPath: string, configPath: string): LocalStore[] {
  const seen = new Set([realOr(engramsPath)])
  const home = realOr(dirname(configPath))
  const out: LocalStore[] = []
  for (const s of readConfig(configPath).config.stores ?? []) {
    if (!s.path || s.url || !fs.existsSync(s.path)) continue
    const path = realOr(s.path)
    if (seen.has(path)) continue
    seen.add(path)
    out.push({ path, lock: s.path, scope: s.scope, readonly: s.readonly === true, committed: !within(home, path) && findGitRoot(dirname(path)) !== null })
  }
  return out
}
