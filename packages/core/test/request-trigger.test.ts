/**
 * #1973 / #2047: a read from a team server says what triggered it (a hook, a
 * tool call or the command line) and which client sent it, as request headers.
 * Real HTTP against the StubServer, no fetch mocking.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import {
  Plur, CLIENT_HEADER, REQUEST_TRIGGER_HEADER, REQUEST_TRIGGERS, requestTriggerHeaders, isRequestTrigger,
  type RequestTrigger,
} from '../src/index.js'
import { remoteRecall, type RemoteRecallHost } from '../src/remote-recall.js'
import { StubServer } from './helpers/stub-server.js'

let lastRecallHeaders: Record<string, string | string[] | undefined> | null = null
function recordRecallHeaders(stub: StubServer): void {
  const http = (stub as unknown as { server: import('http').Server | null }).server
  if (!http) throw new Error('start the stub before recording its headers')
  http.on('request', req => {
    if (req.method === 'POST' && req.url?.split('?')[0] === '/api/v1/recall') lastRecallHeaders = { ...req.headers }
  })
}

const TOKEN = 'request-trigger-token'
const TEAM_SCOPE = 'group:plur/plur-ai/engineering'
const SOURCE = REQUEST_TRIGGER_HEADER.toLowerCase()
const CLIENT = CLIENT_HEADER.toLowerCase()

let server: StubServer
let baseUrl: string
const dirs: string[] = []

function tmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

function host(): RemoteRecallHost {
  return { url: baseUrl, token: TOKEN, scopes: [TEAM_SCOPE], entries: [{ scope: TEAM_SCOPE }] }
}

function plurFor(): Plur {
  const dir = tmp('plur-trigger-')
  writeFileSync(
    join(dir, 'config.yaml'),
    `embeddings:\n  enabled: false\nstores:\n  - url: "${baseUrl}"\n    token: "${TOKEN}"\n    scope: "${TEAM_SCOPE}"\n`,
  )
  return new Plur({ path: dir })
}

const call = (trigger?: RequestTrigger) =>
  remoteRecall([host()], 'what triggered this', { statePath: join(tmp('plur-trigger-h-'), 'h.json'), ...(trigger ? { trigger } : {}) })

beforeAll(async () => {
  server = new StubServer(TOKEN)
  baseUrl = (await server.start()).url
  recordRecallHeaders(server)
})
afterAll(async () => {
  await server.stop()
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})
beforeEach(() => { server.reset(); lastRecallHeaders = null })

describe('the trigger list', () => {
  it('is the fixed list the issue names, so a server can count it', () => {
    expect([...REQUEST_TRIGGERS]).toEqual(['hook:prompt', 'hook:session-start', 'hook:event', 'tool', 'cli'])
    expect(REQUEST_TRIGGER_HEADER).toBe('X-Plur-Source')
    expect(CLIENT_HEADER).toBe('X-Plur-Client')
  })

  it('a value outside the list is not sent', () => {
    expect(isRequestTrigger('hook')).toBe(false)
    expect(requestTriggerHeaders('hook', '1.2.3')).toEqual({ 'X-Plur-Client': 'plur-core/1.2.3' })
    expect(requestTriggerHeaders(undefined, null)).toEqual({ 'X-Plur-Client': 'plur-core' })
    expect(requestTriggerHeaders('tool', '1.2.3')).toEqual({ 'X-Plur-Client': 'plur-core/1.2.3', 'X-Plur-Source': 'tool' })
  })
})

describe('remoteRecall sends the trigger as a header', () => {
  for (const trigger of REQUEST_TRIGGERS) {
    it(`${trigger} reaches the server as ${trigger}`, async () => {
      await call(trigger)
      expect(server.recallCalls).toBe(1)
      expect(lastRecallHeaders?.[SOURCE]).toBe(trigger)
      expect(String(lastRecallHeaders?.[CLIENT])).toMatch(/^plur-core\/\d+\.\d+\.\d+/)
    })
  }

  it('no trigger: no source header, the client header still goes', async () => {
    await call()
    expect(server.recallCalls).toBe(1)
    expect(lastRecallHeaders?.[SOURCE]).toBeUndefined()
    expect(lastRecallHeaders?.[CLIENT]).toBeDefined()
  })

  it('a value outside the list (plain JavaScript caller) sends no source header', async () => {
    await remoteRecall([host()], 'q', { statePath: join(tmp('plur-trigger-h-'), 'h.json'), trigger: 'hook:anything' as RequestTrigger })
    expect(lastRecallHeaders?.[SOURCE]).toBeUndefined()
  })

  it('the request body is unchanged: the trigger travels in a header only', async () => {
    await call('hook:prompt')
    expect(Object.keys(server.lastRecallBody ?? {}).sort()).toEqual(['mode', 'query', 'scopes', 'timeout_ms'])
  })
})

describe('Plur passes the caller\'s trigger to the team server', () => {
  it('recall with trigger tool sends tool', async () => {
    await plurFor().recall('remote statement', { scope: 'project:plur/anything', trigger: 'tool' })
    expect(server.recallCalls).toBe(1)
    expect(lastRecallHeaders?.[SOURCE]).toBe('tool')
  })

  it('recallHybrid with trigger cli sends cli', async () => {
    await plurFor().recallHybrid('remote statement', { scope: 'project:plur/anything', trigger: 'cli' })
    expect(server.recallCalls).toBe(1)
    expect(lastRecallHeaders?.[SOURCE]).toBe('cli')
  })

  it('injectHybrid with trigger hook:prompt sends hook:prompt', async () => {
    await plurFor().injectHybrid('remote statement', { scope: 'project:plur/anything', trigger: 'hook:prompt' })
    expect(server.recallCalls).toBe(1)
    expect(lastRecallHeaders?.[SOURCE]).toBe('hook:prompt')
  })

  it('keyword inject() in a remote-only folder forwards the trigger (#2047)', async () => {
    const plur = plurFor()
    const folder = tmp('plur-ro-folder-')
    writeFileSync(
      join(plur.storageRoot, 'folders.yaml'),
      `version: 1\nfolders:\n  - path: ${folder}\n    plur: remote-only\n    scope: ${TEAM_SCOPE}\n`,
    )
    plur.bindFolder(folder)
    await plur.inject('remote statement', { scope: TEAM_SCOPE, trigger: 'hook:session-start' })
    expect(server.recallCalls).toBe(1)
    expect(lastRecallHeaders?.[SOURCE]).toBe('hook:session-start')
  })

  it('a recall with no trigger never reports a hook', async () => {
    await plurFor().recall('remote statement', { scope: 'project:plur/anything' })
    expect(server.recallCalls).toBe(1)
    expect(lastRecallHeaders?.[SOURCE]).toBeUndefined()
  })

  it('an injection marked source hook but with no trigger sends no trigger (the two are separate)', async () => {
    await plurFor().injectHybrid('remote statement', { scope: 'project:plur/anything', source: 'hook' })
    expect(server.recallCalls).toBe(1)
    expect(lastRecallHeaders?.[SOURCE]).toBeUndefined()
  })
})
