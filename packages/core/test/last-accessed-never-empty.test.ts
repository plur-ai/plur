/** `activation.last_accessed` is a date on every read and after any rating (#1928). */
import { describe, expect, it } from 'vitest'
import { applyFeedbackSignal } from '../src/feedback.js'
import { normalizeEngramInput } from '../src/normalize-engram.js'

const read = (raw: object) => (normalizeEngramInput({ activation: { retrieval_strength: 0.7, last_accessed: '' }, ...raw }) as any).activation
describe('last_accessed is never empty', () => {
  it('an empty or unreadable one reads as the day the memory was made', () => {
    expect(read({ id: 'ENG-1', created_at: '2026-03-04T10:00:00Z' })).toEqual({ retrieval_strength: 0.7, last_accessed: '2026-03-04' })
    expect(read({ id: 'ENG-1', temporal: { learned_at: '2026-03-05' } }).last_accessed).toBe('2026-03-05')
    expect(read({ id: 'ENG-2026-0306-001' }).last_accessed).toBe('2026-03-06')
    expect(read({ id: 'ENG-GPLTEST-2026-03-07-001', activation: { last_accessed: 'never' } }).last_accessed).toBe('2026-03-07')
    expect(read({ id: 'x' }).last_accessed).toBe('1970-01-01')
  })
  it('a date is left as it is, and so is a record without one to repair', () => {
    for (const raw of [{ id: 'x', activation: { last_accessed: '2026-01-02' } }, { id: 'x' }]) expect(normalizeEngramInput(raw)).toBe(raw)
  })
  it('a memory with only neutral ratings has one, and neutral is not a use', () => {
    const e = { id: 'x', created_at: '2026-03-04', activation: { last_accessed: '', retrieval_strength: 0.7 }, feedback_signals: { positive: 0, negative: 0, neutral: 0 } } as any
    applyFeedbackSignal(e, 'neutral', '2026-12-06')
    expect(e.activation.last_accessed).toBe('2026-03-04')
  })
})
