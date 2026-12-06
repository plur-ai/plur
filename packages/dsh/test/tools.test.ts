import { describe, expect, it, vi } from 'vitest'
import { Config } from '../src/config.js'
import { createCounters } from '../src/counters.js'
import { registerTools } from '../src/tools.js'
import { cfg } from './helpers/config.js'

function collect(plur?: Record<string, unknown>, config = cfg({})) {
  const tools: any[] = []
  const ctx = { tools: { register: (d: any) => { tools.push(d); return () => {} } } }
  const disposers = registerTools(ctx as any, {
    config,
    counters: createCounters(),
    memoryFor: async () => ({ off: false as const, plur: plur as never }),
    queue: async <T,>(fn: () => Promise<T>) => { try { return await fn() } catch { return undefined } },
    resolveScope: async () => config.scope ?? 'project:dsh',
  })
  return { tools, disposers }
}

const byName = (tools: any[], name: string) => tools.find(t => t.name === name)!
/** Run a tool the way the registry does: execute, then project through output.render. */
const run = async (tool: any, args: unknown = {}) => {
  const value = await tool.execute(args, { signal: new AbortController().signal })
  return tool.output.render(args, value).map((b: any) => b.text).join('\n')
}

describe('registerTools', () => {
  it('plur_forget asks the engine for a full forget, so a memory saved several times goes with one call', async () => {
    const calls: unknown[][] = []
    const plur = {
      forget: async (...a: unknown[]) => { calls.push(a) },
      capabilities: async () => ({ forget: true }),
    }
    const { tools } = collect(plur)
    const text = await run(byName(tools, 'plur_forget'), { id: 'ENG-1' })
    expect(text).toBe('Retired.')
    expect(calls.length, 'precondition: the engine was asked to forget').toBe(1)
    expect(calls[0][0]).toBe('ENG-1')
    expect(calls[0][2], 'without force the engine only lowers the save count and the memory stays').toMatchObject({ force: true })
  })

  it('plur_forget of a locked memory passes the refusal on, with the command the owner runs', async () => {
    const plur = {
      forget: async () => { throw Object.assign(new Error('ENG-1 is locked. The owner runs: plur forget ENG-1'), { code: 'memory-locked' }) },
      capabilities: async () => ({ forget: true }),
    }
    expect(await run(byName(collect(plur).tools, 'plur_forget'), { id: 'ENG-1', ownerConfirmed: true })).toContain('plur forget ENG-1')
  })

  it('registers exactly the five tools', () => {
    expect(collect().tools.map(t => t.name).sort()).toEqual(
      ['plur_feedback', 'plur_forget', 'plur_learn', 'plur_recall', 'plur_status'],
    )
  })

  it('every tool satisfies the dsh ToolDefinition contract', () => {
    for (const tool of collect().tools) {
      expect(tool.name).toMatch(/^plur_/)
      expect(tool.description.length).toBeGreaterThan(20)
      expect(tool.parameters).toMatchObject({ type: 'object' })
      expect(tool.output.schema).toMatchObject({ type: 'object' })
      expect(typeof tool.output.render).toBe('function')
      expect(typeof tool.execute).toBe('function')
    }
  })

  it('execute returns lossless JSON, not a string', async () => {
    const plur = { recall: async () => [{ id: 'ENG-1', statement: 'Pin your deps.' }] }
    const value = await byName(collect(plur).tools, 'plur_recall').execute({ query: 'deps' }, {} as never)
    expect(JSON.parse(JSON.stringify(value))).toEqual(value)
  })

  it('plur_recall returns matches', async () => {
    const plur = { recall: vi.fn(async () => [{ id: 'ENG-1', statement: 'Pin your deps.' }]) }
    expect(await run(byName(collect(plur).tools, 'plur_recall'), { query: 'deps' }))
      .toContain('[ENG-1] Pin your deps.')
  })

  it('plur_recall says which memory waits for review and which was replaced', async () => {
    const plur = { recall: async () => [
      { id: 'ENG-1', statement: 'Pin your deps.', commitment: 'draft' },
      { id: 'ENG-2', statement: 'Use npm.', relations: { superseded_by: ['ENG-3'] } },
    ] }
    const text = await run(byName(collect(plur).tools, 'plur_recall'), { query: 'deps' })
    expect(text).toContain('[ENG-1] Pin your deps. [waiting for review]')
    expect(text).toContain('[ENG-2] Use npm. [replaced by ENG-3]')
  })

  it('plur_recall says so plainly when nothing matches', async () => {
    const plur = { recall: async () => [] }
    expect(await run(byName(collect(plur).tools, 'plur_recall'), { query: 'x' }))
      .toContain('No matching engrams')
  })

  it('a failing store degrades to a message instead of throwing into the host', async () => {
    const plur = { recall: async () => { throw new Error('store gone') } }
    const tool = byName(collect(plur).tools, 'plur_recall')
    await expect(tool.execute({ query: 'x' }, {} as never)).resolves.toBeDefined()
    expect(await run(tool, { query: 'x' })).toMatch(/unavailable/i)
  })

  it('plur_recall uses the resolved scope, never the ambient global store', async () => {
    const recall = vi.fn(async () => [])
    const config = cfg({ scope: 'project:acme' })
    collect({ recall }, config)
    const tool = byName(collect({ recall }, config).tools, 'plur_recall')
    await tool.execute({ query: 'x' }, {} as never)
    expect(recall).toHaveBeenCalledWith('x', expect.objectContaining({ scope: 'project:acme' }))
  })

  it('plur_learn stores and counts', async () => {
    const learn = vi.fn(async () => {})
    expect(await run(byName(collect({ learn }).tools, 'plur_learn'), { statement: 'Always pin.' }))
      .toContain('Stored')
    expect(learn).toHaveBeenCalledWith('Always pin.', expect.objectContaining({ scope: 'project:dsh' }))
  })

  it('plur_feedback maps negative to a negative signal', async () => {
    const feedback = vi.fn(async () => {})
    await byName(collect({ feedback }).tools, 'plur_feedback')
      .execute({ id: 'ENG-1', signal: 'negative' }, {} as never)
    expect(feedback).toHaveBeenCalledWith('ENG-1', 'negative', 'project:dsh')
  })

  it('plur_status reports scope, mode and counters', async () => {
    const out = await run(byName(collect().tools, 'plur_status'))
    expect(out).toContain('refresh_attempted')
    expect(out).toContain('project:dsh')
  })

  it('returns a disposer per registered tool', () => {
    const { disposers } = collect()
    expect(disposers).toHaveLength(5)
    expect(() => disposers.forEach(d => d())).not.toThrow()
  })
})
