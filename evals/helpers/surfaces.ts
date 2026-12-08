// Cross-surface matrix driver for promise evals.
//
// Lets one eval assert the same invariant across `core` (Plur API), `cli`
// (packages/cli run from source in a child process), `mcp` (packages/mcp over
// InMemoryTransport), and `hooks` (hook-inject child process) against an
// isolated store.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Plur } from '../../packages/core/src/index.js'
import { setEmbeddingsEnabled } from '../../packages/core/src/embeddings.js'
import { runSource, type Ran } from './agent-tools-hooks-cli.js'
import { mcpSession, type McpSession } from './agent-tools-hooks-mcp.js'

export type MatrixSurface = 'core' | 'cli' | 'mcp' | 'hooks'

export interface SurfaceLearnOpts {
  scope?: string
  visibility?: 'private' | 'shared'
  commitment?: 'draft' | 'leaning' | 'decided' | 'locked'
  pinned?: boolean
}

export interface SurfaceDriver {
  readonly surface: MatrixSurface
  readonly dir: string
  readonly home: string
  readonly cwd: string
  readonly env: NodeJS.ProcessEnv
  /** Direct handle to the underlying store (for inspecting disk state / preconditions). */
  openCore(): Promise<Plur>
  learn(statement: string, opts?: SurfaceLearnOpts): Promise<{ id?: string; raw: unknown }>
  recall(query: string, opts?: { scope?: string; limit?: number }): Promise<{ texts: string[]; raw: unknown }>
  inject(prompt: string, opts?: { scope?: string; budget?: number }): Promise<{ text: string; raw: unknown }>
  forget(idOrQuery: string, opts?: { force?: boolean }): Promise<{ ok: boolean; raw: unknown }>
  cleanup(): Promise<void>
}

function makeEnv(home: string, dir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    TMPDIR: join(home, 'tmp'),
    XDG_CONFIG_HOME: join(home, '.config'),
    PLUR_PATH: dir,
    PLUR_DISABLE_EMBEDDINGS: '1',
    PLUR_REMOTE_RECALL: 'off',
    PLUR_TELEMETRY: '',
  }
  for (const k of ['PLUR_BACKEND', 'PLUR_POSTGRES_URL', 'CLAUDE_SESSION_ID', 'PLUR_HOOK_HYBRID']) {
    delete env[k]
  }
  return env
}

/**
 * Open a fresh, isolated store driven through `surface`.
 * Every surface runs from source (never dist) so planted bugs take effect
 * without a rebuild.
 */
export async function openSurface(
  surface: MatrixSurface,
  opts: { config?: string; cwd?: string } = {},
): Promise<SurfaceDriver> {
  setEmbeddingsEnabled(false, 'eval: matrix embeddings off')
  const home = realpathSync(mkdtempSync(join(tmpdir(), `plur-surface-${surface}-`)))
  mkdirSync(join(home, 'tmp'), { recursive: true })
  const dir = join(home, '.plur')
  mkdirSync(dir, { recursive: true })
  const cwd = opts.cwd ?? home
  writeFileSync(join(dir, 'config.yaml'), opts.config ?? 'backend: yaml\nembeddings:\n  enabled: false\n')
  writeFileSync(
    join(dir, 'folders.yaml'),
    `version: 1\nfolders:\n  - path: ${JSON.stringify(cwd)}\n    plur: on\n  - path: ${JSON.stringify(process.cwd())}\n    plur: on\n`,
  )
  writeFileSync(join(cwd, '.mcp.json'), JSON.stringify({ mcpServers: { plur: { command: 'plur-mcp' } } }))
  const env = makeEnv(home, dir)

  const openCore = async (): Promise<Plur> => {
    const p = new Plur({ path: dir, autoDiscover: false })
    await p.ready()
    return p
  }

  if (surface === 'core') {
    const plur = await openCore()
    return {
      surface, dir, home, cwd, env, openCore,
      async learn(statement, o = {}) {
        const res = await plur.learn(statement, {
          scope: o.scope ?? 'global',
          visibility: o.visibility,
          commitment: o.commitment,
          pinned: o.pinned,
        } as any)
        return { id: res.id, raw: res }
      },
      async recall(query, o = {}) {
        const res = await plur.recall(query, { scope: o.scope, limit: o.limit })
        return { texts: res.map(e => e.statement), raw: res }
      },
      async inject(prompt, o = {}) {
        const res = await plur.inject(prompt, { scope: o.scope, budget: o.budget })
        const text = [res.directives, res.constraints, res.consider].filter(Boolean).join('\n')
        return { text, raw: res }
      },
      async forget(idOrQuery, o = {}) {
        try {
          const res = await plur.forget(idOrQuery, o.force ? { force: true } : undefined)
          return { ok: Boolean(res), raw: res }
        } catch (err) {
          return { ok: false, raw: String(err) }
        }
      },
      async cleanup() {
        rmSync(home, { recursive: true, force: true })
      },
    }
  }

  if (surface === 'mcp') {
    const sess: McpSession = await mcpSession({
      profile: 'full',
      config: opts.config ?? 'backend: yaml\nembeddings:\n  enabled: false\n',
    })
    return {
      surface, dir: sess.dir, home, cwd: process.cwd(), env: makeEnv(home, sess.dir),
      async openCore() {
        const p = new Plur({ path: sess.dir, autoDiscover: false })
        await p.ready()
        return p
      },
      async learn(statement, o = {}) {
        const res = await sess.call('plur_learn', {
          statement,
          scope: o.scope ?? 'global',
          ...(o.visibility ? { visibility: o.visibility } : {}),
          ...(o.commitment ? { commitment: o.commitment } : {}),
          ...(o.pinned !== undefined ? { pinned: o.pinned } : {}),
        })
        const id = res.json?.id ?? res.text.match(/ENG-[A-Za-z0-9_-]+/)?.[0]
        return { id, raw: res }
      },
      async recall(query, o = {}) {
        const res = await sess.call('plur_recall', {
          query,
          ...(o.scope ? { scope: o.scope } : {}),
          ...(o.limit ? { limit: o.limit } : {}),
        })
        const items: any[] = Array.isArray(res.json?.engrams)
          ? res.json.engrams
          : Array.isArray(res.json?.results)
            ? res.json.results
            : []
        const texts = items.length > 0 ? items.map(e => String(e.statement ?? e)) : (res.text ? [res.text] : [])
        return { texts, raw: res }
      },
      async inject(prompt, o = {}) {
        const res = await sess.call('plur_inject', {
          task: prompt,
          ...(o.scope ? { scope: o.scope } : {}),
          ...(o.budget ? { budget: o.budget } : {}),
        })
        return { text: res.text, raw: res }
      },
      async forget(idOrQuery) {
        const res = await sess.call('plur_forget', { id: idOrQuery })
        return { ok: !res.isError && res.json?.forgotten !== false, raw: res }
      },
      async cleanup() {
        await sess.close()
        rmSync(home, { recursive: true, force: true })
      },
    }
  }

  // `cli` or `hooks`: real child process via tsx against `dir`
  const runCli = (args: string[], input?: string): Ran =>
    runSource('cli', args, { env, cwd, input })

  return {
    surface, dir, home, cwd, env, openCore,
    async learn(statement, o = {}) {
      const args = ['learn', statement, '--scope', o.scope ?? 'global']
      if (o.visibility === 'private') args.push('--private')
      if (o.commitment) args.push('--commitment', o.commitment)
      if (o.pinned) args.push('--pinned')
      const r = runCli(args)
      const id = (r.stdout + '\n' + r.stderr).match(/ENG-[A-Za-z0-9_-]+/)?.[0]
      return { id, raw: r }
    },
    async recall(query, o = {}) {
      const args = ['recall', query]
      if (o.scope) args.push('--scope', o.scope)
      if (o.limit) args.push('--limit', String(o.limit))
      const r = runCli(args)
      return { texts: r.stdout.trim() ? [r.stdout] : [], raw: r }
    },
    async inject(promptText, o = {}) {
      if (surface === 'hooks') {
        const payload = JSON.stringify({
          hook_event_name: 'UserPromptSubmit',
          session_id: `eval-${Date.now()}`,
          prompt: promptText,
          cwd,
        })
        const r = runCli(['hook-inject'], payload)
        let text = ''
        if (r.stdout.trim()) {
          try { text = JSON.parse(r.stdout).hookSpecificOutput?.additionalContext ?? '' } catch { text = r.stdout }
        }
        return { text, raw: r }
      }
      const args = ['inject', promptText]
      if (o.scope) args.push('--scope', o.scope)
      if (o.budget) args.push('--budget', String(o.budget))
      const r = runCli(args)
      return { text: r.stdout, raw: r }
    },
    async forget(idOrQuery) {
      const r = runCli(['forget', idOrQuery])
      return { ok: r.status === 0, raw: r }
    },
    async cleanup() {
      rmSync(home, { recursive: true, force: true })
    },
  }
}
