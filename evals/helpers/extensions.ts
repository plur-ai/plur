// Add-ons for the EXT-* evals, two ways (docs/design/extensions-v1.md, section 8):
//
//   library    an extension object handed to `new Plur({ extensions })`, in this
//              process. Nobody has to approve it; the eval counts its hook calls.
//   installed  a package folder installed and approved with `plur extensions`,
//              then run by the CLI (from source, in a child process). Its code
//              appends a line to a file outside the PLUR home whenever it loads
//              or a hook runs, so "it did not run" is read off that file.
//
// Nothing here imports extension code from core: on a PLUR without extensions
// these evals fail with "the hook was never called" or "no such command", not
// with an import error.
//
// `owner(...)` runs a command at a pseudo-terminal, as the owner does, and types
// an answer when asked. It needs python3, which the eval runner needs anyway.
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Plur } from '../../packages/core/src/index.js'
import { REPO, tsxLoader, type Ran } from './agent-tools-hooks-cli.js'

export const ADDON = 'eval-addon'
export const HOOK_NAMES = ['beforeWrite', 'afterWrite', 'beforeServe', 'rank', 'filterServed', 'afterServe', 'outcome'] as const
export type Hook = typeof HOOK_NAMES[number]

/** The failure message for the precondition every EXT eval has: the add-on's hook really ran. */
export const HOOKS_NOT_RUN = (hook: string, during: string): string =>
  `precondition: the add-on's ${hook} hook should run during ${during}; it was never called, so this says nothing about what PLUR does with its answer (hooks are not connected to saving and reading)`

/** Does an answer say, in words or in a field, that a memory waits for review? A field that says `false` does not count. */
export const marksWaiting = (text: string): boolean => {
  const t = text.replace(/\\"/g, '"').replace(/"\w+":\s*(?:false|null|0)\b/g, '')
  return /\bdraft\b|wait\w*[ _-](?:for|on)[ _-](?:\w+[ _-])?(?:review|approval)|held[ _-]for[ _-](?:\w+[ _-])?(?:review|approval)|review[ _-](?:held|required|pending)|pending[ _-](?:review|approval)|(?:needs|awaiting)[ _-](?:review|approval)/i.test(t)
}

// ---------------------------------------------------------------------------
// Library
// ---------------------------------------------------------------------------

export interface LibraryAddOn {
  extension: Record<string, unknown>
  /** How often each hook was called. */
  calls: Partial<Record<Hook, number>>
  /** What each call was handed, newest last. */
  seen: Array<{ hook: Hook; event: any; ctx: any }>
}

/** An add-on built from hook functions; every call is counted before the function runs. */
export function libraryAddOn(hooks: Partial<Record<Hook, (event: any, ctx: any) => unknown>>, extra: Record<string, unknown> = {}): LibraryAddOn {
  const calls: LibraryAddOn['calls'] = {}
  const seen: LibraryAddOn['seen'] = []
  const wrapped = Object.fromEntries(Object.entries(hooks).map(([name, fn]) => [name, (event: any, ctx: any) => {
    calls[name as Hook] = (calls[name as Hook] ?? 0) + 1
    seen.push({ hook: name as Hook, event, ctx })
    return fn!(event, ctx)
  }]))
  return { extension: { apiVersion: 1, name: ADDON, version: '1.0.0', hooks: wrapped, ...extra }, calls, seen }
}
export const holdEverything = (): LibraryAddOn => libraryAddOn({ beforeWrite: () => ({ hold: true, reason: 'eval: a person looks at this first' }) })

/** A `Plur` on an existing store directory with these add-ons loaded. The embedder stays as the store's opener set it. */
export async function withLibraryExtension(dir: string, ...extensions: unknown[]): Promise<Plur> {
  const plur = new Plur({ path: dir, autoDiscover: false, extensions } as never)
  await plur.ready()
  return plur
}

/** Never answers, and keeps no process alive. */
export const never = (): Promise<never> => new Promise(() => { setTimeout(() => undefined, 60_000).unref() })

// ---------------------------------------------------------------------------
// Installed
// ---------------------------------------------------------------------------

export interface AddOnSource {
  version?: string
  /** Hook name -> the body of `(event, ctx) => { ... }`. `ran(text)` writes a line to the log. */
  hooks?: Partial<Record<Hook, string>>
  /** Code run when the module loads, after the load is logged. */
  onLoad?: string
  permissions?: string[]
  /** Source of the `jobs` array. */
  jobs?: string
}

export interface AddOnHome {
  home: string
  /** The PLUR home. */
  dir: string
  /** A folder where memory is on. */
  work: string
  env: NodeJS.ProcessEnv
  /** Write (or rewrite) the add-on's package folder; returns its path. */
  write(src: AddOnSource): string
  /** `plur <args>` with no terminal, as an agent or a script runs it. */
  cli(args: string[], opts?: { cwd?: string; input?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number }): Promise<Ran>
  /** `plur <args>` at a terminal; `answer` is typed when the command asks to type yes. */
  owner(args: string[], answer?: string, timeoutMs?: number): Promise<Ran>
  /** Install the package folder and approve it, at a terminal. Throws in plain words when PLUR cannot. */
  installApproved(src: AddOnSource): Promise<void>
  /** Lines the add-on's code wrote: `load`, and whatever its hooks logged. */
  log(): string[]
  clearLog(): void
  /** Text of extensions-approved.yaml, '' when there is none. */
  approvals(): string
  cleanup(): void
}

const PTY = `
import os, pty, select, signal, sys, time
answer, limit, argv = sys.argv[1], float(sys.argv[2]), sys.argv[3:]
pid, fd = pty.fork()
if pid == 0:
    os.execvp(argv[0], argv)
out, sent, end, status = b'', False, time.time() + limit, None
while time.time() < end:
    r, _, _ = select.select([fd], [], [], 0.2)
    if r:
        try: data = os.read(fd, 65536)
        except OSError: break
        if not data: break
        out += data
        if not sent and b'type yes' in out.lower().replace(b'"', b''):
            os.write(fd, (answer + '\\n').encode()); sent = True
else:
    os.kill(pid, signal.SIGKILL); status = 'timeout'
_, code = os.waitpid(pid, 0)
sys.stdout.buffer.write(out); sys.stdout.flush()
sys.exit(124 if status else os.waitstatus_to_exitcode(code) & 255)
`

function run(cmd: string, args: string[], o: { env: NodeJS.ProcessEnv; cwd: string; input?: string; timeoutMs: number }): Promise<Ran> {
  const t0 = Date.now()
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { env: o.env, cwd: o.cwd, stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = '', stderr = ''
    child.stdout.on('data', d => { stdout += String(d) })
    child.stderr.on('data', d => { stderr += String(d) })
    child.stdin.on('error', () => undefined)
    const timer = setTimeout(() => child.kill('SIGKILL'), o.timeoutMs)
    child.on('error', e => { clearTimeout(timer); reject(new Error(`could not run ${cmd}: ${e.message}`)) })
    child.on('close', status => { clearTimeout(timer); resolve({ status, stdout, stderr, ms: Date.now() - t0 }) })
    child.stdin.end(o.input ?? '')
  })
}

/** The variables an agent session sets. The owner's own terminal has none of them, whoever runs the evals. */
const AGENT_VARS = ['CLAUDECODE', 'CODEX_SANDBOX', 'CODEX_THREAD_ID', 'CURSOR_AGENT', 'GEMINI_CLI', 'ANTIGRAVITY_AGENT', 'OPENCODE', 'CLAUDE_SESSION_ID', 'PLUR_ACTOR']
export function ownerEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([k]) => !AGENT_VARS.includes(k)))
}

/** `plur <args>` from source at a pseudo-terminal, as the owner runs it; `answer` is typed once, when the command asks to type yes. */
export function plurAtTerminal(args: string[], o: { env: NodeJS.ProcessEnv; cwd: string; answer: string; timeoutMs?: number }): Promise<Ran> {
  const timeoutMs = o.timeoutMs ?? 120_000
  return run('python3', ['-c', PTY, o.answer, String(timeoutMs / 1000), process.execPath, '--import', tsxLoader(), join(REPO, 'packages', 'cli', 'src', 'index.ts'), ...args],
    { env: ownerEnv(o.env), cwd: o.cwd, timeoutMs: timeoutMs + 5000 })
}

export function addOnHome(): AddOnHome {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'plur-eval-addon-')))
  const dir = join(home, '.plur'), work = join(home, 'work'), pkg = join(home, 'package'), log = join(home, 'addon.log')
  for (const d of [dir, work, pkg, join(home, 'tmp')]) mkdirSync(d)
  writeFileSync(join(dir, 'config.yaml'), 'backend: yaml\nembeddings:\n  enabled: false\n', { mode: 0o600 })
  writeFileSync(join(dir, 'folders.yaml'), `version: 1\nfolders:\n  - path: ${JSON.stringify(work)}\n    plur: on\n`)
  const env: NodeJS.ProcessEnv = {
    ...process.env, HOME: home, USERPROFILE: home, TMPDIR: join(home, 'tmp'), XDG_CONFIG_HOME: join(home, '.config'), PLUR_PATH: dir,
    PLUR_BACKEND: '', PLUR_POSTGRES_URL: '', PLUR_TELEMETRY: '', PLUR_DISABLE_EMBEDDINGS: '1', PLUR_REMOTE_RECALL: 'off', PLUR_NO_UPDATE_CHECK: '1',
    npm_config_offline: 'true', npm_config_cache: join(home, '.npm'),
  }
  for (const k of [...AGENT_VARS, 'PLUR_EXTENSIONS']) delete env[k]
  const plur = ['--import', tsxLoader(), join(REPO, 'packages', 'cli', 'src', 'index.ts')]
  const self: AddOnHome = {
    home, dir, work, env,
    write(src) {
      const version = src.version ?? '1.0.0'
      writeFileSync(join(pkg, 'package.json'), JSON.stringify({
        name: ADDON, version, type: 'module', main: 'index.js',
        plur: { extension: { name: ADDON, hooks: Object.keys(src.hooks ?? {}), permissions: src.permissions ?? [] } },
      }))
      writeFileSync(join(pkg, 'index.js'), [
        `import { appendFileSync } from 'node:fs'`,
        `const ran = t => appendFileSync(${JSON.stringify(log)}, t + '\\n')`,
        `ran('load ${version}')`, src.onLoad ?? '',
        `export default { apiVersion: 1, name: ${JSON.stringify(ADDON)}, version: ${JSON.stringify(version)}, hooks: {`,
        ...Object.entries(src.hooks ?? {}).map(([k, body]) => `  async ${k}(event, ctx) { ran('${k}'); ${body} },`),
        `}, jobs: ${src.jobs ?? '[]'} }`,
      ].join('\n'))
      return pkg
    },
    cli: (args, o = {}) => run(process.execPath, [...plur, ...args], { env: { ...env, ...(o.env ?? {}) }, cwd: o.cwd ?? work, input: o.input, timeoutMs: o.timeoutMs ?? 60_000 }),
    owner: (args, answer = 'yes', timeoutMs = 120_000) => plurAtTerminal(args, { env, cwd: work, answer, timeoutMs }),
    async installApproved(src) {
      for (const args of [['extensions', 'add', self.write(src)], ['extensions', 'approve', ADDON]]) {
        const r = await self.owner(args)
        if (r.status !== 0) throw new Error(`precondition: the owner can run "plur ${args.slice(0, 2).join(' ')}" at a terminal; it exited ${r.status}: ${(r.stdout + r.stderr).trim().slice(-400)}`)
      }
      if (!self.approvals().includes(ADDON)) throw new Error('precondition: after the owner approved the add-on, extensions-approved.yaml names it; it does not')
    },
    log: () => existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : [],
    clearLog: () => rmSync(log, { force: true }),
    approvals: () => { const f = join(dir, 'extensions-approved.yaml'); return existsSync(f) ? readFileSync(f, 'utf8') : '' },
    cleanup: () => rmSync(home, { recursive: true, force: true }),
  }
  return self
}

/** A save, a search, an injection and a first message, each as its own `plur` process in `cwd`. */
export async function useMemory(h: AddOnHome, cwd = h.work, env?: NodeJS.ProcessEnv): Promise<Ran[]> {
  const out: Ran[] = []
  for (const [args, input] of [
    [['learn', `the osprey note number ${Date.now()} is about deploys`, '--scope', 'global']],
    [['recall', 'osprey note deploys']],
    [['inject', 'osprey note deploys']],
    [['hook-inject'], JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: `eval-${Date.now()}`, prompt: 'osprey note deploys', cwd })],
  ] as Array<[string[], string?]>) out.push(await h.cli(args, { cwd, input, env }))
  return out
}
