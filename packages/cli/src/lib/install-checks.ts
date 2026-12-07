import { existsSync, readFileSync } from 'fs'
import { isAbsolute } from 'path'
import { canonicalize } from '@plur-ai/core'
import { hooksShapeProblem, isPlurHookSpec } from '@plur-ai/gateway/harness'
import { parseJsonc } from './jsonc.js'

/**
 * Doctor's findings about the installed hooks. Each is a warning with the
 * command that fixes it; `broken` ones mean hooks that do not run, which also
 * fails the overall result. No check throws: a file doctor cannot read is
 * reported by its own check.
 */
export interface InstallWarning {
  result: 'warn'
  check: 'exec-hook-paths' | 'double-hooks' | 'antigravity-hooks' | 'mcp-entry'
  detail: string
  fix: string
  broken: boolean
}

interface Hook { key: string; command: string; args: string[] }

/** PLUR's hooks in a Claude Code settings file; `key` is what each does, wherever its launcher is. */
function plurHooks(path: string): Hook[] {
  let hooks: unknown
  try { hooks = existsSync(path) ? (parseJsonc(readFileSync(path, 'utf8')) as { hooks?: unknown } | null)?.hooks : null } catch { return [] }
  if (!hooks || hooksShapeProblem(hooks)) return []
  return Object.entries(hooks as Record<string, Array<{ matcher?: string; hooks?: Array<{ command?: string; args?: string[] }> }> | null>).flatMap(([event, entries]) =>
    (entries ?? []).flatMap(e => (e.hooks ?? []).filter(isPlurHookSpec).map(h => {
      const args = h.args ?? []
      const line = [h.command ?? '', ...args].join(' ')
      return { key: `${event} ${e.matcher ?? ''} ${line.slice(line.search(/\shook-[a-z0-9]/i))}`, command: h.command ?? '', args }
    })))
}

/** Claude Code's exec-form hooks (Windows) name one node binary and one js file; a Node upgrade removes the first (#1404). */
export function execHookWarnings(files: string[]): InstallWarning[] {
  return [...new Set(files.map(f => canonicalize(f)))].flatMap(file => {
    const gone = [...new Set(plurHooks(file).filter(h => h.args.length > 1).flatMap(h => [h.command, h.args[0]]).filter(p => isAbsolute(p) && !existsSync(p)))]
    return gone.length === 0 ? [] : [{
      result: 'warn' as const, check: 'exec-hook-paths' as const, broken: true, fix: 'run `plur init`',
      detail: `the hooks in ${file} start a file that no longer exists (${gone.join(', ')}), so none of them runs`,
    }]
  })
}

/** The same hook in user and project settings runs twice: an older init put a full set in the repository (#1501). */
export function doubleHookWarnings(userFile: string, projectFile: string): InstallWarning[] {
  if (canonicalize(userFile) === canonicalize(projectFile)) return []
  const user = new Set(plurHooks(userFile).map(h => h.key))
  if (!plurHooks(projectFile).some(h => user.has(h.key))) return []
  return [{
    result: 'warn', check: 'double-hooks', broken: false, fix: 'run `plur init` in this folder',
    detail: `PLUR's hooks are in both ${userFile} and ${projectFile}`,
  }]
}
