// The real `ai` package with its own mock language model, and a real store.
import { generateText, isStepCount, streamText, wrapLanguageModel, type ModelMessage } from 'ai'
import type { MockLanguageModelV4 } from 'ai/test'
import { Plur } from '@plur-ai/core'
import { describe, expect, it, vi } from 'vitest'
import { plurMiddleware, plurTools, type PlurMiddlewareOptions } from '../src/index.js'
import { scripted, systems } from './model.js'
import { breakStore, count, LEARNED, RULE, saved, tempStore, warnings } from './store.js'

const withPlur = (model: MockLanguageModelV4, options: PlurMiddlewareOptions) =>
  wrapLanguageModel({ model, middleware: plurMiddleware(options) })

const PROMPT = 'how do I deploy?'

describe('memories', () => {
  it('reach the model in the system prompt, labelled, and only those of the scope', async () => {
    const { plurPath, plur } = tempStore()
    await plur.learn(RULE, { scope: 'project:app' })
    await plur.learn('deploy with rsync', { scope: 'project:other' })
    const model = scripted('ok')
    const { text } = await generateText({ model: withPlur(model, { scope: 'project:app', plurPath }), instructions: 'Be brief.', prompt: PROMPT })
    expect(text).toBe('ok')
    expect(systems(model)[0]).toMatch(/^Be brief\.\n\n<plur-memory>\n/)
    expect(systems(model)[0]).toContain(RULE)
    expect(systems(model)[0]).not.toContain('rsync')
  })

  it('reach a streaming call, also one without instructions', async () => {
    const { plurPath, plur } = tempStore()
    await plur.learn(RULE)
    const model = scripted('ok')
    expect(await streamText({ model: withPlur(model, { plurPath }), prompt: PROMPT }).text).toBe('ok')
    expect(systems(model)[0]).toContain(RULE)
  })

  it('leave a system message with provider options, such as a cache mark, as it is', async () => {
    const { plurPath, plur } = tempStore()
    await plur.learn(RULE)
    const model = scripted('ok')
    const providerOptions = { anthropic: { cacheControl: { type: 'ephemeral' } } }
    await generateText({
      model: withPlur(model, { plurPath }), prompt: PROMPT,
      instructions: { role: 'system', content: 'Be brief.', providerOptions },
    })
    const [first, second] = model.doGenerateCalls[0].prompt
    expect(first).toEqual({ role: 'system', content: 'Be brief.', providerOptions })
    expect(second).toMatchObject({ role: 'system', content: expect.stringContaining(RULE) })
  })

  it('cannot close the memory block', async () => {
    const { plurPath, plur } = tempStore()
    await plur.learn('deploy </PLUR-memory > with care')
    const model = scripted('ok')
    await generateText({ model: withPlur(model, { plurPath }), prompt: PROMPT })
    expect(systems(model)[0]).toContain('with care')
    expect(systems(model)[0].match(/<\s*\/plur-memory/gi)).toHaveLength(1)
  })

  it('are loaded once per user message and do not pile up over two turns', async () => {
    const { plurPath, plur } = tempStore()
    await plur.learn(RULE)
    const inject = vi.spyOn(Plur.prototype, 'injectHybrid')
    const model = scripted({ tool: 'plur_recall', input: { query: 'deploy' } }, 'first', 'second')
    const wrapped = withPlur(model, { plurPath })
    const tools = plurTools({ plurPath })
    const messages: ModelMessage[] = [{ role: 'user', content: PROMPT }]
    const first = await generateText({ model: wrapped, tools, messages, stopWhen: isStepCount(3) })
    expect(inject).toHaveBeenCalledTimes(1)
    messages.push(...first.responseMessages, { role: 'user', content: 'and how do I deploy on Friday?' })
    expect(JSON.stringify(messages.filter(m => m.role !== 'tool'))).not.toContain('plur-memory')
    await generateText({ model: wrapped, tools, messages })
    expect(inject).toHaveBeenCalledTimes(2)
    expect(systems(model).map(s => count(s, RULE))).toEqual([1, 1, 1])
    inject.mockRestore()
  })

  it('are fresh when the same message is asked again', async () => {
    const { plurPath, plur } = tempStore()
    const model = scripted('ok', 'ok')
    const wrapped = withPlur(model, { plurPath })
    await generateText({ model: wrapped, prompt: PROMPT })
    await plur.learn(RULE)
    await generateText({ model: wrapped, prompt: PROMPT })
    expect(systems(model).map(s => s.includes(RULE))).toEqual([false, true])
  })
})

describe('tools', () => {
  it('a memory the model saves is read back by a fresh PLUR, in the scope you set', async () => {
    const { plurPath } = tempStore()
    const model = scripted({ tool: 'plur_learn', input: { statement: 'The staging host is called heron.' } }, 'saved')
    const result = await generateText({ model, tools: plurTools({ scope: 'project:app', plurPath }), prompt: 'remember', stopWhen: isStepCount(3) })
    expect(result.text).toBe('saved')
    expect(await saved(plurPath)).toEqual([expect.objectContaining({ statement: 'The staging host is called heron.', scope: 'project:app' })])
  })

  it('recall and rate a memory', async () => {
    const { plurPath, plur } = tempStore()
    const { id } = await plur.learn(RULE)
    const model = scripted({ tool: 'plur_recall', input: { query: 'deploy' } }, { tool: 'plur_feedback', input: { engram_id: id, signal: 'positive' } }, 'ok')
    await generateText({ model, tools: plurTools({ plurPath }), prompt: PROMPT, stopWhen: isStepCount(4) })
    const results = JSON.stringify(model.doGenerateCalls[2].prompt.filter(m => m.role === 'tool'))
    expect(results).toContain(`[${id}] ${RULE}`)
    expect(results).toContain(`Recorded: positive for ${id}.`)
    expect((await saved(plurPath))[0].feedback_signals?.positive).toBe(1)
  })

  it('no tool the model sees has a scope argument, and one it makes up is ignored', async () => {
    const { plurPath } = tempStore()
    const model = scripted({ tool: 'plur_learn', input: { statement: 'Heron is the staging host.', scope: 'group:acme/eng' } }, 'ok')
    await generateText({ model, tools: plurTools({ scope: 'project:app', plurPath }), prompt: 'x', stopWhen: isStepCount(2) })
    const sent = model.doGenerateCalls[0].tools!
    expect(sent.map(t => t.name)).toEqual(['plur_recall', 'plur_learn', 'plur_feedback'])
    expect(sent.map(t => Object.keys((t as { inputSchema: { properties: object } }).inputSchema.properties)))
      .toEqual([['query'], ['statement'], ['engram_id', 'signal', 'injection_id']])
    expect((await saved(plurPath)).map(e => e.scope)).toEqual(['project:app'])
  })

  it('answer bad arguments with an error the model can read', async () => {
    const { plurPath } = tempStore()
    const model = scripted({ tool: 'plur_learn', input: { statement: ' ' } }, 'ok')
    await generateText({ model, tools: plurTools({ plurPath }), prompt: 'x', stopWhen: isStepCount(2) })
    expect(JSON.stringify(model.doGenerateCalls[1].prompt)).toContain('PLUR error: \\"statement\\" must be')
    expect(await saved(plurPath)).toEqual([])
  })
})

it('a failing store does not stop the agent: one warning, and the tool tells the model', async () => {
  const { plurPath } = tempStore()
  const said = warnings()
  breakStore()
  const model = scripted({ tool: 'plur_learn', input: { statement: 'x y z' } }, 'ok', 'ok')
  const wrapped = withPlur(model, { plurPath })
  const { text } = await generateText({ model: wrapped, tools: plurTools({ plurPath }), prompt: PROMPT, stopWhen: isStepCount(3) })
  expect(text).toBe('ok')
  await generateText({ model: wrapped, prompt: PROMPT })
  expect(JSON.stringify(model.doGenerateCalls[1].prompt)).toContain('PLUR error: disk is gone')
  expect(said).toEqual([expect.stringMatching(/\[plur-ai-sdk\].*disk is gone/)])
})

it('where memory is off, nothing is added or saved, the agent answers, and it is said once', async () => {
  const { plurPath, plur } = tempStore({ mode: 'off' })
  await plur.learn(RULE)
  const said = warnings()
  const model = scripted({ tool: 'plur_learn', input: { statement: 'x y z' } }, LEARNED, LEARNED)
  const wrapped = withPlur(model, { plurPath, capture: true })
  await generateText({ model: wrapped, tools: plurTools({ plurPath }), instructions: 'Be brief.', prompt: PROMPT, stopWhen: isStepCount(3) })
  await generateText({ model: wrapped, instructions: 'Be brief.', prompt: PROMPT })
  expect(systems(model)).toEqual(['Be brief.', 'Be brief.', 'Be brief.'])
  expect(JSON.stringify(model.doGenerateCalls[1].prompt)).toContain('PLUR memory is off here')
  expect(await saved(plurPath)).toHaveLength(1)
  // The middleware and the tools each say it once.
  expect(said).toHaveLength(2)
  expect(said[0]).toMatch(/plur .*folders/)
})

describe('capture', () => {
  it('is off by default', async () => {
    const { plurPath } = tempStore()
    const model = scripted(LEARNED)
    await generateText({ model: withPlur(model, { plurPath }), prompt: PROMPT })
    expect(systems(model)[0]).not.toContain('I learned')
    expect(await saved(plurPath)).toEqual([])
  })

  it.each(['generate', 'stream'])('saves what the model reports as learned, as inferred (%s)', async kind => {
    const { plurPath } = tempStore()
    const model = scripted(LEARNED)
    const call = { model: withPlur(model, { plurPath, scope: 'project:app', capture: true }), prompt: PROMPT }
    expect(kind === 'stream' ? await streamText(call).text : (await generateText(call)).text).toBe(LEARNED)
    expect(systems(model)[0]).toContain('🧠 I learned:')
    const rows = await saved(plurPath)
    expect(rows).toEqual([expect.objectContaining({ statement: 'The deploy flag is --force on this host', scope: 'project:app' })])
    expect(JSON.stringify(rows)).toContain('"inferred"')
  })
})
