import { describe, expect, it, vi } from 'vitest'
import { Config } from '../src/config.js'
import { apply, name } from '../src/index.js'
import { cfg } from './helpers/config.js'

// No real engine: a fire-and-forget refresh would otherwise open a store under the real HOME.
vi.mock('@plur-ai/core', () => ({ Plur: undefined, default: undefined }))

/** Minimal Cordis-shaped double: records registrations and lets tests fire events. */
function makeCtx() {
  const listeners = new Map<string, Function[]>()
  const sections: any[] = []
  const tools: any[] = []
  const skills: any[] = []
  const commands: any[] = []
  const teardowns: Array<() => void> = []
  const ctx: any = {
    on: (event: string, fn: Function) => {
      listeners.set(event, [...(listeners.get(event) ?? []), fn])
      return () => {}
    },
    systemPrompt: { section: (s: any) => { sections.push(s); return () => {} } },
    tools: { register: (d: any) => { tools.push(d); return () => {} } },
    skills: { register: (s: any) => { skills.push(s); return () => {} } },
    commands: { register: (c: any) => { commands.push(c); return () => {} } },
    logger: { warn: vi.fn(), info: vi.fn() },
    // Cordis's disposal seam. Real Contexts have it; the double must too, or
    // the harness passes while production takes `ctx.effect is not a function`.
    effect: (execute: () => (() => void) | void) => {
      const teardown = execute()
      if (typeof teardown === 'function') teardowns.push(teardown)
      return () => {}
    },
    // Cordis mounts a scoped fiber once the named services exist. This double
    // provides them, so it runs the callback immediately with the same context.
    inject: (deps: string[], cb: (scoped: any) => void) => {
      if (deps.every(d => ctx[d] !== undefined)) cb(ctx)
      return { then: (r: any) => r(undefined) }
    },
  }
  return {
    ctx,
    sections,
    tools,
    skills,
    commands,
    listeners,
    teardowns,
    fire: (event: string, ...args: any[]) =>
      Promise.all((listeners.get(event) ?? []).map(fn => fn(...args))),
  }
}

const agent = (id = 'a1') => ({
  id,
  session: { events: [], header: { cwd: '/w' } },
})

const preStepInput = (a = agent(), step = 1) =>
  ({ agent: a, turn: 1, step, signal: new AbortController().signal })

/** Let queued microtasks and the fire-and-forget refresh settle. */
const settle = () => new Promise(r => setTimeout(r, 10))

describe('plugin contract', () => {
  it('exports the Cordis plugin surface', () => {
    expect(name).toBe('plur')
    expect(typeof apply).toBe('function')
  })

  it('registers a pre-step listener', () => {
    const h = makeCtx()
    apply(h.ctx, cfg({}))
    expect(h.listeners.has('agent/pre-step')).toBe(true)
  })
})

describe('injection is prompt-section only', () => {
  it('NEVER appends to the pre-step decision', async () => {
    const h = makeCtx()
    apply(h.ctx, cfg({}))
    const decision = { kind: 'enter' as const, messages: [] as unknown[] }
    const [result] = await h.fire('agent/pre-step', preStepInput(), async () => decision)
    expect(result).toBe(decision)
    expect(result.messages).toHaveLength(0)
  })

  it('registers the plur:memory section once per agent', async () => {
    const h = makeCtx()
    apply(h.ctx, cfg({}))
    const a = agent()
    const next = async () => ({ kind: 'enter' as const, messages: [] })
    await h.fire('agent/pre-step', preStepInput(a, 1), next)
    await h.fire('agent/pre-step', preStepInput(a, 2), next)
    expect(h.sections.filter(s => s.name === 'plur:memory')).toHaveLength(1)
  })

  it('the section text provider is synchronous and returns a string', async () => {
    const h = makeCtx()
    apply(h.ctx, cfg({}))
    await h.fire('agent/pre-step', preStepInput(), async () => ({ kind: 'enter', messages: [] }))
    const section = h.sections.find(s => s.name === 'plur:memory')!
    expect(typeof section.text({ agent: { id: 'a1' } })).toBe('string')
  })

  it('orders the section after the persona', async () => {
    const h = makeCtx()
    apply(h.ctx, cfg({}))
    await h.fire('agent/pre-step', preStepInput(), async () => ({ kind: 'enter', messages: [] }))
    expect(h.sections.find(s => s.name === 'plur:memory')!.order).toBeGreaterThan(0)
  })

  it('does not register the section when injectionMode is off', async () => {
    const h = makeCtx()
    apply(h.ctx, cfg({ injectionMode: 'off' }))
    await h.fire('agent/pre-step', preStepInput(), async () => ({ kind: 'enter', messages: [] }))
    expect(h.sections).toHaveLength(0)
  })

  it('renders recalled engrams into the section on the next turn', async () => {
    const h = makeCtx()
    const plur = { injectHybrid: async () => ({ directives: '[ENG-1] Pin your deps.', count: 1 }) }
    apply(h.ctx, cfg({}), plur)
    const a = agent()
    a.session.events = [
      { type: 'turn/start', time: 1, data: { turn: 1 } },
      { type: 'user/message', time: 2, data: { content: [{ type: 'text', text: 'how do I install?' }], source: { kind: 'user' } } },
    ] as never
    await h.fire('agent/pre-step', preStepInput(a, 1), async () => ({ kind: 'enter', messages: [] }))
    await settle()
    expect(h.sections.find(s => s.name === 'plur:memory')!.text({ agent: { id: 'a1' } })).toContain('[ENG-1] Pin your deps.')
  })
})

describe('failure discipline', () => {
  it('returns the delegated decision unchanged when it is a reject', async () => {
    const h = makeCtx()
    apply(h.ctx, cfg({}))
    const decision = { kind: 'reject' as const }
    const [result] = await h.fire('agent/pre-step', preStepInput(), async () => decision)
    expect(result).toBe(decision)
  })

  it('returns the delegated decision even when recall throws', async () => {
    const h = makeCtx()
    apply(h.ctx, cfg({}), { injectHybrid: async () => { throw new Error('plur down') } })
    const decision = { kind: 'enter' as const, messages: [] }
    const [result] = await h.fire('agent/pre-step', preStepInput(), async () => decision)
    await settle()
    expect(result).toBe(decision)
  })

  it('does not reject when recall throws — the turn must survive', async () => {
    const h = makeCtx()
    apply(h.ctx, cfg({}), { injectHybrid: async () => { throw new Error('plur down') } })
    const a = agent()
    a.session.events = [
      { type: 'turn/start', time: 1, data: { turn: 1 } },
      { type: 'user/message', time: 2, data: { content: [{ type: 'text', text: 'hello there' }], source: { kind: 'user' } } },
    ] as never
    await expect(
      h.fire('agent/pre-step', preStepInput(a, 1), async () => ({ kind: 'enter', messages: [] })),
    ).resolves.toBeDefined()
    await settle()
    expect(h.sections.find(s => s.name === 'plur:memory')!.text({ agent: { id: 'a1' } })).toBe('')
  })

  it('survives a host whose systemPrompt.section throws', async () => {
    // The section is registered once at mount now, so a throwing host breaks
    // apply() itself if it is not contained.
    const h = makeCtx()
    h.ctx.systemPrompt.section = () => { throw new Error('host api changed') }
    expect(() => apply(h.ctx, cfg({}))).not.toThrow()
    const decision = { kind: 'enter' as const, messages: [] }
    const [result] = await h.fire('agent/pre-step', preStepInput(), async () => decision)
    expect(result).toBe(decision)
  })

  it('skips work when the signal is already aborted', async () => {
    const h = makeCtx()
    const injectHybrid = vi.fn(async () => ({ directives: '', count: 0 }))
    apply(h.ctx, cfg({}), { injectHybrid })
    const controller = new AbortController()
    controller.abort()
    const decision = { kind: 'enter' as const, messages: [] }
    const [result] = await h.fire(
      'agent/pre-step',
      { agent: agent(), turn: 1, step: 1, signal: controller.signal },
      async () => decision,
    )
    await settle()
    expect(result).toBe(decision)
    expect(injectHybrid).not.toHaveBeenCalled()
  })
})

describe('registrations', () => {
  it('registers exactly five model-facing tools', () => {
    const h = makeCtx()
    apply(h.ctx, cfg({}))
    expect(h.tools.map(t => t.name).sort()).toEqual(
      ['plur_feedback', 'plur_forget', 'plur_learn', 'plur_recall', 'plur_status'],
    )
  })

  it('registers the plur-memory skill and the /plur command', () => {
    const h = makeCtx()
    apply(h.ctx, cfg({}))
    expect(h.skills.map(s => s.name)).toContain('plur-memory')
    expect(h.commands.map(c => c.name)).toContain('plur')
  })

  it('clears cached state when an agent is disposed', async () => {
    const h = makeCtx()
    const plur = { injectHybrid: async () => ({ directives: '[ENG-1] Remembered.', count: 1 }) }
    apply(h.ctx, cfg({}), plur)
    const a = agent()
    a.session.events = [
      { type: 'turn/start', time: 1, data: { turn: 1 } },
      { type: 'user/message', time: 2, data: { content: [{ type: 'text', text: 'a real question' }], source: { kind: 'user' } } },
    ] as never
    await h.fire('agent/pre-step', preStepInput(a, 1), async () => ({ kind: 'enter', messages: [] }))
    await settle()
    const section = h.sections.find(s => s.name === 'plur:memory')!
    expect(section.text({ agent: { id: 'a1' } })).not.toBe('')
    await h.fire('agent/disposed', { agent: a })
    expect(section.text({ agent: { id: 'a1' } })).toBe('')
  })
})

describe('diagnostics (#1011, #1821)', () => {
  it('an engine that cannot load is reported through the host logger, and without one on the console', async () => {
    const console_ = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const h = makeCtx()
    const warn = vi.fn()
    h.ctx.logger = vi.fn(() => ({ warn }))
    apply(h.ctx, cfg({}))
    await h.fire('agent/pre-step', preStepInput(), async () => ({ kind: 'enter', messages: [] }))
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(expect.stringContaining('memory engine unavailable')))
    expect(h.ctx.logger).toHaveBeenCalledWith('plur')
    expect(console_).not.toHaveBeenCalled()
    const bare = makeCtx()
    delete bare.ctx.logger
    apply(bare.ctx, cfg({}))
    await bare.fire('agent/pre-step', preStepInput(), async () => ({ kind: 'enter', messages: [] }))
    await vi.waitFor(() => expect(console_).toHaveBeenCalledWith(expect.stringContaining('memory engine unavailable')))
    console_.mockRestore()
  })

  it('the query comes from the step\'s own messages when the decision carries none', async () => {
    const injectHybrid = vi.fn(async () => ({ count: 0 }))
    const h = makeCtx()
    apply(h.ctx, cfg({}), { injectHybrid } as any)
    const messages = [{ role: 'user', content: [{ type: 'text', text: 'how do we deploy?' }] }]
    await h.fire('agent/pre-step', { ...preStepInput(), messages }, async () => undefined)
    await vi.waitFor(() => expect(injectHybrid).toHaveBeenCalledWith(expect.stringContaining('how do we deploy?'), expect.anything()))
  })

  it('/plur counts a block whose constraints did not fit, and a recall without its embedding half', async () => {
    const injectHybrid = async () => ({ count: 1, constraints: `[ENG-1] ${'never '.repeat(2000)}`, mode: 'hybrid-degraded' })
    const h = makeCtx()
    apply(h.ctx, cfg({ injectionBudget: 100 }), { injectHybrid } as any)
    const messages = [{ role: 'user', content: [{ type: 'text', text: 'how do we deploy?' }] }]
    await h.fire('agent/pre-step', preStepInput(), async () => ({ kind: 'enter', messages }))
    const status = h.commands.find(c => c.name === 'plur')
    await vi.waitFor(async () => expect((await status.handler()).text).toMatch(/constraints_withheld: 1\n(.*\n)*degraded_refreshes: 1/))
  })
})
