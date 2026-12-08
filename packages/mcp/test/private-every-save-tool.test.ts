/**
 * Every MCP tool that saves honours `visibility: "private"` as plur_learn does:
 * the memory is stored with the mark, a team-scope save stays on this machine,
 * and a later move to a team scope is refused.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Plur } from '@plur-ai/core'
import { recordingStubServer, type RecordingStubServer } from '../../core/test/recording-stub-server.js'
import { getToolDefinitions } from '../src/tools.js'

const KEY = 'save-tool-fixture-key', TEAM = 'group:test', FACT = 'we always rotate the zebra keys on mondays'
let dir: string, stub: RecordingStubServer, plur: Plur
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'plur-mcp-private-'))
  stub = recordingStubServer(KEY)
  const { url } = await stub.start()
  writeFileSync(join(dir, 'config.yaml'), JSON.stringify({ index: false, embeddings: { enabled: false }, stores: [{ url, token: KEY, scope: TEAM, shared: true }] }))
  plur = new Plur({ path: dir, autoDiscover: false })
})
afterEach(async () => { plur.close(); await stub.stop(); rmSync(dir, { recursive: true, force: true }) })
const call = (name: string, args: Record<string, unknown>) => getToolDefinitions('full').find(t => t.name === name)!.handler(args, plur)
const sent = () => stub.requestLog.filter(r => r.method !== 'GET' && r.body.toLowerCase().includes('zebra'))

const TOOLS: Record<string, (item: Record<string, unknown>) => Promise<unknown>> = {
  plur_learn: item => call('plur_learn', { statement: FACT, ...item }),
  plur_learn_batch: item => call('plur_learn_batch', { engrams: [{ statement: 'An ordinary first item', scope: 'global' }, { statement: FACT, ...item }] }),
  plur_session_end: item => call('plur_session_end', { summary: 's', engram_suggestions: [{ statement: FACT, ...item }] }),
  plur_ingest: item => call('plur_ingest', { content: FACT, ...item }),
}

describe.each(Object.keys(TOOLS))('%s', name => {
  it('keeps a private team-scope save on this machine', async () => {
    await TOOLS[name]({ scope: TEAM, visibility: 'private' })
    await new Promise(r => setTimeout(r, 150))
    await plur.flushOutbox({ force: true })
    expect(sent()).toEqual([])
    expect((await plur.list()).find(e => e.statement.includes('zebra'))).toMatchObject({ visibility: 'private' })
  })
  it('stores the mark, so a later move to the team scope is refused', async () => {
    await TOOLS[name]({ scope: 'global', visibility: 'private' })
    const row = (await plur.list()).find(e => e.statement.includes('zebra'))!
    expect((await plur.rescope(row.id, TEAM)).success).toBe(false)
    expect(sent()).toEqual([])
  })
  it('control: without it the team-scope save is sent', async () => {
    await TOOLS[name]({ scope: TEAM })
    for (let i = 0; i < 100 && sent().length === 0; i++) await new Promise(r => setTimeout(r, 20))
    expect(sent().length).toBe(1)
  })
})
