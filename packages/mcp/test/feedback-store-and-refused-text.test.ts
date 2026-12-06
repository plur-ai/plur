// plur_feedback and plur_forget by store, and replies that do not repeat a refused save.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Plur } from '@plur-ai/core'
import { getToolDefinitions } from '../src/tools.js'

let dir: string, plur: Plur
const call = async (name: string, args: Record<string, unknown>): Promise<any> => getToolDefinitions('full').find(t => t.name === name)!.handler(args, plur)
const KEY = 'AKIA' + 'IOSFODNN7' + 'ABCDEFG'
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'plur-mcp-store-'))
  writeFileSync(join(dir, 'config.yaml'), 'index: false\nembeddings:\n  enabled: false\n')
  plur = new Plur({ path: dir, autoDiscover: false })
})
afterEach(() => { plur.close(); rmSync(dir, { recursive: true, force: true }) })

it('session end and a batch name a refused save by position, not by its text', async () => {
  const end = await call('plur_session_end', { summary: 'done', engram_suggestions: ['Deploys run on Friday', `The key is ${KEY}`] })
  expect(end.engrams_failed).toMatchObject([{ index: 1, error: expect.stringMatching(/Secret detected/) }])
  expect(JSON.stringify(end)).not.toContain(KEY)
  const batch = await call('plur_learn_batch', { engrams: [{ statement: `The key is ${KEY}` }, { statement: 'Backups run nightly', rationale: `uses ${KEY}` }, { statement: 'Logs rotate weekly' }] })
  expect(batch.failures.map((f: any) => f.index)).toEqual([0, 1])
  expect(JSON.stringify(batch)).not.toContain(KEY)
})

it.each(['store', 'scope'])('a batch rating uses the top-level %s for signals without their own', async key => {
  const seen = vi.spyOn(plur, 'feedback').mockResolvedValue({ warnings: [] })
  await call('plur_feedback', { [key]: 'primary', signals: [{ id: 'ENG-1', signal: 'positive' }, { id: 'ENG-2', signal: 'negative', store: 'group:x' }, { id: 'ENG-3', signal: 'neutral', scope: 'group:y' }] })
  expect(seen.mock.calls.map(c => (c[2] as any).store)).toEqual(['primary', 'group:x', 'group:y'])
})

it('rating and forgetting take a store', async () => {
  const { id } = await plur.learn('Deploys run on Friday', { scope: 'global' })
  expect(await call('plur_feedback', { id, signal: 'positive', store: 'primary' })).toMatchObject({ success: true })
  await expect(call('plur_forget', { id, store: 'primary', scope: 'group:x' })).rejects.toThrow(/store and scope/)
  expect(await call('plur_forget', { id, store: 'primary' })).toMatchObject({ success: true })
})

it.each(['', '  '])('a blank scope %j is refused, not saved', async scope => {
  await expect(call('plur_learn', { statement: 'Blank scope one', scope })).rejects.toThrow(/scope must be a non-empty string/)
  const batch = await call('plur_learn_batch', { engrams: [{ statement: 'Blank scope two', scope }, { statement: 'Logs rotate weekly', scope: 'global' }] })
  expect(batch.failures).toMatchObject([{ index: 0, error: expect.stringMatching(/scope must be a non-empty string/) }])
  expect((await plur.list()).map(e => e.statement)).toEqual(['Logs rotate weekly'])
})
