/**
 * Reading a workspace's declared PLUR scope.
 *
 * Mirrors `@plur-ai/core`'s own project-store discovery: look for `.plur.yaml`
 * with a `scope:` key, walking up from the session's working directory and
 * stopping at the git root so one project never inherits a parent project's
 * scope.
 *
 * @module
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import yaml from 'js-yaml'

/**
 * Depth ceiling for the upward walk.
 *
 * The walk already stops at a git root or the filesystem root, but a session
 * cwd is host-supplied and this runs on a live agent's path — a bound means a
 * pathological directory tree cannot turn scope resolution into a long
 * synchronous stat storm.
 */
const MAX_DEPTH = 32

/**
 * Read the scope a workspace declares for itself.
 *
 * @param cwd - the session's working directory.
 * @returns the declared scope, or `undefined` when the workspace declares none.
 *   Never throws: an unreadable or malformed file narrows to the configured
 *   default rather than widening, because failing open on a privacy boundary is
 *   the wrong direction to fail.
 */
export async function readWorkspaceScope(cwd: string): Promise<string | undefined> {
  return findWorkspaceScope(cwd)?.scope
}

/** A declared workspace scope and the file that declared it. */
export interface WorkspaceScopeDecl {
  scope: string
  /** The `.plur.yaml` path; trust is checked against its directory. */
  file: string
}

/**
 * {@link readWorkspaceScope}, also returning which file declared the scope.
 *
 * @param cwd - the session's working directory.
 * @returns the declaration, or `undefined`. Never throws.
 */
export function findWorkspaceScope(cwd: string): WorkspaceScopeDecl | undefined {
  let dir = cwd
  for (let depth = 0; depth < MAX_DEPTH; depth++) {
    try {
      const candidate = join(dir, '.plur.yaml')
      if (existsSync(candidate)) {
        const raw = yaml.load(readFileSync(candidate, 'utf8')) as { scope?: unknown } | null
        const scope = raw?.scope
        // A non-string scope is a malformed file, not an instruction.
        if (typeof scope === 'string' && scope.trim()) return { scope: scope.trim(), file: candidate }
        return undefined
      }
      // Stop at the git root: an inner repository must not inherit an outer
      // project's scope just because it happens to live inside its tree.
      if (existsSync(join(dir, '.git'))) return undefined
    } catch {
      return undefined
    }
    const parent = dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
  return undefined
}

/**
 * The workspace reader the plugin wires: a declared scope is adopted only from a trusted
 * directory (`Plur.isDirectoryTrusted`), and `scope: global` never. Refusals warn once per
 * file and narrow to the default; a throwing check fails closed.
 * @param trusts - is this directory trusted?
 * @param warn - where refusals are reported.
 * @returns a reader with {@link readWorkspaceScope}'s contract.
 */
export function trustedWorkspaceScope(
  trusts: (dir: string) => Promise<boolean> | boolean,
  warn: (msg: string) => void,
  remedy: (dir: string) => Promise<string> | string = dir => `If this project is yours, run: ${trustCommand(dir)}`,
): (cwd: string) => Promise<string | undefined> {
  const warned = new Set<string>()
  const once = (key: string, msg: string) => {
    if (warned.has(key)) return
    warned.add(key)
    try { warn(msg) } catch { /* a warning must never break scope resolution */ }
  }
  return async (cwd: string) => {
    const decl = findWorkspaceScope(cwd)
    if (!decl) return undefined
    const dir = dirname(decl.file)
    if (decl.scope === 'global') {
      once(`global\u0000${decl.file}`,
        `[plur] Ignored scope "global" in ${decl.file} — this plugin never uses the ambient global store; ` +
        'using the workspace default scope instead.')
      return undefined
    }
    let trusted = false
    try {
      trusted = (await trusts(dir)) === true
    } catch {
      trusted = false
    }
    if (trusted) return decl.scope
    let fix: string
    try {
      fix = await remedy(dir)
    } catch {
      fix = `If this project is yours, run: ${trustCommand(dir)}`
    }
    once(decl.file,
      `[plur] Ignored scope "${decl.scope}" in ${decl.file} — ${dir} is not a trusted directory, so the ` +
      `workspace default scope is used instead. ${fix}`)
    return undefined
  }
}

/**
 * One argument of a printed command, or null when no form of it is exact:
 * a command is never offered for a value a shell would expand or change.
 * The rule is core's (`@plur-ai/core` shell.ts `shellArg`); this is a copy,
 * because this file must name a remedy when the engine did not load or is too
 * old to have one. `test/trust-command-parity.test.ts` holds the copy to
 * core's answer for every value.
 * - no line-breaking, control, bidi or zero-width character, and not empty;
 * - bare only for characters no shell reads specially (on Windows also a `~`
 *   inside a word);
 * - POSIX: single quotes, and no command for a straight or curly single
 *   quote, which sh and PowerShell read differently;
 * - Windows: double quotes, and no command for $, backtick, %, !, a double
 *   quote (straight or curly), a trailing backslash or two backslashes in a
 *   row, which cmd, PowerShell or Git Bash would expand or change.
 */
function shellWord(s: string, platform: NodeJS.Platform = process.platform): string | null {
  if (s === '') return null
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/.test(s)) return null
  if (platform === 'win32') {
    if (/[$`%!"\u201c\u201d\u201e]/.test(s) || s.endsWith('\\') || s.includes('\\\\')) return null
    return /^[A-Za-z0-9_./:-][A-Za-z0-9_./:~-]*$/.test(s) ? s : `"${s}"`
  }
  if (/['\u2018-\u201b]/.test(s)) return null
  return /^[A-Za-z0-9_./:-]+$/.test(s) ? s : `'${s}'`
}

/**
 * The trust command that reaches the store this plugin checks:
 * a store configured with `path` (or the plugin's `PLUR_PATH`) is not the one a
 * bare `plur trust <dir>` in the user's shell writes, so it is named.
 */
export function trustCommand(dir: string, storageRoot?: string, platform: NodeJS.Platform = process.platform): string {
  const target = shellWord(dir, platform)
  const custom = storageRoot && resolve(storageRoot) !== resolve(join(homedir(), '.plur'))
  const store = custom ? shellWord(resolve(storageRoot!), platform) : ''
  if (target === null || store === null) return '`plur trust` for that directory, from a terminal (its path cannot be printed as a safe command)'
  return custom ? `plur --path ${store} trust ${target}` : `plur trust ${target}`
}

/** What the engine can do about trust — decides which remedy is honest. */
export type TrustSupport = 'ok' | 'no-engine' | 'no-trust'

/**
 * The sentence after "is not a trusted directory". The gate fails closed when
 * the engine cannot answer, but `plur trust` is suggested only when it can
 * help: an engine without `isDirectoryTrusted` (an older core) never reads the
 * grant, and one that did not load answers nothing.
 */
export function trustRemedy(dir: string, support: TrustSupport, storageRoot?: string): string {
  if (support === 'no-trust') {
    return 'The installed @plur-ai/core cannot check directory trust, so trusting this directory would not ' +
      `change this; upgrade @plur-ai/core, then run: ${trustCommand(dir, storageRoot)}`
  }
  if (support === 'no-engine') {
    return 'The PLUR memory engine did not load, so directory trust cannot be checked; fix that first ' +
      '(the load error was reported when the plugin started).'
  }
  return `If this project is yours, run: ${trustCommand(dir, storageRoot)}`
}
