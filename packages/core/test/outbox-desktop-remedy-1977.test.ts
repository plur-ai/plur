/**
 * #1977: a Claude Desktop user has the extension's settings and a restart, not
 * a terminal. Queued writes that need action are worded for that place when
 * the host is `claude-desktop`; the terminal wording is unchanged otherwise.
 */
import { describe, it, expect } from 'vitest'
import { classifyOutboxFailure, describeOutboxForSession, summarizeOutbox } from '../src/outbox-health.js'

const SCOPE = 'group:example/eng'
const CLI = /`|plur outbox --flush|plur login|plur-enterprise|config\.yaml|plur rescope|plur stores/

describe('queued-write next steps in Claude Desktop (#1977)', () => {
  const cases: Array<[string, Parameters<typeof classifyOutboxFailure>[0], RegExp]> = [
    ['key rejected (401)', { last_status: 401, scope: SCOPE }, /working key in the PLUR extension's settings.*restart Claude Desktop/],
    ['writes refused (403)', { last_status: 403, scope: SCOPE }, new RegExp(`admin for write access to ${SCOPE}.*restart Claude Desktop`)],
    ['scope unknown (404)', { last_status: 404, scope: SCOPE }, /server address in the PLUR extension's settings.*restart Claude Desktop/],
    ['no writable store', { has_store: false, scope: SCOPE }, /server address in the PLUR extension's settings/],
    ['invalid engram (422)', { last_status: 422, scope: SCOPE }, /plur_outbox tool.*plur_forget/],
  ]
  for (const [name, input, want] of cases) {
    it(`${name}: a Desktop step, no terminal command`, () => {
      const v = classifyOutboxFailure({ ...input, host: 'claude-desktop' })
      expect(v.state).toBe('needs_action')
      expect(v.next_step).toMatch(want)
      expect(v.next_step).not.toMatch(CLI)
    })
    it(`${name}: the terminal wording is unchanged without the host`, () => {
      expect(classifyOutboxFailure(input)).toEqual(classifyOutboxFailure({ ...input, host: 'terminal' }))
      expect(classifyOutboxFailure(input).next_step).toMatch(/`/)
    })
  }

  it('a write only waiting to be retried is the same in both places', () => {
    expect(classifyOutboxFailure({ last_status: 503, scope: SCOPE, host: 'claude-desktop' })).toEqual(classifyOutboxFailure({ last_status: 503, scope: SCOPE }))
  })

  it('the session-start outbox lines name the plur_outbox tool, not the terminal command', () => {
    const summary = summarizeOutbox([{ id: 'ENG-1', scope: SCOPE, state: 'needs_action', reason: 'the store rejected the credentials (401)', next_step: classifyOutboxFailure({ last_status: 401, scope: SCOPE, host: 'claude-desktop' }).next_step } as never])
    const lines = describeOutboxForSession(summary, { retryHint: 'the next session start', host: 'claude-desktop' }).join('\n')
    expect(lines).toMatch(/plur_outbox tool lists them/)
    expect(lines).not.toMatch(CLI)
  })
})
