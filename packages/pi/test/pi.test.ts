// The built package, installed and loaded by Pi's own package manager and
// extension loader, in a real AgentSession with Pi's scripted provider.
import { execFileSync } from 'node:child_process'
import { readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
} from '@earendil-works/pi-coding-agent'
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type TranscriptContext } from '@earendil-works/pi-ai'
import type { FolderChange } from '@plur-ai/core'
import { beforeAll, describe, expect, it, onTestFinished } from 'vitest'
import { count, LEARNED, plurCommand, RULE, saved, tempDir, tempStore } from '../../ai-sdk/test/store.js'

const PACKAGE = resolve(import.meta.dirname, '..')

// A tsup run of its own: Pi loads dist, and a stale one would prove nothing.
beforeAll(() => { execFileSync(join(PACKAGE, '../../node_modules/.bin/tsup'), ['--no-dts', '--no-clean'], { cwd: PACKAGE, stdio: 'ignore' }) })

type Reply = string | { tool: string; input: Record<string, string> }

/** A session in a new folder with the package loaded and a model that gives these replies. */
async function pi(decision: FolderChange | null, ...replies: Reply[]) {
  const cwd = realpathSync(tempDir('pi-project'))
  const agentDir = tempDir('pi-agent')
  const store = tempStore(decision, cwd)
  const before = process.env.PLUR_PATH
  process.env.PLUR_PATH = store.plurPath
  onTestFinished(() => { if (before === undefined) delete process.env.PLUR_PATH; else process.env.PLUR_PATH = before })

  const requests: TranscriptContext[] = []
  const faux = fauxProvider()
  faux.setResponses(replies.map(reply => context => {
    requests.push(structuredClone({ messages: context.messages }) as TranscriptContext)
    return typeof reply === 'string'
      ? fauxAssistantMessage(reply)
      : fauxAssistantMessage(fauxToolCall(reply.tool, reply.input), { stopReason: 'toolUse' })
  }))
  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, 'auth.json'), modelsPath: null, allowModelNetwork: false, refreshOnCreate: false,
  })
  modelRuntime.registerNativeProvider(faux.provider)
  // As `pi install <path>` records it.
  const settingsManager = SettingsManager.inMemory({ packages: [PACKAGE], compaction: { enabled: false }, retry: { enabled: false } })
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager })
  await resourceLoader.reload()
  const { session, extensionsResult } = await createAgentSession({
    cwd, agentDir, modelRuntime, model: faux.getModel(), resourceLoader, settingsManager, sessionManager: SessionManager.inMemory(cwd),
  })
  expect(extensionsResult.errors).toEqual([])
  const notes: string[] = []
  await session.bindExtensions({ onError: error => { notes.push(String(error.error)) } })
  const end = async () => {
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' })
    session.dispose()
  }
  return { ...store, session, requests, notes, end }
}

const sent = (request: TranscriptContext) => JSON.stringify(request.messages)
const PROMPT = 'how do I deploy?'

it('a saved memory reaches the model, once per request, and never enters the session', async () => {
  const { plur, session, requests, notes, end } = await pi({ mode: 'on' }, { tool: 'plur_recall', input: { query: 'heron' } }, 'first', 'second')
  await plur.learn(RULE)
  await session.prompt(PROMPT)
  await session.prompt('and how do I deploy on Friday?')
  expect(requests).toHaveLength(3)
  expect(requests.map(r => count(JSON.stringify(r.messages.filter(m => m.role === 'system')), RULE))).toEqual([1, 1, 1])
  expect(sent(requests[2])).toContain('first')
  expect(JSON.stringify(session.sessionManager.getEntries().filter(e => !JSON.stringify(e).includes('toolResult')))).not.toContain(RULE)
  expect(notes).toEqual([])
  await end()
})

it('a memory the model saves is read back by a fresh PLUR, in the scope of the folder', async () => {
  const { plurPath, session, requests, end } = await pi({ mode: 'on', scope: 'project:app' },
    { tool: 'plur_learn', input: { statement: 'The staging host is called heron.' } }, 'saved')
  await session.prompt('remember this')
  expect(sent(requests[1])).toMatch(/Saved as ENG-[\w-]+ \(scope: project:app\)/)
  expect(await saved(plurPath)).toEqual([expect.objectContaining({ statement: 'The staging host is called heron.', scope: 'project:app' })])
  await end()
})

it('no tool the model sees has a scope argument', async () => {
  const { session, end } = await pi({ mode: 'on' })
  const tools = session.getAllTools().filter(t => t.name.startsWith('plur_'))
  expect(session.getActiveToolNames()).toEqual(expect.arrayContaining(['plur_recall', 'plur_learn', 'plur_feedback']))
  expect(Object.fromEntries(tools.map(t => [t.name, Object.keys((t.parameters as unknown as { properties: object }).properties)])))
    .toEqual({ plur_recall: ['query'], plur_learn: ['statement'], plur_feedback: ['engram_id', 'signal', 'injection_id'] })
  await end()
})

it('a broken store does not stop the agent, and the tool tells the model', async () => {
  const { plurPath, session, requests, notes, end } = await pi({ mode: 'on' }, { tool: 'plur_learn', input: { statement: 'x y z' } }, 'still here')
  writeFileSync(join(plurPath, 'engrams.yaml'), 'engrams: [')
  await session.prompt(PROMPT)
  expect(sent(requests[1])).toContain('PLUR error: ')
  expect(session.getLastAssistantText()).toBe('still here')
  expect(notes).toEqual([])
  expect(readFileSync(join(plurPath, 'engrams.yaml'), 'utf8')).toBe('engrams: [')
  await end()
})

describe('the folder decides', () => {
  it('off: no memory is added or saved, and the tools say so', async () => {
    const { plurPath, plur, session, requests, end } = await pi({ mode: 'off' }, { tool: 'plur_learn', input: { statement: 'x y z' } }, LEARNED)
    await plur.learn(RULE)
    await session.prompt('no, use pnpm, not npm')
    await end()
    expect(sent(requests[0])).not.toMatch(/PLUR Memory|blue-green/)
    expect(sent(requests[1])).toContain('PLUR memory is off here')
    expect(await saved(plurPath)).toHaveLength(1)
  })

  it('undecided: no memory is added or saved, and the model is told how the user can decide', async () => {
    plurCommand(true)
    const { plurPath, plur, session, requests, end } = await pi(null, LEARNED, 'second', 'third')
    await plur.learn(RULE)
    for (const prompt of [PROMPT, 'later', 'and on Friday?']) await session.prompt(prompt)
    await end()
    // The question, then a reminder of its commands, then nothing.
    expect(requests.map(r => sent(r).includes(' --on --nonce '))).toEqual([true, true, false])
    expect(sent(requests[0])).toContain('no decision for this folder yet')
    expect(sent(requests[0])).not.toContain(RULE)
    expect(await saved(plurPath)).toHaveLength(1)
  })

  it('undecided and without the plur command: the model is told once how to install it', async () => {
    plurCommand(false)
    const { session, requests, end } = await pi(null, 'first', 'second')
    await session.prompt(PROMPT)
    await session.prompt('and on Friday?')
    await end()
    expect(requests.map(r => count(sent(r), 'npm install -g @plur-ai/plur'))).toEqual([1, 0])
  })
})

it('saves a correction by the user and what the agent reports as learned, both as inferred', async () => {
  const { plurPath, session, end } = await pi({ mode: 'on', scope: 'project:app' }, LEARNED)
  await session.prompt('No, use pnpm, not npm in this repository.')
  await end()
  const rows = await saved(plurPath)
  expect(rows.map(r => r.source).sort()).toEqual(['pi:chat.message', 'pi:self-report'])
  expect(rows.map(r => r.scope)).toEqual(['project:app', 'project:app'])
  expect(rows.map(r => r.statement)).toContain('The deploy flag is --force on this host')
  expect(JSON.stringify(rows).match(/"inferred"/g)?.length).toBeGreaterThanOrEqual(2)
})
