// The built package, put in place by Cline's own installer and loaded by its
// own plugin loader into a worker, in a real ClineCore session. The model is a
// server on this machine that speaks the OpenAI protocol and gives scripted replies.
import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { ClineCore, installPlugin } from '@cline/sdk'
import type { FolderChange } from '@plur-ai/core'
import { beforeAll, describe, expect, it, onTestFinished } from 'vitest'
import { count, LEARNED, plurCommand, RULE, saved, tempDir, tempStore } from '../../ai-sdk/test/store.js'

const PACKAGE = resolve(import.meta.dirname, '..')

beforeAll(async () => {
  // A slow machine must not fail the import; the limits of the hooks stay Cline's own.
  process.env.CLINE_PLUGIN_IMPORT_TIMEOUT_MS = '30000'
  // A tsup run of its own: Cline loads dist, and a stale one would prove nothing.
  execFileSync(join(PACKAGE, '../../node_modules/.bin/tsup'), ['--no-dts', '--no-clean'], { cwd: PACKAGE, stdio: 'ignore' })
  // The temporary HOME of this file. Core is linked there, in place of an npm install, which needs a network.
  mkdirSync(join(homedir(), 'node_modules/@plur-ai'), { recursive: true })
  symlinkSync(join(PACKAGE, '../core'), join(homedir(), 'node_modules/@plur-ai/core'), 'junction')
  // What npm would unpack.
  const unpacked = join(homedir(), 'plur-cline')
  cpSync(join(PACKAGE, 'dist'), join(unpacked, 'dist'), { recursive: true })
  const { dependencies, devDependencies: _, ...manifest } = JSON.parse(readFileSync(join(PACKAGE, 'package.json'), 'utf8'))
  expect(Object.keys(dependencies)).toEqual(['@plur-ai/core'])
  writeFileSync(join(unpacked, 'package.json'), JSON.stringify(manifest))
  const { installPath, entryPaths } = await installPlugin({ source: unpacked, sourceType: 'local' })
  expect(installPath.startsWith(join(homedir(), '.cline'))).toBe(true)
  expect(entryPaths).toEqual([expect.stringMatching(/dist\/index\.js$/)])
})

type Reply = string | { tool: string; input: object }
interface Request { messages: Array<{ role: string; content: unknown }>; tools: Array<{ function: { name: string; parameters: { properties: object } } }> }

/** A model server that gives these replies in order. */
async function modelServer(replies: Reply[]) {
  const requests: Request[] = []
  const left = [...replies]
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', part => { body += part })
    req.on('end', () => {
      requests.push(JSON.parse(body))
      const reply = left.shift() ?? 'out of replies'
      const chunk = (delta: object, finish_reason: string | null = null) => res.write(
        `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta, finish_reason }] })}\n\n`)
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      if (typeof reply === 'string') chunk({ role: 'assistant', content: reply })
      else chunk({ role: 'assistant', tool_calls: [{ index: 0, id: `call-${left.length}`, type: 'function', function: { name: reply.tool, arguments: JSON.stringify(reply.input) } }] })
      chunk({}, typeof reply === 'string' ? 'stop' : 'tool_calls')
      res.end('data: [DONE]\n\n')
    })
  })
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  onTestFinished(() => { server.close() })
  return { requests, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1` }
}

/** Run these prompts as one Cline session in a new folder. */
async function cline(options: { decision: FolderChange | null; replies: Reply[]; prompts: string[]; before?: (store: ReturnType<typeof tempStore>) => unknown }) {
  const cwd = realpathSync(tempDir('cline-project'))
  const store = tempStore(options.decision, cwd)
  await options.before?.(store)
  process.env.PLUR_PATH = store.plurPath
  onTestFinished(() => { delete process.env.PLUR_PATH })
  const { requests, baseUrl } = await modelServer(options.replies)
  const core = await ClineCore.create({ clientName: 'plur-test', backendMode: 'local' })
  const [prompt, ...more] = options.prompts
  const { sessionId, pluginIssues, result } = await core.start({
    prompt, interactive: true,
    config: {
      providerId: 'openai-compatible', modelId: 'm', apiKey: 'none', baseUrl, cwd, workspaceRoot: cwd, mode: 'act', systemPrompt: 'Be brief.',
      enableTools: true, enableSpawnAgent: false, enableAgentTeams: false,
    },
  })
  const answers = [result?.text]
  for (const next of more) answers.push((await core.send({ sessionId, prompt: next }))?.text)
  const history = await core.readMessages(sessionId)
  await core.stop(sessionId)
  await core.dispose()
  expect(pluginIssues ?? []).toEqual([])
  return { ...store, requests, answers, history }
}

const users = (request: Request) => JSON.stringify(request.messages.filter(m => m.role === 'user'))
const PROMPT = 'how do I deploy?'

it('a saved memory reaches every request of a turn once, and does not pile up over two turns', async () => {
  const { requests, answers, history } = await cline({
    decision: { mode: 'on' }, before: ({ plur }) => plur.learn(RULE),
    replies: [{ tool: 'plur_recall', input: { query: 'heron' } }, 'first', 'second'], prompts: [PROMPT, 'and how do I deploy on Friday?'],
  })
  expect(answers).toEqual(['first', 'second'])
  expect(requests.map(r => count(users(r), RULE))).toEqual([1, 1, 1])
  expect(requests.map(r => count(JSON.stringify(r), '[PLUR Memory System]'))).toEqual([1, 1, 1])
  expect(JSON.stringify(history)).toContain('and how do I deploy on Friday?')
  expect(JSON.stringify(history)).not.toContain('[PLUR Memory System]')
})

it('a memory the model saves is read back by a fresh PLUR, in the scope of the folder, and no tool has a scope argument', async () => {
  const { plurPath, requests } = await cline({
    decision: { mode: 'on', scope: 'project:app' }, prompts: ['remember this'],
    replies: [{ tool: 'plur_learn', input: { statement: 'The staging host is called heron.' } }, 'saved'],
  })
  expect(JSON.stringify(requests[1])).toMatch(/Saved as ENG-[\w-]+ \(scope: project:app\)/)
  expect(await saved(plurPath)).toEqual([expect.objectContaining({ statement: 'The staging host is called heron.', scope: 'project:app' })])
  const tools = requests[0].tools.map(t => t.function).filter(t => t.name.startsWith('plur_'))
  expect(Object.fromEntries(tools.map(t => [t.name, Object.keys(t.parameters.properties)])))
    .toEqual({ plur_recall: ['query'], plur_learn: ['statement'], plur_feedback: ['engram_id', 'signal', 'injection_id'] })
})

it('a broken store does not stop the agent, and the tool tells the model', async () => {
  const { requests, answers } = await cline({
    decision: { mode: 'on' }, prompts: [PROMPT], replies: [{ tool: 'plur_learn', input: { statement: 'x y z' } }, 'still here'],
    before: ({ plurPath }) => writeFileSync(join(plurPath, 'engrams.yaml'), 'engrams: ['),
  })
  expect(answers).toEqual(['still here'])
  expect(JSON.stringify(requests[1])).toContain('PLUR error: ')
})

describe('the folder decides', () => {
  it('off: no memory is added or saved, and the tools say so', async () => {
    const { plurPath, requests } = await cline({
      decision: { mode: 'off' }, before: ({ plur }) => plur.learn(RULE), prompts: ['no, use pnpm, not npm'],
      replies: [{ tool: 'plur_learn', input: { statement: 'x y z' } }, LEARNED],
    })
    expect(users(requests[0])).not.toMatch(/PLUR Memory|blue-green/)
    expect(JSON.stringify(requests[1])).toContain('PLUR memory is off here')
    expect(await saved(plurPath)).toHaveLength(1)
  })

  it('undecided: no memory is added or saved, and the model is told how the user can decide', async () => {
    plurCommand(true)
    const { plurPath, requests } = await cline({ decision: null, before: ({ plur }) => plur.learn(RULE), prompts: [PROMPT], replies: [LEARNED] })
    expect(users(requests[0])).toContain('no decision for this folder yet')
    expect(users(requests[0])).not.toContain(RULE)
    expect(await saved(plurPath)).toHaveLength(1)
  })
})

it('saves a correction by the user and what the agent reports as learned, both as inferred', async () => {
  const { plurPath } = await cline({
    decision: { mode: 'on', scope: 'project:app' }, prompts: ['No, use pnpm, not npm in this repository.'], replies: [LEARNED],
  })
  const rows = await saved(plurPath)
  expect(rows.map(r => r.source).sort()).toEqual(['cline:chat.message', 'cline:self-report'])
  expect(rows.map(r => r.scope)).toEqual(['project:app', 'project:app'])
  expect(rows.map(r => r.statement)).toContain('The deploy flag is --force on this host')
  expect(JSON.stringify(rows).match(/"inferred"/g)?.length).toBeGreaterThanOrEqual(2)
})
