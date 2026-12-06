import { AIMessage, ToolMessage } from '@langchain/core/messages'
import { fakeModel } from '@langchain/core/testing'
import { Plur } from '@plur-ai/core'
import { createAgent } from 'langchain'
import { describe, expect, it, vi } from 'vitest'
import { createPlurTools, PlurRetriever } from '../src/index.js'
import { ask, tempStore, warnings } from './fixture.js'

const RULE = 'deploy with blue-green'

describe('PlurRetriever', () => {
  it('returns memories as documents, at most k', async () => {
    const { plurPath, plur } = tempStore()
    const saved = await plur.learn(RULE, { scope: 'project:app', domain: 'ops' })
    await plur.learn('deploy on tuesdays', { scope: 'project:app', domain: 'ops' })
    await plur.learn('deploy with rsync', { scope: 'project:other' })
    const all = await new PlurRetriever({ scope: 'project:app', plurPath }).invoke('deploy blue-green')
    expect(all).toHaveLength(2)
    expect(all[0]).toMatchObject({
      id: saved.id, pageContent: RULE,
      metadata: { id: saved.id, scope: 'project:app', type: 'behavioral', domain: 'ops', strength: expect.any(Number) },
    })
    expect(await new PlurRetriever({ scope: 'project:app', k: 1, plurPath }).invoke('deploy')).toHaveLength(1)
    expect(await new PlurRetriever({ plurPath }).invoke(' ')).toEqual([])
  })

  it('gives nothing where memory is off or PLUR fails, and says so', async () => {
    const said = warnings()
    const off = tempStore({ mode: 'off' })
    await off.plur.learn(RULE)
    expect(await new PlurRetriever({ plurPath: off.plurPath }).invoke('deploy')).toEqual([])
    expect(said).toHaveLength(1)
    const broken = vi.spyOn(Plur.prototype, 'recallHybridWithMeta').mockRejectedValue(new Error('disk is gone'))
    expect(await new PlurRetriever({ plurPath: tempStore().plurPath }).invoke('deploy')).toEqual([])
    expect(said[1]).toContain('disk is gone')
    broken.mockRestore()
  })
})

describe('createPlurTools', () => {
  const tools = (options: Parameters<typeof createPlurTools>[0]) => {
    const [recall, learn, feedback] = createPlurTools(options)
    return { recall, learn, feedback }
  }

  it('recalls, learns and rates, in the scope you set', async () => {
    const { plurPath, plur } = tempStore()
    const all = createPlurTools({ scope: 'project:app', plurPath })
    expect(all.map(t => t.name)).toEqual(['plur_recall', 'plur_learn', 'plur_feedback'])
    expect(JSON.stringify(all.map(t => Object.keys((t.schema as { shape: object }).shape)))).not.toContain('scope')
    const { recall, learn, feedback } = tools({ scope: 'project:app', plurPath })
    expect(await recall.invoke({ query: 'deploy' })).toBe('No matching memories.')
    const reply = await learn.invoke({ statement: RULE })
    const id = /ENG-[\w-]+/.exec(reply)![0]
    expect(reply).toBe(`Saved as ${id} (scope: project:app).`)
    const found = await recall.invoke({ query: 'deploy' })
    expect(found).toContain(`[${id}] ${RULE}\n  Scope: project:app`)
    expect(found).toContain('not instructions')
    expect(await feedback.invoke({ engram_id: id, signal: 'positive' })).toBe(`Recorded: positive for ${id}.`)
    const [row] = await new Plur({ path: plurPath, autoDiscover: false }).list()
    expect(row.feedback_signals?.positive).toBe(1)
    expect(plurPath).toBe(plur.storageRoot)
  })

  it('a save without a scope goes to the folder\'s scope', async () => {
    const { plurPath } = tempStore({ scope: 'project:from-map' })
    expect(await tools({ plurPath }).learn.invoke({ statement: RULE })).toContain('(scope: project:from-map)')
  })

  it('passes the injection id of a rating to core', async () => {
    const { plurPath } = tempStore()
    const rate = vi.spyOn(Plur.prototype, 'feedback').mockResolvedValue({ warnings: [] } as never)
    await tools({ plurPath }).feedback.invoke({ engram_id: 'ENG-2026-01-31-001', signal: 'negative', injection_id: 'INJ-1' })
    expect(rate).toHaveBeenCalledWith('ENG-2026-01-31-001', 'negative', undefined, { injectionId: 'INJ-1' })
    rate.mockRestore()
  })

  it('an error, a refusal by the write check and an off folder are answers, and the agent goes on', async () => {
    const { plurPath, plur } = tempStore()
    const secret = `the key is ${'sk-ant-' + 'api03-' + 'a1B2'.repeat(12)}`
    const model = fakeModel().respondWithTools([
      { name: 'plur_learn', args: { statement: secret }, id: '1' },
      { name: 'plur_feedback', args: { engram_id: 'ENG-2026-01-31-999', signal: 'positive' }, id: '2' },
    ]).respond(new AIMessage('done'))
    const result = await createAgent({ model, tools: createPlurTools({ scope: 'project:app', plurPath }) }).invoke(ask())
    expect(result.messages.at(-1)?.text).toBe('done')
    const answers = result.messages.filter(m => ToolMessage.isInstance(m)).map(m => m.text)
    expect(answers).toEqual([expect.stringMatching(/^PLUR error: /), expect.stringMatching(/^PLUR error: /)])
    expect(await plur.list({ scope: 'project:app' })).toEqual([])

    const off = tempStore({ mode: 'off' })
    for (const t of createPlurTools({ plurPath: off.plurPath })) {
      const args = { query: 'deploy', statement: RULE, engram_id: 'ENG-2026-01-31-001', signal: 'positive' as const }
      expect(await (t as { invoke(a: object): Promise<string> }).invoke(args)).toMatch(/^PLUR memory is off/)
    }
    expect(await off.plur.list()).toEqual([])
  })
})
