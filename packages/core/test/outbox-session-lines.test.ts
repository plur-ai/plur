/**
 * #1969: session start names, once per reason, the step that resolves writes
 * that will never deliver, in the wording `plur doctor` uses. Writes that are
 * only waiting for an unreachable server keep the "retried" wording.
 */
import { describe, it, expect } from 'vitest'
import { classifyOutboxFailure, describeOutboxForSession, groupNeedsActionByReason, nextStepProse, summarizeOutbox } from '../src/index.js'

function entry(id: string, scope: string, hasStore: boolean, last_error = 'fetch failed') {
  const v = classifyOutboxFailure({ has_store: hasStore, scope, last_error })
  return { id, target_scope: scope, state: v.state, reason: v.reason, next_step: v.next_step }
}

describe('describeOutboxForSession (#1969)', () => {
  it('writes for scopes with no writable store: will not deliver, one step per reason, nothing per write', () => {
    const entries = [
      ...Array.from({ length: 40 }, (_, i) => entry(`ENG-a-${i}`, 'group:example/a', false)),
      ...Array.from({ length: 3 }, (_, i) => entry(`ENG-b-${i}`, 'group:example/b', false)),
    ]
    const lines = describeOutboxForSession(summarizeOutbox(entries), { retryHint: 'the next session start or plur_sync' })
    const text = lines.join('\n')
    expect(text).toMatch(/will not deliver/i)
    expect(text).not.toMatch(/retried/i)
    // The resolving step, said once: register a store, or move the writes.
    expect(text.match(/register a writable store/g)).toHaveLength(1)
    expect(text.match(/move the writes to another scope/g)).toHaveLength(1)
    // Short: a header and one line for the one reason, whatever the count.
    expect(lines).toHaveLength(2)
    // No write is named.
    expect(text).not.toMatch(/ENG-/)
    // The scopes and the total are there.
    expect(text).toContain('group:example/a')
    expect(text).toContain('group:example/b')
    expect(text).toContain('43')
  })

  it('writes queued only because the server was unreachable keep the retry wording', () => {
    const entries = [entry('ENG-1', 'group:example/a', true), entry('ENG-2', 'group:example/a', true)]
    const lines = describeOutboxForSession(summarizeOutbox(entries), { retryHint: 'the next session start or plur_sync' })
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(/2 queued team write\(s\).*retried on the next session start or plur_sync/)
    expect(lines.join('\n')).not.toMatch(/will not deliver/i)
  })

  it('a mix reports each kind once, and the retry line counts only retryable writes', () => {
    const entries = [entry('ENG-1', 'group:example/a', true), entry('ENG-2', 'group:example/b', false), entry('ENG-3', 'group:example/b', false)]
    const lines = describeOutboxForSession(summarizeOutbox(entries), { retryHint: 'the next session start' })
    expect(lines.filter(l => /^- Will not deliver/.test(l))).toHaveLength(1)
    expect(lines.find(l => /retried/.test(l))).toMatch(/^1 queued team write/)
  })

  it('an empty outbox says nothing', () => {
    expect(describeOutboxForSession(summarizeOutbox([]), { retryHint: 'x' })).toEqual([])
  })

  it('groups across scopes by the reason with the scope taken out, as doctor does', () => {
    const s = summarizeOutbox([entry('1', 'group:x/a', false), entry('2', 'group:x/b', false)])
    const groups = groupNeedsActionByReason(s.scopes)
    expect(groups).toHaveLength(1)
    expect(groups[0].reason).toBe('no writable store is registered')
    expect(groups[0].rows.map(r => r.scope).sort()).toEqual(['group:x/a', 'group:x/b'])
    expect(nextStepProse(groups[0].next)).toBe('register a writable store in config.yaml, then flush the outbox; or move the writes to another scope')
  })

  it('names the single scope instead of <scope> when a group holds one scope (#1984)', () => {
    const v = classifyOutboxFailure({ has_store: true, scope: 'group:acme/eng', last_status: 403 })
    const s = summarizeOutbox([{ id: '1', target_scope: 'group:acme/eng', state: v.state, reason: v.reason, next_step: v.next_step }])
    const groups = groupNeedsActionByReason(s.scopes)
    expect(groups).toHaveLength(1)
    expect(groups[0].next).toContain('group:acme/eng')
    expect(groups[0].next).not.toContain('<scope>')
  })
})
