/**
 * DeepSeek Harness 0.2.x (#2002): install, settings, first-turn memory, the
 * scope rule and the memory line. Runs on both host lines — the 0.1 line from
 * devDependencies, the 0.2 line with DSH_HOST (see vitest.config.ts).
 */
import { createRequire } from 'node:module'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import Commands from '@deepseek-ai/dsh-commands'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PlurClient } from '../src/client.js'
import { createEngine } from '../src/engine.js'
import { firstTurnMode } from '../src/first-turn.js'
import { apply } from '../src/index.js'
import { createScopeResolver } from '../src/scope.js'
import { settingsFallback } from '../src/settings.js'
import { registerSkills } from '../src/skills.js'
import { cfg } from './helpers/config.js'
import { fakeAgent } from './helpers/agent.js'

// The repository's own semver (root devDependency); it ships no types.
const semver = createRequire(import.meta.url)('semver') as {
  satisfies(version: string, range: string, options?: { includePrerelease?: boolean }): boolean
}

const root = join(import.meta.dirname, '..')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))

const tmp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)))

describe('defect 1: the peer ranges admit both host lines', () => {
  // dsh evaluates peers with includePrerelease (dsh-app-boot plugin-compatibility.ts).
  const admits = (version: string) => Object.entries(pkg.peerDependencies as Record<string, string>)
    .filter(([name]) => name.startsWith('@deepseek-ai/dsh-'))
    .every(([, range]) => semver.satisfies(version, range, { includePrerelease: true }))

  it('admits the verified 0.2 line, 0.2.2-rc.5', () => {
    expect(admits('0.2.2-rc.5')).toBe(true)
  })

  it('still admits the 0.1 line it was built for', () => {
    expect(admits('0.1.0-rc.6')).toBe(true)
    expect(admits('0.1.7')).toBe(true)
  })

  it('does not claim a line nobody verified (0.3)', () => {
    expect(admits('0.3.0')).toBe(false)
  })

  it('admits the Cordis 4.1 that 0.2.x ships', () => {
    expect(semver.satisfies('4.1.0', pkg.peerDependencies['@deepseek-ai/cordis'])).toBe(true)
  })
})

describe('defect 4: scope and path from where 0.2.x leaves them', () => {
  let home: string
  beforeEach(() => { home = tmp('plur-dshhome-') })
  afterEach(() => { rmSync(home, { recursive: true, force: true }) })

  const write = (file: string, text: string) => writeFileSync(join(home, file), text)

  it('reads the plur section 0.2.x renamed to settings.yaml.imported', () => {
    write('settings.yaml.imported', 'plur:\n  scope: project:acme\n  path: /stores/acme\n')
    const { config, sources } = settingsFallback(cfg({}), { home, env: {} })
    expect(config.scope).toBe('project:acme')
    expect(config.path).toBe('/stores/acme')
    expect(sources.scope).toBe(join(home, 'settings.yaml.imported'))
  })

  it('prefers a live settings.yaml (0.1.x) over the imported copy', () => {
    write('settings.yaml', 'plur:\n  scope: project:live\n')
    write('settings.yaml.imported', 'plur:\n  scope: project:old\n')
    expect(settingsFallback(cfg({}), { home, env: {} }).config.scope).toBe('project:live')
  })

  it('never overrides the plugin config (cordis.patch.yml wins)', () => {
    write('settings.yaml.imported', 'plur:\n  scope: project:file\n  path: /from/file\n')
    const { config, sources } = settingsFallback(cfg({ scope: 'project:row', path: '/from/row' }), { home, env: { PLUR_SCOPE: 'project:env' } })
    expect(config.scope).toBe('project:row')
    expect(config.path).toBe('/from/row')
    expect(sources.scope).toBe('plugin config')
  })

  it('honours PLUR_PATH as the last fallback', () => {
    const { config, sources } = settingsFallback(cfg({}), { home, env: { PLUR_PATH: '/env/store' } })
    expect(config.path).toBe('/env/store')
    expect(sources.path).toBe('PLUR_PATH')
  })

  it('leaves PLUR_SCOPE to core\'s own reader (readOperatorScope), not a second one here', () => {
    const { config, sources } = settingsFallback(cfg({}), { home, env: { PLUR_SCOPE: 'project:env' } })
    expect(config.scope).toBeUndefined()
    expect(sources.scope).toBeUndefined()
  })

  it('ignores a malformed file, a missing section and non-string values', () => {
    write('settings.yaml', 'plur: [unclosed\n')
    write('settings.yaml.imported', 'plur:\n  scope: 42\n  path: ""\n')
    const { config } = settingsFallback(cfg({}), { home, env: {} })
    expect(config.scope).toBeUndefined()
    expect(config.path).toBeUndefined()
  })

  it('leaves the scope unset (derived per workspace) when nothing names one — never global', () => {
    const { config, sources } = settingsFallback(cfg({}), { home, env: {} })
    expect(config.scope).toBeUndefined()
    expect(sources.scope).toBeUndefined()
  })

  it('apply() reads $DSH_HOME and /plur says where the scope came from', async () => {
    write('settings.yaml.imported', 'plur:\n  scope: project:imported\n')
    vi.stubEnv('DSH_HOME', home)
    try {
      const ctx = new Context() as Context & Record<string, any>
      ctx.plugin(SystemPrompt, {})
      ctx.plugin(Tools, {})
      ctx.plugin(Commands, {} as never)
      await new Promise(r => setTimeout(r, 200))
      ctx.skills = { register: () => () => {} } as never
      ctx.plugin({ name: 'plur', inject: ['systemPrompt', 'tools'], apply: (c: Context) => apply(c, cfg({}), {}) } as never, {} as never)
      await new Promise(r => setTimeout(r, 200))
      const agent = fakeAgent('a', home)
      const definition = ctx.commands.find(agent, 'plur')!
      const result = await definition.handler({ commandId: 'cmd-1' as never, agent, rawInput: '', signal: new AbortController().signal })
      const text = String(result.text)
      expect(text).toContain('scope: project:imported')
      expect(text).toContain('settings.yaml.imported')
    } finally {
      vi.unstubAllEnvs()
    }
  })
})

/**
 * A real system-prompt service driven in the order dsh-agent-loop uses:
 * the task is claimed from the inbox, the prompt is assembled, THEN pre-step.
 */
async function bootPrompt(config: Parameters<typeof cfg>[0], client: PlurClient) {
  const ctx = new Context() as Context & Record<string, any>
  ctx.plugin(SystemPrompt, {})
  await new Promise(r => setTimeout(r, 50))
  ctx.tools = { register: () => () => {} } as never
  ctx.skills = { register: () => () => {} } as never
  ctx.commands = { register: () => () => {} } as never
  apply(ctx, cfg(config), client)
  const agent = fakeAgent('one-turn', '/w/proj', [
    { type: 'turn/start', time: 1, data: { turn: 1 } },
  ])
  // Exactly the headless one-turn shape: the task is the step's claimed
  // message, one step, no tool call, so no second assembly follows.
  const task = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'How do I install dependencies here?' }] }
  return {
    claim() {
      ;(ctx.emit as (...args: unknown[]) => void)('agent/inbox/claimed', { agent, message: task, turn: 1 })
    },
    async prompt(): Promise<string> {
      const assembled = await ctx.systemPrompt.assemble({ agent, scope: agent })
      return (assembled.sections as Array<{ text: string }>).map(s => s.text).join('\n')
    },
  }
}

const block = (text: string) => async () => ({ directives: `[ENG-1] ${text}`, count: 1 })

describe('defect 5: memory in the FIRST request of a one-turn run', () => {
  it('wait: the first assembly carries the block', async () => {
    const host = await bootPrompt({ injectionFirstTurn: 'wait' }, { injectHybrid: block('Use pnpm, not npm.') })
    host.claim()
    expect(await host.prompt()).toContain('Use pnpm, not npm.')
  })

  it('skip: the first assembly does not wait (the 0.1 behaviour)', async () => {
    const host = await bootPrompt({ injectionFirstTurn: 'skip' }, { injectHybrid: block('Use pnpm, not npm.') })
    host.claim()
    expect(await host.prompt()).not.toContain('Use pnpm, not npm.')
  })

  it('never waits longer than timeoutMs on a hung store', async () => {
    const host = await bootPrompt({ injectionFirstTurn: 'wait', timeoutMs: 150 }, { injectHybrid: () => new Promise(() => {}) })
    host.claim()
    const started = Date.now()
    const prompt = await host.prompt()
    expect(Date.now() - started).toBeLessThan(150 + 250)
    expect(prompt).not.toContain('## DIRECTIVES')
  })

  it('waits only for the first assembly of an agent', async () => {
    let calls = 0
    const host = await bootPrompt({ injectionFirstTurn: 'wait', timeoutMs: 150 }, {
      injectHybrid: async () => { calls++; return calls === 1 ? { directives: '[ENG-1] first', count: 1 } : new Promise(() => {}) },
    })
    host.claim()
    expect(await host.prompt()).toContain('first')
    const started = Date.now()
    await host.prompt()
    expect(Date.now() - started).toBeLessThan(100)
  })

  it('uses keyword search for the waited assembly while the embedding model is not loaded', async () => {
    const client = {
      inject: block('keyword result'),
      injectHybrid: block('hybrid result'),
      semanticModelState: async () => 'missing' as const,
    }
    const host = await bootPrompt({ injectionFirstTurn: 'wait' }, client)
    host.claim()
    const prompt = await host.prompt()
    expect(prompt).toContain('keyword result')
    expect(prompt).not.toContain('hybrid result')
  })

  it('uses hybrid search for the waited assembly once the model is loaded', async () => {
    const client = {
      inject: block('keyword result'),
      injectHybrid: block('hybrid result'),
      semanticModelState: async () => 'ready' as const,
    }
    const host = await bootPrompt({ injectionFirstTurn: 'wait' }, client)
    host.claim()
    expect(await host.prompt()).toContain('hybrid result')
  })

  it('auto waits headless or without a terminal on stdin, and skips interactively', () => {
    expect(firstTurnMode('auto', { headless: true, stdinIsTTY: true })).toBe('wait')
    expect(firstTurnMode('auto', { headless: false, stdinIsTTY: false })).toBe('wait')
    expect(firstTurnMode('auto', { headless: false, stdinIsTTY: true })).toBe('skip')
    expect(firstTurnMode('skip', { headless: true, stdinIsTTY: false })).toBe('skip')
    expect(firstTurnMode('wait', { headless: false, stdinIsTTY: true })).toBe('wait')
  })

  it('defaults to auto', () => {
    expect(cfg({}).injectionFirstTurn).toBe('auto')
  })
})

describe('item 10: one scope rule, core\'s isStorelessScope (#2003)', () => {
  let store: string
  beforeEach(() => { store = tmp('plur-scope-rule-') })
  afterEach(() => { rmSync(store, { recursive: true, force: true }); vi.unstubAllEnvs() })

  it('accepts exactly what core\'s isStorelessScope accepts, and refuses the rest', async () => {
    const { isStorelessScope } = await import('@plur-ai/core')
    const engine = createEngine(cfg({ path: store }))
    for (const scope of ['agent:bot', 'user:me', 'project:acme', 'local', 'global', 'team:x', 'group:a/b']) {
      expect(await engine.scopeRefusal(scope) === undefined, scope).toBe(isStorelessScope(scope))
    }
    expect(await engine.scopeRefusal('team:x')).toContain('team:x')
  })

  it('accepts a configured store\'s scope', async () => {
    writeFileSync(join(store, 'config.yaml'), `stores:\n  - path: ${join(store, 'team')}\n    scope: team:x\n`)
    expect(await createEngine(cfg({ path: store })).scopeRefusal('team:x')).toBeUndefined()
  })

  it('a refused configured scope falls back to the derived workspace scope, never global', async () => {
    const warn = vi.fn()
    const resolver = createScopeResolver(cfg({ scope: 'team:x' }), async () => undefined, {
      refusal: async s => (s === 'team:x' ? 'no configured store matches that scope' : undefined),
      warn,
    })
    const scope = await resolver.resolve('a1', '/w/proj')
    expect(scope).toMatch(/^project:proj-[0-9a-f]{6}$/)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('team:x'))
  })

  it('a refused workspace scope falls back too', async () => {
    const resolver = createScopeResolver(cfg({ scope: 'project:configured' }), async () => 'team:ws', {
      refusal: async s => (s === 'team:ws' ? 'refused' : undefined),
      warn: () => {},
    })
    expect(await resolver.resolve('a1', '/w/proj')).toBe('project:configured')
  })

  it('the operator scope (PLUR_SCOPE) outranks the workspace and configured scopes, as in core', async () => {
    const resolver = createScopeResolver(cfg({ scope: 'project:configured' }), async () => 'project:ws', {
      refusal: async () => undefined,
      operator: async () => 'agent:ops',
      warn: () => {},
    })
    expect(await resolver.resolve('a1', '/w/proj')).toBe('agent:ops')
  })

  /** Boot the plugin on a real engine and save one memory through plur_learn. */
  async function learnWith(config: Parameters<typeof cfg>[0], statement: string) {
    const tools = new Map<string, { execute: (a: unknown, e: unknown) => Promise<unknown> }>()
    const ctx = new Context() as Context & Record<string, any>
    ctx.plugin(SystemPrompt, {})
    await new Promise(r => setTimeout(r, 50))
    ctx.tools = { register: (d: never) => { tools.set((d as { name: string }).name, d); return () => {} } } as never
    ctx.skills = { register: () => () => {} } as never
    ctx.commands = { register: () => () => {} } as never
    apply(ctx, cfg({ path: store, autoLearn: false, autoCapture: false, ...config }))
    const workspace = join(store, 'ws')
    mkdirSync(workspace, { recursive: true })
    // The folder policy: an undecided folder stays off, so the workspace is decided on.
    writeFileSync(join(store, 'folders.yaml'), `version: 1\nfolders:\n  - path: ${workspace}\n    plur: on\n`)
    const out = await tools.get('plur_learn')!.execute({ statement }, { agent: fakeAgent('learner', workspace), signal: new AbortController().signal })
    expect(JSON.stringify(out)).not.toMatch(/unavailable/i)
    const { Plur } = await import('@plur-ai/core')
    const rows = await new Plur({ path: store }).list() as Array<{ statement: string; scope: string }>
    return rows.find(r => r.statement.includes(statement.slice(0, 20)))?.scope
  }

  it('end to end: scope agent:<name> from the plugin config is accepted and the write lands there', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(await learnWith({ scope: 'agent:bot' }, 'Deploys go through the staging gate.')).toBe('agent:bot')
      expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('agent:bot'))
    } finally {
      warn.mockRestore()
    }
  })

  it('end to end: an unknown team:x without a store is refused with the warning', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(await learnWith({ scope: 'team:x' }, 'Releases are signed on the build host.')).toMatch(/^project:ws-[0-9a-f]{6}$/)
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('team:x'))
    } finally {
      warn.mockRestore()
    }
  })

  it('end to end: PLUR_SCOPE, read by core, decides the write', async () => {
    vi.stubEnv('PLUR_SCOPE', 'agent:ops')
    expect(await learnWith({}, 'The pager rota changes on Mondays.')).toBe('agent:ops')
  })
})

describe('defect 6: the memory line', () => {
  it('the plur-memory skill carries the Hermes wording', () => {
    let content = ''
    registerSkills({ skills: { register: (s: { content: string }) => { content = s.content; return () => {} } } } as never)
    expect(content).toContain('`Memory — recalled N · used: ENG-…, ENG-… · written: ENG-…`')
    expect(content).toContain('`Memory — none`')
    expect(content).toContain('never invent an id')
  })
})

describe('README (0.2.x)', () => {
  const readme = readFileSync(join(root, 'README.md'), 'utf8')
  const flat = readme.replace(/\s+/g, ' ')

  it('documents an install that pnpm 12 does not stop on', () => {
    expect(readme).toContain("--allow-build=!better-sqlite3,!onnxruntime-node,!protobufjs")
  })

  it('says what was verified, on which dsh, and when', () => {
    expect(flat).toContain('0.2.2-rc.5')
    expect(flat).toContain('2026-12-02')
    expect(flat).toMatch(/stub/i)
  })

  it('documents that slash commands do not dispatch in headless mode', () => {
    expect(flat).toMatch(/headless[^.]*\/plur[^.]*model/i)
  })

  it('names the scopes a local-only store accepts', () => {
    expect(flat).toContain('`local`, `global`, `project:*`')
  })
})

describe('the block ceiling is PLUR\'s injection_budget, not a dsh-only default', () => {
  let store: string
  beforeEach(() => { store = tmp('plur-budget-') })
  afterEach(() => { rmSync(store, { recursive: true, force: true }) })

  // ~3000 tokens: over a 2000 ceiling, under 4000.
  const big = async () => ({ directives: `[ENG-1] ${'budgeted memory '.repeat(750)}`, count: 1 })

  it('has no dsh default of its own', () => {
    expect(cfg({}).injectionBudget).toBeUndefined()
  })

  it('the bundle patch does not pin one either', () => {
    expect(readFileSync(join(root, 'cordis.patch.yml'), 'utf8')).not.toMatch(/injectionBudget/)
  })

  it('the engine reports the store\'s configured injection_budget', async () => {
    writeFileSync(join(store, 'config.yaml'), 'injection_budget: 1500\n')
    expect(await createEngine(cfg({ path: store })).injectionBudget()).toBe(1500)
  })

  it('the engine reports core\'s default (4000) when injection_budget is unset', async () => {
    expect(await createEngine(cfg({ path: store })).injectionBudget()).toBe(4000)
  })

  it('renders to PLUR\'s budget', async () => {
    const roomy = await bootPrompt({ injectionFirstTurn: 'wait' }, { injectHybrid: big, injectionBudget: async () => 4000 } as PlurClient)
    roomy.claim()
    expect(await roomy.prompt()).toContain('budgeted memory')
    const tight = await bootPrompt({ injectionFirstTurn: 'wait' }, { injectHybrid: big, injectionBudget: async () => 1000 } as PlurClient)
    tight.claim()
    expect(await tight.prompt()).not.toContain('budgeted memory')
  })

  it('falls back to 4000 when the client cannot say', async () => {
    const host = await bootPrompt({ injectionFirstTurn: 'wait' }, { injectHybrid: big })
    host.claim()
    expect(await host.prompt()).toContain('budgeted memory')
  })

  it('an explicit operator injectionBudget still wins', async () => {
    const host = await bootPrompt({ injectionFirstTurn: 'wait', injectionBudget: 1000 }, { injectHybrid: big, injectionBudget: async () => 4000 } as PlurClient)
    host.claim()
    expect(await host.prompt()).not.toContain('budgeted memory')
  })
})
