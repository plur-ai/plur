/**
 * `getToolDefinitions()` is public (`@plur-ai/mcp/tools`, `@plur-ai/plur/tools`). A program that
 * takes the definitions to re-expose a reworded or filtered subset edits what it was handed, and
 * that edit has to stay its own: the next caller, and a PLUR server in the same process, get the
 * definitions as PLUR wrote them.
 */
import { describe, expect, it } from 'vitest'
import { getToolDefinitions } from '../src/tools.js'

const PROFILES = ['lean', 'full'] as const

describe('getToolDefinitions hands each caller its own copy', () => {
  for (const profile of PROFILES) {
    it(`${profile}: a caller that changes a description or a schema changes nothing for the next caller`, () => {
      const mine = getToolDefinitions(profile).find(t => t.name === 'plur_learn')!
      const description = mine.description
      mine.description = 'changed by a caller'
      ;(mine.inputSchema.properties as Record<string, unknown>).added_by_a_caller = { type: 'string' }
      for (const next of PROFILES.map(p => getToolDefinitions(p).find(t => t.name === 'plur_learn')!)) {
        expect(next.description).toBe(description)
        expect(next.inputSchema.properties).not.toHaveProperty('added_by_a_caller')
      }
    })
  }

  it('the plur_admin tool of the lean profile is a copy too', () => {
    const admin = getToolDefinitions('lean').find(t => t.name === 'plur_admin')!
    const description = admin.description
    admin.description = 'changed by a caller'
    expect(getToolDefinitions('lean').find(t => t.name === 'plur_admin')!.description).toBe(description)
  })

  it('a copy still runs the tool: the handler is the one PLUR registered', () => {
    const [a, b] = [getToolDefinitions('full'), getToolDefinitions('full')]
    expect(a.map(t => t.name)).toEqual(b.map(t => t.name))
    expect(a.every((t, i) => t.handler === b[i].handler)).toBe(true)
  })
})
