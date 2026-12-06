/**
 * The one way PLUR asks git about a folder it does not own (a project it is
 * opened in). Such a folder may hold anything, so neither its files nor its
 * settings get to choose what runs: git is started by absolute path from a
 * PATH directory outside the folder, from a neutral working directory, with
 * the repository's file-monitor program off and without the GIT_* settings
 * of the launching process.
 */
import { accessSync, constants, existsSync, realpathSync, statSync } from 'fs'
import { spawnSync } from 'child_process'
import { homedir } from 'os'
import { delimiter, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'path'

export interface GitProbeResult {
  status: number | null
  stdout: string
  error?: NodeJS.ErrnoException
}

/** The nearest folder at or above `dir` that holds a `.git`, or null. */
export function findGitRoot(dir: string): string | null {
  // Resolve first: a lexical walk up a relative path stops at '.', which would
  // report the caller's cwd repo for a folder that is in no repo at all.
  let current = resolve(dir)
  while (true) {
    if (existsSync(join(current, '.git'))) return current
    const parent = dirname(current)
    if (parent === current) return null
    current = parent
  }
}

function real(path: string): string {
  try { return realpathSync.native(path) } catch { return path }
}

export function within(parent: string, child: string): boolean {
  const rel = relative(parent, child)
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))
}

/**
 * The tree whose programs are not trusted for a question about `folder`: the
 * repository around it, else the folder. Null when that holds the user's
 * home: the programs below it are then the user's own.
 */
function inspectedTree(folder: string): string | null {
  const home = real(homedir())
  const start = real(folder)
  for (let dir = start; ; dir = dirname(dir)) {
    if (within(dir, home)) return within(start, home) ? null : start
    if (existsSync(join(dir, '.git'))) return dir
    if (dirname(dir) === dir) return start
  }
}

/**
 * Absolute path of the git to run for `folder`, or null. Relative and empty
 * PATH entries and those inside the inspected tree are skipped.
 */
export function resolveGit(folder: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const key = Object.keys(env).find(k => (process.platform === 'win32' ? k.toUpperCase() === 'PATH' : k === 'PATH'))
  const tree = inspectedTree(folder)
  for (const raw of (key ? env[key] ?? '' : '').split(delimiter)) {
    const dir = raw.replace(/^"(.*)"$/, '$1')
    if (!isAbsolute(dir)) continue
    if (tree !== null && within(tree, real(dir))) continue
    const file = join(dir, process.platform === 'win32' ? 'git.exe' : 'git')
    try {
      accessSync(file, constants.X_OK)
      if (!statSync(file).isFile()) continue
    } catch { continue }
    // A link outside the folder may still lead back into it.
    if (tree !== null && within(tree, real(file))) continue
    return file
  }
  return null
}

/** Run `git <args>` about `folder`; `ceiling` is the folder git does not look for a repository in or above. No git, a timeout or a failed start is in `error`; nothing is thrown. */
export function probeGit(folder: string, args: string[], opts: { timeout?: number; ceiling?: string } = {}): GitProbeResult {
  const git = resolveGit(folder)
  if (git === null) {
    return { status: null, stdout: '', error: Object.assign(new Error('git not found on PATH'), { code: 'ENOENT' }) }
  }
  const home = homedir()
  const result = spawnSync(git, ['-C', folder, '-c', 'core.fsmonitor=false', ...args], {
    cwd: existsSync(home) ? home : parse(git).root,
    // They belong to the launching process (a git hook, an editor), not to the folder.
    env: {
      ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith('GIT_'))),
      ...(opts.ceiling !== undefined ? { GIT_CEILING_DIRECTORIES: opts.ceiling } : {}),
    },
    encoding: 'utf8',
    timeout: opts.timeout ?? 2000,
    windowsHide: true,
  })
  return { status: result.status, stdout: result.stdout ?? '', ...(result.error ? { error: result.error } : {}) }
}

/**
 * Do two spellings name the same folder? On Windows git prints forward
 * slashes and may print the drive letter in another case.
 */
export function samePath(
  a: string, b: string, platform: NodeJS.Platform = process.platform, resolveReal: (p: string) => string = p => realpathSync.native(p),
): boolean {
  const form = (p: string) => {
    const r = resolveReal(p)
    return platform === 'win32' ? r.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase() : r
  }
  return form(a) === form(b)
}
