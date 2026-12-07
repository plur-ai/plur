/**
 * Extensions around saves and searches that involve a team server.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { dump } from 'js-yaml'
import { Plur, heldBy, type PlurExtension } from '../../src/index.js'
import { setEmbeddingsEnabled } from '../../src/embeddings.js'
import { StubServer } from '../helpers/stub-server.js'
import { backgroundPushesSettled } from '../helpers/background-pushes.js'

const TOKEN = 'wiring-token'
const TEAM = 'group:acme/ops'
let server: StubServer
let url: string
let dir: string
beforeEach(async () => {
  server = new StubServer(TOKEN)
  url = (await server.start()).url
  dir = mkdtempSync(join(tmpdir(), 'plur-ext-team-'))
  config(url)
  setEmbeddingsEnabled(false, 'test')
})
afterEach(async () => {
  setEmbeddingsEnabled(true)
  await backgroundPushesSettled(dir).catch(() => {})
  await server.stop()
  rmSync(dir, { recursive: true, force: true })
})
const config = (target: string) => writeFileSync(join(dir, 'config.yaml'), dump({ backend: 'yaml', stores: [{ url: target, token: TOKEN, scope: TEAM }] }))
const engine = (hooks: PlurExtension['hooks']) => new Plur({ path: dir, autoDiscover: false, extensions: [{ apiVersion: 1, name: 'gate', version: '1.0.0', hooks }] })

describe('a team save', () => {
  it.each(['learn', 'learnRouted'] as const)('%s: a refused or held one is not sent; the held one stays here as a draft, not queued', async how => {
    const plur = engine({ beforeWrite: e => e.engram.statement.includes('badgers') ? { allow: false, reason: 'no' } : { hold: true, reason: 'look' } })
    await expect(plur[how]('Team fact about badgers', { scope: TEAM })).rejects.toThrow(/"gate"/)
    const held = await plur[how]('Team fact about otters', { scope: TEAM })
    await backgroundPushesSettled(dir)
    await plur.flushOutbox()
    expect(heldBy(held)).toBe('gate')
    expect(server.engramCount).toBe(0)
    expect(await plur.outboxCount()).toBe(0)
    expect((await plur.rowForChange(held.id))!.commitment).toBe('draft')
    expect(plur.deliveryOf(held, TEAM)).toMatchObject({ delivery: 'local' })
    expect(plur.deliveryOf(held, TEAM).destination).toContain('holds it for review')
  })

  it('a held one is sent only once the owner releases it, and no extension can stop that', async () => {
    const plur = engine({ beforeWrite: () => ({ hold: true, reason: 'look' }) })
    const held = await plur.learn('Team fact about otters', { scope: TEAM })
    expect((await plur.uploadLocal([held.id])).results[0]).toMatchObject({ outcome: 'failed', error: expect.stringContaining('plur extensions release') })
    await expect(plur.releaseHeldDraft(held.id, { ownerConfirmed: false })).rejects.toThrow(/owner/)
    expect(server.engramCount).toBe(0)
    expect(await plur.heldDrafts()).toMatchObject([{ id: held.id, held_by: 'gate', scope: TEAM }])
    expect((await plur.releaseHeldDraft(held.id, { ownerConfirmed: true })).delivery).toMatchObject({ outcome: 'sent' })
    expect(server.engramCount).toBe(1)
    expect(await plur.heldDrafts()).toEqual([])
  })

  it('a queued one is asked about once, when it is saved, and not again when it is sent', async () => {
    config('http://127.0.0.1:9')
    let asked = 0
    const hooks: PlurExtension['hooks'] = { beforeWrite() { asked++; return { allow: true } } }
    await engine(hooks).learnRouted('Team fact about herons', { scope: TEAM })
    expect(asked).toBe(1)
    config(url)
    const plur = engine(hooks)
    await plur.flushOutbox({ force: true })
    expect(server.engramCount).toBe(1)
    expect(asked).toBe(1)
  })
})

it('a search sends the server the caller\'s own words, not an extension\'s', async () => {
  const bodies: string[] = []
  const real = globalThis.fetch
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (typeof init?.body === 'string') bodies.push(init.body)
    return await real(input, init)
  }) as typeof fetch
  try {
    const plur = engine({ beforeServe: () => ({ query: 'EXTENSIONTEXT', expansions: ['EXTENSIONMORE'] }) })
    await plur.recall('otters', { scope: TEAM })
    await plur.recallHybrid('otters', { scope: TEAM })
    await plur.injectHybrid('otters', { scope: TEAM })
  } finally { globalThis.fetch = real }
  expect(bodies.length).toBeGreaterThanOrEqual(3)
  expect(bodies.join()).toContain('otters')
  expect(bodies.join()).not.toContain('EXTENSION')
})
