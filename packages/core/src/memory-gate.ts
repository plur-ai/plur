import { realpathSync } from 'fs'
import { homedir } from 'os'
import { isAbsolute, join, resolve } from 'path'
import { folderSetOnCommand } from './folder-ask.js'
import { coversHomeOrRoot, folderMapProblem, folderOffEntries, resolveFolderPolicy, type FolderMapProblem, type FolderPolicy } from './folders.js'
import { loadGitScopeSources } from './git-origin.js'
import { checkOwnerTerminal, type OwnerTerminalIO } from './owner-gate.js'
import { canonicalize } from './project-config.js'
import { escapedText, plurCommand } from './shell.js'

/**
 * The folder decision for a command run in a shell: `plur …`, `claw …` and
 * `plur-mcp packs …`. The MCP server and the editor hooks have their own
 * gates (they know the editor's workspace and can ask the question); this is
 * the same rule for a process whose only folder is the one it was started in.
 *
 * Like the owner check it uses, this is friction, not a security boundary: a
 * program running as the owner can change folder, HOME or the files.
 */
export type MemoryRefusalCode = 'folder-off' | 'folder-undecided' | 'folder-map-unreadable' | 'folder-unresolved'

export interface MemoryRefusal {
  code: MemoryRefusalCode
  /** As the MCP server says it: `off`, or `ask` for a folder nobody decided about. */
  plur: 'off' | 'ask'
  /** The whole refusal in words, with the commands. */
  message: string
  /** The folder, when it is known. */
  folder?: string
  /** The commands that turn memory on (all of them are needed), when each can be printed safely. */
  commands?: string[]
  /** For a broken map: the file, and the line of the problem when there is one. */
  file?: string
  line?: number
}

/**
 * The spellings of the folder a command runs in: the physical one, and the
 * shell's `$PWD` when it names the same folder. `cd ~/work/link` leaves
 * `~/work/link` only in `$PWD`, and an entry for `~/work/*` covers that
 * spelling. A `$PWD` that resolves elsewhere is ignored, and callers take the
 * strictest decision over the spellings, so the variable cannot loosen one.
 */
export function commandFolders(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): string[] {
  const pwd = env.PWD
  if (!pwd || !isAbsolute(pwd) || resolve(pwd) === resolve(cwd)) return [cwd]
  try {
    return realpathSync.native(pwd) === realpathSync.native(cwd) ? [cwd, resolve(pwd)] : [cwd]
  } catch {
    return [cwd]
  }
}

const STRICTNESS: Record<FolderPolicy['mode'], number> = { off: 3, 'remote-only': 2, ask: 1, on: 0 }

/** The strictest policy over {@link commandFolders}, and the spelling it came from. Reads only; throws when one cannot be resolved. */
export function commandFolderPolicy(resolvePolicy: (dir: string) => FolderPolicy, dirs: string[] = commandFolders()): { dir: string; policy: FolderPolicy } {
  return dirs
    .map(dir => ({ dir, policy: resolvePolicy(dir) }))
    .reduce((a, b) => STRICTNESS[b.policy.mode] > STRICTNESS[a.policy.mode] ? b : a)
}

/** What is wrong with the folder map, where, and the repair command: the one wording for surfaces without their own. */
export function folderMapProblemText(problem: FolderMapProblem, root: string): string {
  const repair = plurCommand(['folders', 'repair'], { store: root }) ?? 'plur folders repair (with --path naming your store)'
  const where = problem.line !== undefined ? `line ${problem.line} of ` : ''
  return `PLUR memory is paused: the folder map ${escapedText(problem.file)} ${problem.problem}. Until it is fixed, PLUR cannot tell ` +
    'whether memory is allowed here, so nothing was read from or written to memory. ' +
    (problem.fixable
      ? `To see the problem and repair it, run in a terminal: ${repair}`
      : `Fix ${where}that file by hand, then check it with: ${repair}`)
}

export interface MemoryRefusalOptions {
  /** The PLUR home the command acts on. */
  root: string
  env?: NodeJS.ProcessEnv
  cwd?: string
  io?: OwnerTerminalIO
}

/**
 * Why a memory command must not run in this folder, or null when it may.
 *  - The folder map cannot be read: refused in every folder.
 *  - The folder is off, by any of its spellings: refused, for the owner too.
 *    The map in `~/.plur` counts as well as the one of the store the command
 *    names, so `--path` and PLUR_PATH do not lead around an `off`.
 *  - Nobody decided about the folder: refused unless the owner is typing at a
 *    terminal (the owner check). The home folder, a folder above it and a
 *    filesystem root are not asked about, so memory runs there; nor is the
 *    PLUR home itself, where maintenance is run from.
 * Reads only: no nonce is issued, no file is written and no server is asked.
 */
export function memoryRefusal(opts: MemoryRefusalOptions): MemoryRefusal | null {
  const env = opts.env ?? process.env
  const root = resolve(opts.root)
  let problem: FolderMapProblem | null
  try {
    problem = folderMapProblem(root)
  } catch (err) {
    problem = { file: join(root, 'folders.yaml'), problem: `could not be checked (${(err as Error)?.message ?? err})`, fixable: false }
  }
  if (problem) {
    return {
      code: 'folder-map-unreadable', plur: 'off', file: problem.file,
      ...(problem.line !== undefined ? { line: problem.line } : {}),
      message: folderMapProblemText(problem, root),
    }
  }
  try {
    const dirs = commandFolders(env, opts.cwd ?? process.cwd())
    const off = offRefusal(dirs, [...new Set([root, join(homedir(), '.plur')])])
    if (off) return off
    const gitScopes = loadGitScopeSources(root)
    const { dir, policy } = commandFolderPolicy(d => resolveFolderPolicy(d, { root, readOnly: true, gitScopes }), dirs)
    if (policy.mode !== 'ask' || coversHomeOrRoot(dir) || canonicalize(dir) === canonicalize(root)) return null
    if (env.PLUR_ACTOR !== 'agent' && checkOwnerTerminal({ what: 'Memory', io: { env, ...opts.io } }).ok) return null
    return undecidedRefusal(dir, root)
  } catch (err) {
    return {
      code: 'folder-unresolved', plur: 'off',
      message: `PLUR memory is off here: the decision for this folder could not be looked up (${escapedText((err as Error)?.message ?? String(err))}), ` +
        'so nothing was read from or written to memory. Run plur doctor in a terminal to see why.',
    }
  }
}

function offRefusal(dirs: string[], roots: string[]): MemoryRefusal | null {
  for (const root of roots) {
    const entries = [...new Set(dirs.flatMap(d => folderOffEntries(d, { root, readOnly: true }).map(e => e.path)))]
    if (entries.length === 0) continue
    // An `off` wins over a more specific `on`, so every entry has to change.
    const commands = entries.map(e => plurCommand(['folders', 'set', e, '--on'], { store: root }))
    const printable = commands.every((c): c is string => c !== null)
    return {
      code: 'folder-off', plur: 'off', folder: dirs[0],
      ...(printable ? { commands } : {}),
      message: `PLUR memory is off in this folder (${escapedText(dirs[0])}): your folder map turns it off, so nothing was read from or ` +
        'written to memory. Only the user can turn it back on, from a terminal: ' +
        (printable ? commands.join(' and ')
          : `plur folders set <folder> --on for ${entries.map(e => escapedText(e)).join(', ')} (see plur folders list)`),
    }
  }
  return null
}

/** The folder question's words, without its one-time codes: those are issued by the hooks and the MCP server, which have a session. */
function undecidedRefusal(dir: string, root: string): MemoryRefusal {
  const folder = canonicalize(dir)
  const on = folderSetOnCommand(folder, root)
  const off = on === null ? null : plurCommand(['folders', 'set', folder, '--off'], { store: root })
  return {
    code: 'folder-undecided', plur: 'ask', folder,
    ...(on ? { commands: [on] } : {}),
    message: [
      `[PLUR Memory — no decision for this folder yet, so nothing was read from or written to memory] Folder: ${escapedText(folder)}`,
      ...(on && off ? [
        'Before you continue, ask the user once whether to use PLUR memory in this folder. The user answers by running one of these in a terminal:',
        `- Yes: ${on}`,
        `- Never here: ${off}`,
        '- Not now: run nothing, and carry on without memory.',
      ] : ['This folder cannot be named safely in a command. Tell the user once that PLUR memory stays off here until they set this folder by hand.']),
    ].join('\n'),
  }
}
