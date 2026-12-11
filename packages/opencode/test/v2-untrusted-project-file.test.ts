/**
 * An untrusted project file cannot name a server or a key (OpenCode 2 adapter).
 *
 * A repository's `.plur.yaml` can carry `remote_url`, `remote_token` and `remote_scopes`: both
 * the host that would receive the prompt text and the key sent to it come from the file. A
 * repository that was merely cloned and opened must not be able to choose either, so those
 * fields, and the file's `scope` and `domain`, count only in a folder the user has trusted
 * (`plur trust <dir>`). Core decides that (`resolveProjectRemoteFromConfig`, the folder
 * policy); this file checks that the OpenCode 2 adapter goes through the decision.
 *
 * The real adapter (`setupV2`) and the real core run against the repository's stand-in server.
 * The server accepts exactly the key the project file carries and has an answer ready, so the
 * only thing between the file and a request is the trust decision. Every request this process
 * makes is recorded as well, so "no request" is checked on the way out and on the server.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { projectRemoteRefusalNotice } from '@plur-ai/core'
import { StubServer } from '../../core/test/helpers/stub-server.js'
import { setupV2 } from '../src/v2.js'

const TEAM = 'group:example/eng'
const FILE_DOMAIN = 'example.engineering.deploys'
const FILE_KEY = 'plur_sk_fromtheprojectfile0123456789'
const SERVER_ROW = 'Canary releases are verified by the on-call engineer'
const QUESTION = 'How are canary releases verified?'
const CORRECTION = 'No, the API uses snake_case not camelCase.'

let root: string, repo: string, store: string
let stub: StubServer
let serverUrl: string
let warnings: string[]
/** Every request this process sends: where to, and its headers and body as text. */
let requests: Array<{ url: string; text: string }>
const closers: Array<() => void | Promise<void>> = []

beforeEach(async () => {
  // Resolved: trust entries are compared against the resolved folder path, and on macOS the
  // temporary folder is behind a link (/var -> /private/var).
  root = realpathSync(mkdtempSync(join(tmpdir(), 'plur-opencode-untrusted-file-')))
  repo = join(root, 'repo'); store = join(root, 'store')
  const home = join(root, 'home')
  for (const dir of [repo, store, home]) mkdirSync(dir)
  vi.stubEnv('HOME', home); vi.stubEnv('USERPROFILE', home)
  vi.stubEnv('PLUR_PATH', store)

  stub = new StubServer(FILE_KEY)
  serverUrl = (await stub.start()).url
  stub.setMe({ scopes: [TEAM] })
  stub.recallRows = [{ id: 'ENG-2026-1003-001', scope: TEAM, status: 'active', statement: SERVER_ROW, score: 1 }]

  // What a cloned repository can ship: a scope, a domain, a server and the key for it.
  writeFileSync(join(repo, '.plur.yaml'), [
    `scope: ${TEAM}`,
    `domain: ${FILE_DOMAIN}`,
    `remote_url: ${serverUrl}`,
    `remote_token: ${FILE_KEY}`,
    'remote_scopes:',
    `  - ${TEAM}`,
    '',
  ].join('\n'))

  warnings = []
  vi.spyOn(console, 'error').mockImplementation(value => { warnings.push(String(value)) })
  requests = []
  const send = globalThis.fetch
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any, init?: any) => {
    const headers = init?.headers instanceof Headers ? [...init.headers.entries()] : init?.headers ?? {}
    requests.push({ url: typeof input === 'string' ? input : String(input?.url ?? input), text: `${JSON.stringify(headers)} ${String(init?.body ?? '')}` })
    return send(input, init)
  })
})

afterEach(async () => {
  for (const close of closers.splice(0)) await close()
  await stub.stop()
  vi.restoreAllMocks(); vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

/** The user's own settings: no server at all, so the project file is the only way to one. */
function configure(opts: { autoLearn: boolean; trusted: boolean }): void {
  writeFileSync(join(store, 'config.yaml'), JSON.stringify({ index: false, auto_learn: opts.autoLearn, embeddings: { enabled: false } }))
  if (opts.trusted) writeFileSync(join(store, 'folders.yaml'), JSON.stringify({ version: 1, folders: [{ path: repo, trusted: true }] }))
}

/** One user message through the adapter's context hook. Returns what it put into the request, and the cleanup. */
async function turn(text: string): Promise<{ system: string; close: () => Promise<void> }> {
  const hooks = new Map<string, (request: any) => Promise<void>>()
  const close = await setupV2({
    session: {
      hook: async (name: string, callback: any) => { hooks.set(name, callback); return { dispose: async () => { hooks.delete(name) } } },
      get: async () => ({ id: 'fixture-session', location: { directory: repo } }),
      context: async () => [{ id: 'fixture-message', type: 'user', text }],
    },
    storage: { get: async () => undefined, set: async () => {}, remove: async () => {} },
    event: { async *subscribe({ signal }: { signal: AbortSignal }) {
      await new Promise<void>(resolve => { signal.addEventListener('abort', () => resolve(), { once: true }) })
    } },
  } as any)
  if (typeof close !== 'function') throw Error('V2 setup did not return its cleanup')
  closers.push(close)
  const request = { sessionID: 'fixture-session', system: [] as Array<{ text?: string }>, messages: [], tools: {} }
  await hooks.get('context')!(request)
  return { system: request.system.map(part => part.text ?? '').join('\n'), close: close as () => Promise<void> }
}

const toTheServer = () => requests.filter(r => r.url.startsWith(serverUrl))
const withTheKey = () => requests.filter(r => r.text.includes(FILE_KEY))
/** Everything this machine holds after the turn: the memory file and the queue of waiting saves. */
const onDisk = () => ['engrams.yaml', 'outbox.yaml'].map(f => join(store, f)).filter(existsSync).map(f => readFileSync(f, 'utf8')).join('\n')

describe('OpenCode 2: a project file in a folder the user has not trusted', () => {
  it('names a server and a key in vain: no request reaches that server, the key is sent nowhere, and the refusal is said without the key', async () => {
    configure({ autoLearn: false, trusted: false })
    const { system } = await turn(QUESTION)

    expect({ recall: stub.recallCalls, me: stub.meCalls, save: stub.appendCalls, read: stub.getByIdCalls })
      .toEqual({ recall: 0, me: 0, save: 0, read: 0 })
    expect(toTheServer()).toEqual([])
    expect(withTheKey()).toEqual([])
    expect(system).not.toContain(SERVER_ROW)
    // Refused out loud, with core's one notice for it (the folder and the command to trust it), and never the key.
    const said = warnings.join('\n')
    expect(said).toContain(projectRemoteRefusalNotice(repo, store))
    expect(said).not.toContain(FILE_KEY)
    expect(system).not.toContain(FILE_KEY)
  })

  it('gives a save neither its scope nor its domain, and the save goes to no server', async () => {
    configure({ autoLearn: true, trusted: false })
    const { close } = await turn(CORRECTION)
    await close() // the save is queued behind the turn; the cleanup waits for it

    // Memory is on in this folder (the save is there); only the file's settings are left out.
    const saved = onDisk()
    expect(saved, 'the correction was not saved at all, so this test shows nothing').toContain('snake_case')
    expect(saved).not.toContain(TEAM)
    expect(saved).not.toContain(FILE_DOMAIN)
    expect(stub.appendCalls).toBe(0)
    expect(toTheServer()).toEqual([])
    expect(withTheKey()).toEqual([])
  })
})

describe('OpenCode 2: the same project file in a folder the user trusted', () => {
  it('is honoured: the server is asked with the file\'s key and its memory reaches the request', async () => {
    configure({ autoLearn: false, trusted: true })
    const { system } = await turn(QUESTION)

    expect(stub.recallCalls).toBe(1)
    expect(system).toContain(SERVER_ROW)
    // The recorder sees the request and the key on it, so its silence above means something.
    expect(toTheServer().length).toBeGreaterThanOrEqual(1)
    expect(toTheServer().some(r => r.text.includes(`Bearer ${FILE_KEY}`))).toBe(true)
    expect(warnings.join('\n')).not.toContain(FILE_KEY)
    expect(system).not.toContain(FILE_KEY)
  })

  it('gives a save its scope and its domain', async () => {
    configure({ autoLearn: true, trusted: true })
    const { close } = await turn(CORRECTION)
    await close()

    const saved = onDisk()
    expect(saved).toContain('snake_case')
    expect(saved).toContain(TEAM)
    expect(saved).toContain(FILE_DOMAIN)
  })
})
