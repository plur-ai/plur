/**
 * First-turn memory for an agent id the host reuses (0.24.1 review, 4-F2),
 * and for two first assemblies of one agent at once (4-F3).
 *
 * The first prompt assembly of an agent waits for recall. A host may dispose an
 * agent and start a new one under the same id; that new agent's first prompt
 * must carry its memory block too.
 */
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { describe, expect, it } from 'vitest'
import { apply } from '../src/index.js'
import { cfg } from './helpers/config.js'
import { fakeAgent } from './helpers/agent.js'

const task = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'How do I install dependencies here?' }] }

async function mount(injectHybrid: () => Promise<{ directives: string; count: number }>) {
  const ctx = new Context() as Context & Record<string, any>
  ctx.plugin(SystemPrompt, {})
  await new Promise(r => setTimeout(r, 50))
  ctx.tools = { register: () => () => {} } as never
  ctx.skills = { register: () => () => {} } as never
  ctx.commands = { register: () => () => {} } as never
  apply(ctx, cfg({ injectionFirstTurn: 'wait' }), { injectHybrid })
  const mk = () => fakeAgent('one-turn', '/w/proj', [{ type: 'turn/start', time: 1, data: { turn: 1 } }])
  const prompt = async (agent: any) => {
    const a = await ctx.systemPrompt.assemble({ agent, scope: agent })
    return (a.sections as Array<{ text: string }>).map(s => s.text).join('\n')
  }
  const claim = (agent: any) => (ctx.emit as any)('agent/inbox/claimed', { agent, message: task, turn: 1 })
  return { ctx, mk, prompt, claim }
}

describe('dsh: first-turn memory under a reused agent id', () => {
  it('a new agent under a disposed id gets the memory block in its first prompt', async () => {
    const h = await mount(async () => ({ directives: '[ENG-1] Use pnpm, not npm.', count: 1 }))
    const first = h.mk()
    h.claim(first)
    expect(await h.prompt(first)).toContain('Use pnpm')
    await (h.ctx.parallel as any)('agent/disposed', { agent: first })
    const second = h.mk()
    h.claim(second)
    expect(await h.prompt(second)).toContain('Use pnpm')
  })

  it('a new agent under a disposed id gets it without an inbox claim too', async () => {
    const h = await mount(async () => ({ directives: '[ENG-1] Use pnpm, not npm.', count: 1 }))
    const first = fakeAgent('one-turn', '/w/proj', [
      { type: 'turn/start', time: 1, data: { turn: 1 } },
      { type: 'user/message', time: 2, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'How do I install dependencies here?' }] } },
    ])
    expect(await h.prompt(first)).toContain('Use pnpm')
    await (h.ctx.parallel as any)('agent/disposed', { agent: first })
    const second = fakeAgent('one-turn', '/w/proj', (first as any).session.events)
    expect(await h.prompt(second)).toContain('Use pnpm')
  })

  it('a late assembly for the disposed agent itself starts no recall', async () => {
    let calls = 0
    const h = await mount(async () => { calls++; return { directives: '[ENG-1] Use pnpm, not npm.', count: 1 } })
    const first = h.mk()
    h.claim(first)
    await h.prompt(first)
    await (h.ctx.parallel as any)('agent/disposed', { agent: first })
    const before = calls
    expect(await h.prompt(first)).not.toContain('Use pnpm')
    expect(calls).toBe(before)
  })

  it('two first assemblies of one agent at the same time both carry the block', async () => {
    let release!: () => void
    const gate = new Promise<void>(r => { release = r })
    const h = await mount(async () => { await gate; return { directives: '[ENG-1] Use pnpm, not npm.', count: 1 } })
    const agent = h.mk()
    h.claim(agent)
    const a = h.prompt(agent)
    const b = h.prompt(agent)
    await new Promise(r => setTimeout(r, 20))
    release()
    const [pa, pb] = await Promise.all([a, b])
    expect(pa).toContain('Use pnpm')
    expect(pb).toContain('Use pnpm')
  })
})
