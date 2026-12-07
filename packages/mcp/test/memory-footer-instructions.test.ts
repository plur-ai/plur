import { describe, it, expect } from 'vitest'
import { INSTRUCTIONS } from '../src/server.js'

/**
 * The MCP server instructions carry the memory-footer rule: end every reply with one line naming
 * the engrams recalled, used and written that turn.
 */

const MEMORY_FOOTER_RULE =
  'End every reply with one short line: ' +
  '`Memory — recalled N · used: ENG-…, ENG-… · written: ENG-…` ' +
  '(recalled as a count; used and written as ids only, no statements), or `Memory — none`. ' +
  'Only count/list ids you actually saw this turn; never invent an id. ' +
  'Give details only if the user asks.'


describe('server INSTRUCTIONS — memory footer rule', () => {
  it('carries the rule verbatim', () => {
    expect(INSTRUCTIONS).toContain(MEMORY_FOOTER_RULE)
    expect(INSTRUCTIONS).not.toContain('Recalled = ids returned to you this turn')
  })

  it('places the rule inside the first 2048 characters', () => {
    // Claude Code truncates MCP server instructions at 2048 characters (seen
    // in a live session: the tail arrives as "… [truncated]"). A rule past
    // that point is never read by the agent it is written for.
    const start = INSTRUCTIONS.indexOf(MEMORY_FOOTER_RULE)
    expect(start).toBeGreaterThanOrEqual(0)
    expect(start + MEMORY_FOOTER_RULE.length).toBeLessThanOrEqual(2048)
  })
})
