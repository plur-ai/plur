/** plur_learn with `readers`: the tools give the memory only to whom the server runs for, whatever the arguments say. */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Plur } from '@plur-ai/core'
import { getToolDefinitions } from '../src/tools.js'

describe('readers in the tools', () => {
  const dir = mkdtempSync(join(tmpdir(), 'plur-mcp-readers-'))
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('follows the identity of the server, not an argument', async () => {
    writeFileSync(join(dir, 'config.yaml'), 'embeddings:\n  enabled: false\nindex: false\n')
    const as = (principal: string) => new Plur({ path: dir, autoDiscover: false, requester: { principal } })
    const call = (plur: Plur, name: string, args: Record<string, unknown>) => getToolDefinitions('full').find(t => t.name === name)!.handler(args, plur) as Promise<any>
    const ana = as('ana'), bob = as('bob'), cleo = as('cleo')
    const { id } = await call(ana, 'plur_learn', { statement: 'The party is a surprise for Cleo', scope: 'global', readers: 'bob', attribution: { asserted_by: 'ana' } })
    for (const [name, args] of [['plur_recall', { query: 'party surprise' }], ['plur_inject', { task: 'party surprise' }], ['plur_get', { ids: [id] }]] as const) {
      expect(JSON.stringify(await call(bob, name, args)), name).toContain('is a surprise')
      expect(JSON.stringify(await call(cleo, name, { ...args, requester: { principal: 'ana' } })), name).not.toContain('is a surprise')
    }
    expect((await call(bob, 'plur_recall', { query: 'party surprise' })).results[0].statement).toContain('[only for ana, bob]')
    expect(JSON.stringify(await call(cleo, 'plur_forget', { matching: 'surprise for Cleo' }))).not.toContain('party')
  })
})
