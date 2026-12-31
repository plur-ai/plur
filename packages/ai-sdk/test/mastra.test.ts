// The real @mastra/core Agent, with a scripted AI SDK model and a real store.
import { Agent } from '@mastra/core/agent'
import { MockMemory } from '@mastra/core/memory'
import type { MockLanguageModelV4 } from 'ai/test'
import { describe, expect, it } from 'vitest'
import { plurProcessor, plurTools, type PlurProcessorOptions } from '../src/mastra.js'
import { calls, scripted, systems } from './model.js'
import { breakStore, count, LEARNED, RULE, saved, tempStore, warnings } from './store.js'

function agent(model: MockLanguageModelV4, options: PlurProcessorOptions, memory?: MockMemory) {
  const plur = plurProcessor(options)
  return new Agent({
    id: 'a', name: 'a', instructions: 'Be brief.', model, memory,
    tools: plurTools({ scope: options.scope, plurPath: options.plurPath }),
    inputProcessors: [plur], outputProcessors: [plur],
  })
}

const PROMPT = 'how do I deploy?'

it('a saved memory reaches the model in the system prompt, labelled, and only one of the scope', async () => {
  const { plurPath, plur } = tempStore()
  await plur.learn(RULE, { scope: 'project:app' })
  await plur.learn('deploy with rsync', { scope: 'project:other' })
  const model = scripted('ok')
  expect((await agent(model, { scope: 'project:app', plurPath }).generate(PROMPT)).text).toBe('ok')
  expect(systems(model)[0]).toMatch(/^Be brief\.\|<plur-memory>\n/)
  expect(systems(model)[0]).toContain(RULE)
  expect(systems(model)[0]).not.toContain('rsync')
})

it('a memory the model saves is read back by a fresh PLUR, and no tool has a scope argument', async () => {
  const { plurPath } = tempStore()
  const model = scripted({ tool: 'plur_learn', input: { statement: 'The staging host is called heron.' } }, 'saved')
  expect((await agent(model, { scope: 'project:app', plurPath }).generate('remember')).text).toBe('saved')
  expect(await saved(plurPath)).toEqual([expect.objectContaining({ statement: 'The staging host is called heron.', scope: 'project:app' })])
  const sent = calls(model)[0].tools!.map(t => [t.name, Object.keys((t as { inputSchema: { properties: object } }).inputSchema.properties)])
  expect(Object.fromEntries(sent)).toEqual({ plur_recall: ['query'], plur_learn: ['statement'], plur_feedback: ['engram_id', 'signal', 'injection_id'] })
})

it('memories do not pile up in a thread, neither in the requests nor in what Mastra stores', async () => {
  const { plurPath, plur } = tempStore()
  await plur.learn(RULE)
  const model = scripted({ tool: 'plur_feedback', input: { engram_id: 'ENG-2026-01-01-001', signal: 'neutral' } }, 'first', 'second')
  const memory = new MockMemory()
  const a = agent(model, { plurPath }, memory)
  const thread = { memory: { thread: 't', resource: 'r' } }
  await a.generate(PROMPT, thread)
  await a.generate('and how do I deploy on Friday?', thread)
  expect(JSON.stringify(calls(model)[2].prompt)).toContain('first')
  expect(calls(model).map(c => count(JSON.stringify(c.prompt), RULE))).toEqual([1, 1, 1])
  const { messages } = await memory.recall({ threadId: 't', resourceId: 'r' })
  expect(messages.length).toBeGreaterThanOrEqual(4)
  expect(JSON.stringify(messages)).not.toContain(RULE)
})

it('a failing store does not stop the agent: one warning, and the tool tells the model', async () => {
  const { plurPath } = tempStore()
  const said = warnings()
  breakStore()
  const model = scripted({ tool: 'plur_learn', input: { statement: 'x y z' } }, 'ok')
  expect((await agent(model, { plurPath }).generate(PROMPT)).text).toBe('ok')
  expect(JSON.stringify(calls(model)[1].prompt)).toContain('PLUR error: disk is gone')
  expect(said.filter(s => s.includes('plur'))).toEqual([expect.stringMatching(/\[plur-mastra\].*disk is gone/)])
})

describe('capture', () => {
  it('is off by default', async () => {
    const { plurPath } = tempStore()
    const model = scripted(LEARNED)
    await agent(model, { plurPath }).generate(PROMPT)
    expect(systems(model)[0]).not.toContain('I learned')
    expect(await saved(plurPath)).toEqual([])
  })

  it.each(['generate', 'stream'])('saves what the model reports as learned, as inferred (%s)', async kind => {
    const { plurPath } = tempStore()
    const model = scripted(LEARNED)
    const a = agent(model, { plurPath, scope: 'project:app', capture: true })
    if (kind === 'stream') await (await a.stream(PROMPT)).consumeStream()
    else await a.generate(PROMPT)
    expect(systems(model)[0]).toContain('🧠 I learned:')
    const rows = await saved(plurPath)
    expect(rows).toEqual([expect.objectContaining({ statement: 'The deploy flag is --force on this host', scope: 'project:app' })])
    expect(JSON.stringify(rows)).toContain('"inferred"')
  })
})
