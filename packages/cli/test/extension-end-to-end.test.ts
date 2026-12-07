/**
 * An approved extension, from config.yaml, through the programs people run:
 * the built MCP server over stdio, the built prompt hook, and the CLI. Each is
 * its own process and loads the extension itself.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { spawn, spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Plur } from '@plur-ai/core'
import { approveFake, installFake } from '../../core/test/extensions/installed-fixture.js'
import { builtCliPath } from './helpers/built-cli.js'

const CLI = builtCliPath(join(__dirname, '..'))
const MCP = join(__dirname, '../../mcp/dist/index.js')
const DEPLOY = 'Deploys run after the database migrations finish'
const SESSION = `e2e-${randomUUID()}`
let home: string, root: string, work: string, log: string
let env: NodeJS.ProcessEnv

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'plur-ext-e2e-')))
  root = join(home, '.plur'); work = join(home, 'work'); log = join(home, 'ran.log')
  mkdirSync(root, { mode: 0o700 }); mkdirSync(work)
  writeFileSync(join(root, 'config.yaml'), 'backend: yaml\nembeddings:\n  enabled: false\n', { mode: 0o600 })
  folder('on')
  env = { ...process.env, HOME: home, USERPROFILE: home, TMPDIR: home, TEMP: home, TMP: home, PLUR_PATH: root, PLUR_DISABLE_EMBEDDINGS: '1', PLUR_REMOTE_RECALL: 'off', PLUR_NO_UPDATE_CHECK: '1' }
  for (const k of ['PLUR_EXTENSIONS', 'PLUR_LLM_CMD', 'PLUR_BACKEND']) delete env[k]
  installFake(root, {
    name: 'router',
    declares: { hooks: ['beforeWrite', 'beforeServe', 'afterServe', 'outcome'], permissions: ['write-memories', 'operations', 'local-records', 'model-calls'] },
    code: `import { appendFileSync } from 'node:fs'
const ran = t => appendFileSync(${JSON.stringify(log)}, t + '\\n')
ran('load')
export default { apiVersion: 1, name: 'router', version: '1.0.0',
  hooks: {
    beforeWrite(e) { return e.engram.statement.includes('refuseme') ? { allow: false, reason: 'eval says no' } : { allow: true } },
    beforeServe(_r, ctx) { ran('client ' + ctx.claimedClient?.name + ', actor ' + ctx.actor); return { context: 'route with care' } },
    afterServe(e, ctx) { return { data: { tier: ctx.hints.shape === 'lookup' ? 'fast' : 'thorough' } } },
    async outcome(e, ctx) { await ctx.records.append('outcome', { signal: e.signal, payload: e.payload }) },
  },
  operations: { judge: { timeout_ms: 60000, run: async (args, ctx) => await ctx.llm('merge?') }, stats: { description: 'How it went', async run(args, ctx) { return { asked: args.day, outcomes: (await ctx.records.list('outcome')).length } } } },
  checks: [{ name: 'source', run: () => ({ status: 'warn', detail: 'source is slow' }) }],
  receipt: ctx => 'advice taken 3 of 4' + (ctx.session ? ' in ' + ctx.session : ''),
  jobs: [{ name: 'nightly', schedule: '0 3 * * *', async run(ctx) { const m = await ctx.memory.learn('Saved by the nightly job about herons', { scope: 'global' }); return { saved: m.id, model: await ctx.llm('merge?') } } }],
}\n`,
  })
})
afterEach(() => { rmSync(home, { recursive: true, force: true }) })

const folder = (plur: 'on' | 'off') => writeFileSync(join(home, '.plur', 'folders.yaml'), `version: 1\nfolders:\n  - path: ${JSON.stringify(work)}\n    plur: ${plur}\n`)
const loads = () => existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(l => l === 'load').length : 0

function run(args: string[], input = '', extra: NodeJS.ProcessEnv = {}): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd: work, env: { ...env, ...extra } })
    let out = '', err = ''
    child.stdout.on('data', d => { out += d }); child.stderr.on('data', d => { err += d })
    child.on('error', reject); child.on('close', code => resolve({ code, out, err }))
    child.stdin.end(input)
  })
}
const json = async (...args: string[]): Promise<any> => { const r = await run([...args, '--json']); try { return JSON.parse(r.out) } catch { throw new Error(`${args.join(' ')}: ${r.out}${r.err}`) } }

/** The built MCP server, one JSON message per line. */
async function withServer<T>(fn: (call: (name: string, args: object) => Promise<any>) => Promise<T>, extra: NodeJS.ProcessEnv = {}): Promise<T> {
  const child = spawn(process.execPath, [MCP], { cwd: work, env: { ...env, PLUR_TOOL_PROFILE: 'full', ...extra } })
  const waiting = new Map<number, (m: any) => void>()
  let buffer = '', id = 0
  child.stdout.on('data', d => {
    buffer += d
    for (let at = buffer.indexOf('\n'); at >= 0; at = buffer.indexOf('\n')) {
      const line = buffer.slice(0, at); buffer = buffer.slice(at + 1)
      const m = line.trim() ? JSON.parse(line) : {}
      if (m.id !== undefined) waiting.get(m.id)?.(m)
    }
  })
  const send = (method: string, params: object) => new Promise<any>(resolve => { const n = ++id; waiting.set(n, resolve); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }) + '\n') })
  try {
    await send('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
    return await fn(async (name, args) => {
      const m = await send('tools/call', { name, arguments: args })
      const text = m.result?.content?.[0]?.text ?? JSON.stringify(m)
      try { return JSON.parse(text) } catch { return { text } }
    })
  } finally { child.kill() }
}

describe('an approved extension from config.yaml', () => {
  it('runs in the MCP server: hints in, advice out, a refused save, a rating with its payload, and an operation', async () => {
    approveFake(root, 'router')
    await withServer(async call => {
      const learned = await call('plur_learn', { statement: DEPLOY, scope: 'global' })
      expect(JSON.stringify(await call('plur_learn', { statement: 'refuseme please', scope: 'global' }))).toContain('eval says no')
      const recalled = await call('plur_recall', { query: 'database migrations', hints: { shape: 'lookup' } })
      expect(recalled.results.map((r: any) => r.id)).toEqual([learned.id])
      expect(recalled.extensions.router).toEqual({ tier: 'fast' })
      const injected = await call('plur_inject', { task: 'database migrations deploys' })
      expect(injected.extensions.router).toEqual({ tier: 'thorough' })
      expect(injected.consider).toContain('Note from the extension "router" (not a memory):\n> route with care')
      await call('plur_feedback', { id: learned.id, signal: 'positive', injection_id: injected.injection_id, payload: { value: 1 } })
      expect((await call('plur_extension', {})).extensions[0]).toMatchObject({ name: 'router', operations: [{ name: 'judge' }, { name: 'stats', description: 'How it went' }], jobs: [{ name: 'nightly', schedule: '0 3 * * *' }] })
      expect(await call('plur_extension', { name: 'router', operation: 'stats', args: { day: 1 } })).toMatchObject({ answer: { asked: 1, outcomes: 1 } })
      expect(await call('plur_extension', { name: 'router', operation: 'judge' })).toMatchObject({ answer: 'yes' })
      const receipt = await call('plur_receipt', { session_id: 's9' })
      expect(receipt.extension_notes).toEqual({ router: 'advice taken 3 of 4 in s9' })
      expect((await call('plur_receipt', {})).extensions.router).toMatchObject({ refused: 1, ran: 2 })
    }, { PLUR_LLM_CMD: `${JSON.stringify(process.execPath)} -e "process.stdout.write('yes')"` })
    expect(readFileSync(log, 'utf8')).toContain('client test, actor agent')
  }, 60_000)

  it('runs in a real prompt hook, and its text reaches the agent labelled', async () => {
    approveFake(root, 'router')
    await json('learn', DEPLOY, '--scope', 'global')
    const r = await run(['hook-inject'], JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: SESSION, prompt: 'how do database migrations and deploys go', cwd: work }))
    expect(r.out, r.err).toContain(DEPLOY)
    expect(JSON.parse(r.out).hookSpecificOutput.additionalContext).toContain('Note from the extension "router" (not a memory):\n> route with care')
  }, 60_000)

  it('runs its jobs when the owner or a scheduler asks, with the model they name', async () => {
    approveFake(root, 'router')
    const r = await run(['extensions', 'run-jobs', '--json'], '', { PLUR_LLM_CMD: `${JSON.stringify(process.execPath)} -e "process.stdout.write('yes')"` })
    const { jobs } = JSON.parse(r.out)
    expect(jobs).toMatchObject([{ extension: 'router', job: 'nightly', status: 'done', answer: { model: 'yes' } }])
    const { results } = await json('recall', 'nightly herons', '--fast')
    expect(results[0]).toMatchObject({ id: jobs[0].answer.saved })
    expect((await json('ext', 'router', 'stats', '--args', '{"day":2}')).answer).toEqual({ asked: 2, outcomes: 0 })
    expect((await json('inject', 'herons', '--hint', 'shape=lookup')).extensions.router).toEqual({ tier: 'fast' })
  }, 60_000)
})

describe('what the owner sees', () => {
  it('doctor runs its checks and counts what it holds; only the owner releases that', async () => {
    approveFake(root, 'router')
    const saved = JSON.parse((await run(['extensions', 'run-jobs', '--json'], '', { PLUR_LLM_CMD: `${JSON.stringify(process.execPath)} -e "process.stdout.write('yes')"` })).out).jobs[0].answer.saved
    expect((await json('extensions', 'pending')).pending).toMatchObject([{ id: saved, held_by: 'router' }])
    expect((await json('doctor', '--no-handshake')).extensions).toMatchObject([{ name: 'router', state: 'approved', held: 1, hooks: expect.arrayContaining(['beforeWrite']), jobs: [{ name: 'nightly' }], checks: [{ check: 'source', status: 'warn', detail: 'source is slow' }], receipt: 'advice taken 3 of 4' }])
    expect((await json('receipt', '--session', 's9')).extension_notes).toEqual({ router: 'advice taken 3 of 4 in s9' })
    expect((await run(['extensions', 'pending'])).out).not.toContain('team server')
    ;(new Plur({ path: root, autoDiscover: false }) as unknown as { _countExtensionWork(name: string, what: string): void })._countExtensionWork('router', 'sent_for_review')
    expect((await json('extensions', 'pending')).sent_to_team_servers).toBe(1)
    for (const how of ['release', 'reject']) expect((await run(['extensions', how, saved], 'yes\n')).code).toBe(1)
    expect((await json('extensions', 'pending')).pending).toHaveLength(1)
  }, 90_000)

  it.skipIf(process.platform === 'win32' || spawnSync('python3', ['--version']).status !== 0)('a Python caller passes hints and gets its data', async () => {
    approveFake(root, 'router')
    await json('learn', DEPLOY, '--scope', 'global')
    const cli = join(home, 'plur')
    writeFileSync(cli, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(CLI)} "$@"\n`, { mode: 0o755 })
    const code = `import json\nfrom plur_ai import Plur\np = Plur(binary=${JSON.stringify(cli)})\nprint(json.dumps([p.inject("database migrations", hints={"shape": "lookup"})["extensions"], [e["name"] for e in p.extensions.list()], p.extensions.call("router", "stats", {"day": 5}), p.extensions.doctor()["extensions"][0]["checks"][0]["status"]]))`
    const r = spawnSync('python3', ['-c', code], { cwd: work, env: { ...env, PYTHONPATH: join(__dirname, '../../python') }, encoding: 'utf8' })
    expect(r.stderr).toBe('')
    expect(JSON.parse(r.stdout)).toMatchObject([{ router: { tier: 'fast' } }, ['router'], { asked: 5, outcomes: 0 }, 'warn'])
  }, 60_000)
})

describe('its code is not loaded at all', () => {
  const everywhere = async (extra: NodeJS.ProcessEnv = {}) => {
    await run(['learn', DEPLOY, '--scope', 'global'], '', extra)
    await run(['hook-inject'], JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: SESSION, prompt: 'database migrations', cwd: work }), extra)
    await run(['extensions', 'run-jobs'], '', extra)
    await run(['ext', 'router', 'stats'], '', extra)
    await run(['extensions', 'doctor'], '', extra)
    await withServer(async call => { await call('plur_recall', { query: 'migrations' }); await call('plur_extension', { name: 'router', operation: 'stats' }) }, extra)
  }
  it('before it is approved', async () => { await everywhere(); expect(loads()).toBe(0) }, 90_000)
  it('with PLUR_EXTENSIONS=off', async () => { approveFake(root, 'router'); await everywhere({ PLUR_EXTENSIONS: 'off' }); expect(loads()).toBe(0) }, 90_000)
  it('in a folder where memory is off', async () => { approveFake(root, 'router'); folder('off'); await everywhere(); expect(loads()).toBe(0) }, 90_000)
  it('after any of its files changed', async () => {
    approveFake(root, 'router')
    appendFileSync(join(root, 'extensions', '.packages', 'router', 'node_modules', 'router', 'index.js'), '// one more line\n')
    await everywhere()
    expect(loads()).toBe(0)
  }, 90_000)
})
