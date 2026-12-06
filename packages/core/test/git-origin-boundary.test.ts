/**
 * A team server that lists its repositories gets no request from a repository
 * it does not list, `dial: always` included, unless the call names one of its
 * scopes. An untrusted `.plur.yaml` gets no server dialled at all.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { execFileSync } from 'child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import yaml from 'js-yaml'
import { Plur, projectRemoteSuppressedNotice } from '../src/index.js'
import { StubServer } from './helpers/stub-server.js'

const SCOPE = 'project:acme/team/backend'
let home: string, root: string, repo: string, stub: StubServer, plur: Plur

beforeEach(async () => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'plur-origin-boundary-')))
  root = join(home, '.plur'); repo = join(home, 'repo')
  mkdirSync(root); mkdirSync(repo)
  execFileSync('git', ['init', '-q', repo])
  execFileSync('git', ['-C', repo, 'remote', 'add', 'origin', 'https://gitlab.example.com/me/hobby.git'])
  stub = new StubServer('fixture-token')
  const { url, token } = await stub.start()
  writeFileSync(join(root, 'config.yaml'), yaml.dump({ index: false, embeddings: { enabled: false },
    stores: [{ url, token, scope: SCOPE, scopes: [SCOPE], enterprise: {}, scope_settings: { [SCOPE]: { dial: 'always' } },
      discovery: { status: 'ok', scopes_status: 'ok', discovered_at: new Date().toISOString(),
        gitlab_host: 'gitlab.example.com', project_paths: { [SCOPE]: 'team/backend' } } }] }))
  plur = new Plur({ path: root, autoDiscover: false })
})
afterEach(async () => { plur.close(); await stub.stop(); rmSync(home, { recursive: true, force: true }) })

const bind = (entry: Record<string, unknown> | null) => {
  if (entry) writeFileSync(join(root, 'folders.yaml'), yaml.dump({ version: 1, folders: [{ path: repo, ...entry }] }))
  return plur.bindFolder(repo, { home })
}
const recall = (o: Record<string, unknown> = {}) => plur.recallHybridWithMeta('canary deployments', o)

describe('a repository the server does not list', () => {
  it.each([
    ['turned on', { plur: 'on' }, {}],
    ['turned on, with a personal scope on the call', { plur: 'on' }, { scope: 'global' }],
    ['with a local scope of its own', { plur: 'on', scope: 'project:hobby' }, { scope: 'project:hobby' }],
    ['with a local scope of its own, unscoped call', { plur: 'on', scope: 'project:hobby' }, {}],
  ])('%s: no request', async (_name, entry, opts) => {
    bind(entry)
    await recall(opts)
    expect(stub.recallCalls).toBe(0)
  })

  it('warming the caches at session start loads nothing from it', async () => {
    stub.seedEngram({ id: 'ENG-2026-12-01-001', scope: SCOPE, status: 'active', data: { statement: 'Canary rows from the team' } })
    bind({ plur: 'on' })
    await plur.warmRemoteCaches()
    expect((await plur.list({})).map(e => e.statement)).not.toContain('Canary rows from the team')
    plur.bindFolderPolicy(home, { mode: 'on', remoteAllowed: false, source: 'map' })
    await plur.warmRemoteCaches()
    expect((await plur.list({})).map(e => e.statement)).toContain('Canary rows from the team')
  })

  it('a call that names the team scope still works', async () => {
    bind({ plur: 'on' })
    await recall({ scope: SCOPE })
    expect(stub.recallCalls).toBe(1)
    expect((await plur.learnRouted('Canary first', { scope: SCOPE })).scope).toBe(SCOPE)
    expect(stub.appendCalls).toBe(1)
  })

  it('a save queued elsewhere waits, and an explicit flush sends it', async () => {
    stub.appendErrorResponse = { status: 503, body: '{}' }
    bind({ plur: 'on' })
    await plur.learnRouted('Canary batches are small', { scope: SCOPE })
    stub.appendErrorResponse = null
    const calls = stub.appendCalls
    const held = await plur.flushOutbox()
    expect(stub.appendCalls).toBe(calls)
    expect(held.skipped).toBe(1)
    expect(held.expired_warnings.join()).toContain('does not list this repository')
    expect(await plur.outboxCount()).toBe(1)
    expect((await plur.flushOutbox({ force: true })).flushed).toBe(1)
  })

  it('forgetting or rating a local memory asks the server nothing', async () => {
    bind({ plur: 'on' })
    const row = await plur.learn('The hobby build uses make', { scope: 'global' })
    await plur.feedback(row.id, 'positive')
    await plur.forget(row.id, undefined, { force: true })
    expect([stub.getByIdCalls, stub.meCalls, stub.deleteCalls]).toEqual([0, 0, 0])
  })
})

it('control: a listed, trusted repository and a folder outside git dial the always store', async () => {
  execFileSync('git', ['-C', repo, 'remote', 'set-url', 'origin', 'https://gitlab.example.com/team/backend.git'])
  bind({ trusted: true })
  await recall({ scope: 'global' })
  expect(stub.recallCalls).toBe(1)
  rmSync(join(repo, '.git'), { recursive: true })
  const fresh = new Plur({ path: root, autoDiscover: false })
  fresh.bindFolder(repo, { home })
  await fresh.recallHybridWithMeta('canary deployments')
  fresh.close()
  expect(stub.recallCalls).toBe(2)
})

it('a trusted project\'s own server: not searched without a scope, which the notice says, and searched once the folder has one (#1735)', async () => {
  const own = new StubServer('own-token')
  const { url, token } = await own.start()
  try {
    writeFileSync(join(repo, '.plur.yaml'), `remote_url: ${url}\nremote_token: ${token}\n`)
    const search = async (policy: ReturnType<typeof bind>) =>
      recall({ ...(policy.scope ? { scope: policy.scope } : {}), remote_project: { url, token, scopes: ['group:other/eng'] } })
    const local = bind({ trusted: true })
    await search(local)
    expect(own.recallCalls).toBe(0)
    expect(projectRemoteSuppressedNotice(local, repo, root)).toContain('is not searched here')
    const scoped = bind({ trusted: true, scope: 'project:hobby' })
    await search(scoped)
    expect(own.recallCalls).toBe(1)
    expect(projectRemoteSuppressedNotice(scoped, repo, root)).toBeNull()
  } finally { await own.stop() }
})

it.each([`scope: ${SCOPE}\n`, 'remote_url: http://127.0.0.1:9/\nremote_token: x\n'])('an untrusted .plur.yaml (%j) gets no server dialled', async text => {
  rmSync(join(repo, '.git'), { recursive: true })
  writeFileSync(join(repo, '.plur.yaml'), text)
  const policy = bind(null)
  expect(policy).toMatchObject({ mode: 'on', reason: 'untrusted-plur-yaml' })
  expect(policy.scope).toBeUndefined()
  await recall()
  await recall({ scope: 'global' })
  expect(stub.recallCalls).toBe(0)
})
