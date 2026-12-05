/**
 * Where `scope` and `path` come from when the plugin's own config names none (#2002).
 *
 * dsh 0.1.x read a `plur:` section from `$DSH_HOME/settings.yaml`. dsh 0.2.x
 * imports that file once into the profile, renaming it `settings.yaml.imported`,
 * and a section it cannot import — for example because the plugin was not yet
 * mounted — stays only in the renamed file. So a user who followed the 0.1
 * instructions ends up with their scope and store ignored and writes going to
 * `~/.plur`. Order, first match wins:
 *
 *   1. the plugin config (the `plur` row in a profile's `cordis.patch.yml`);
 *   2. the `plur:` section of `$DSH_HOME/settings.yaml`;
 *   3. the same section of `$DSH_HOME/settings.yaml.imported`;
 *   4. `PLUR_PATH` (for `path` only).
 *
 * `PLUR_SCOPE` is not read here: core reads it (`readOperatorScope`, #2003) and
 * the scope resolver ranks it as core does (scope.ts).
 *
 * Nothing here ever produces `global`: an unset scope stays unset and is
 * derived per workspace (scope.ts).
 *
 * @module
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import yaml from 'js-yaml'
import type { Config } from './config.js'

/** Where each of the two settings came from: a file path, an env name, or `plugin config`. */
export interface SettingSources {
  scope?: string
  path?: string
}

/** The settings files, in precedence order. */
const FILES = ['settings.yaml', 'settings.yaml.imported'] as const

/** The non-empty string value of `key` in a file's `plur:` section, if any. */
function fromFile(file: string, key: 'scope' | 'path'): string | undefined {
  try {
    const doc = yaml.load(readFileSync(file, 'utf8')) as { plur?: Record<string, unknown> } | null
    const value = doc?.plur?.[key]
    return typeof value === 'string' && value.trim() ? value.trim() : undefined
  } catch {
    // Missing or malformed: a settings file must never break the mount.
    return undefined
  }
}

/**
 * The dsh home: the launching profile's, else `$DSH_HOME`, else `~/.dsh`.
 * @param profileHome - `ctx.profileContext.home` when dsh launched the profile.
 * @param env - the environment.
 * @returns the directory holding `settings.yaml`.
 */
export function dshHome(profileHome: string | undefined, env: Record<string, string | undefined> = process.env): string {
  return profileHome || env.DSH_HOME || join(homedir(), '.dsh')
}

/**
 * Fill `scope` and `path` from the fallbacks above.
 * @param config - the validated plugin config.
 * @param opts - the dsh home and the environment to read.
 * @returns the config to run with, and where each setting came from.
 */
export function settingsFallback(
  config: Config,
  opts: { home: string; env?: Record<string, string | undefined> },
): { config: Config; sources: SettingSources } {
  const env = opts.env ?? process.env
  const sources: SettingSources = {}
  const out: Config = { ...config }
  const envName = { scope: undefined, path: 'PLUR_PATH' } as const
  for (const key of ['scope', 'path'] as const) {
    if (typeof config[key] === 'string' && config[key]!.trim()) {
      sources[key] = 'plugin config'
      continue
    }
    for (const name of FILES) {
      const file = join(opts.home, name)
      const value = fromFile(file, key)
      if (value !== undefined) {
        out[key] = value
        sources[key] = file
        break
      }
    }
    const name = envName[key]
    if (sources[key] !== undefined || name === undefined) continue
    const value = env[name]?.trim()
    if (value) {
      out[key] = value
      sources[key] = name
    }
  }
  return { config: out, sources }
}
