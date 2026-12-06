/** plur_forget with `matching`: the first call changes nothing, the second retires what was confirmed, and no tool lifts it. */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Plur } from '@plur-ai/core'
import { getToolDefinitions } from '../src/tools.js'

describe('plur_forget by content', () => {
  const dir = mkdtempSync(join(tmpdir(), 'plur-mcp-forget-content-'))
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('lists, then forgets, then refuses the value', async () => {
    writeFileSync(join(dir, 'config.yaml'), 'embeddings:\n  enabled: false\nindex: false\n')
    const plur = new Plur({ path: dir, autoDiscover: false })
    const call = (name: string, args: Record<string, unknown>) => getToolDefinitions('full').find(t => t.name === name)!.handler(args, plur) as Promise<any>
    const a = await plur.learn('The pickup code is 4417', { scope: 'global' })
    const b = await plur.learn('The old pickup code was 44170', { scope: 'global' })
    const preview = await call('plur_forget', { matching: '4417' })
    expect(preview).toMatchObject({ dry_run: true, count: 1, matches: [{ id: a.id, match: 'exact' }] })
    expect((await plur.getById(a.id))?.status).toBe('active')
    expect(await call('plur_forget', { matching: '4417', confirm_ids: [a.id] })).toMatchObject({ success: true, forgotten: [a.id] })
    await expect(call('plur_learn', { statement: 'Pickup: code 4417', scope: 'global' })).rejects.toThrow(/plur forget --lift SUP-/)
    expect((await plur.getById(b.id))?.status).toBe('active')
    expect(getToolDefinitions('full').some(t => JSON.stringify(t.inputSchema).includes('lift'))).toBe(false)
  })
})
