/** PRV-12 in the tools: an agent named by its session's default scope is not given another agent's memories, by search, loading or id. */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Plur } from '@plur-ai/core'
import { getToolDefinitions } from '../src/tools.js'

describe('agent isolation in the tools', () => {
  const dir = mkdtempSync(join(tmpdir(), 'plur-mcp-agents-'))
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('follows the default scope the session was started with', async () => {
    writeFileSync(join(dir, 'config.yaml'), 'embeddings:\n  enabled: false\nindex: false\n')
    const plur = new Plur({ path: dir, autoDiscover: false })
    const call = (name: string, args: Record<string, unknown>) => getToolDefinitions('full').find(t => t.name === name)!.handler(args, plur) as Promise<any>
    const alpha = await plur.learn('Deploy the billing service with the alphamarker plan', { scope: 'agent:alpha', pinned: true })
    const beta = await plur.learn('Deploy the billing service with the betamarker plan', { scope: 'agent:beta' })
    const start = await call('plur_session_start', { task: 'deploy the billing service', default_scope: 'agent:beta' })
    const session_id = start.session_id
    for (const reply of [start,
      await call('plur_recall', { query: 'deploy the billing service', session_id }),
      await call('plur_inject', { task: 'deploy the billing service', session_id }),
      await call('plur_get', { ids: [alpha.id, beta.id], session_id })]) {
      expect(JSON.stringify(reply)).toContain('betamarker')
      expect(JSON.stringify(reply)).not.toContain('alphamarker')
    }
  })
})
