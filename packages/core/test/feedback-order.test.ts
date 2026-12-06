/**
 * How far ratings move a result (#1958), and that every ranking uses the same
 * step. The table pins places moved in a list of 40 like the one hybrid recall
 * returns, so the strength cannot change unnoticed.
 */
import { describe, expect, it } from 'vitest'
import { applyFeedbackOrder, feedbackShare } from '../src/feedback-order.js'

type Signals = { positive: number; negative: number; neutral: number; auto?: { positive: number; negative: number; neutral: number } }
const signals = (positive: number, negative: number, auto?: [number, number]): Signals => ({
  positive: positive + (auto?.[0] ?? 0), negative: negative + (auto?.[1] ?? 0), neutral: 0,
  ...(auto ? { auto: { positive: auto[0], negative: auto[1], neutral: 0 } } : {}),
})

/** Where the item at `from` (1-based) lands when only it is rated. */
function lands(from: number, fb: Signals): number {
  const list = Array.from({ length: 40 }, (_, i) => ({ id: `E${i + 1}`, feedback_signals: i + 1 === from ? fb : signals(0, 0) }))
  const scores = new Map(list.map((e, i) => [e.id, 2 / (61 + i)]))
  return applyFeedbackOrder(list, e => e, scores).findIndex(e => e.id === `E${from}`) + 1
}

describe('places a rating moves a result in a list of 40', () => {
  it.each([
    // rating, from, to
    ['+1', signals(1, 0), 10, 9],
    ['+2', signals(2, 0), 10, 8],
    ['+6 (the most)', signals(6, 0), 20, 10],
    ['+6, from the end', signals(6, 0), 40, 24],
    ['one automatic helpful', signals(0, 0, [1, 0]), 10, 10],
    ['-1', signals(0, 1), 1, 3],
    ['-2', signals(0, 2), 1, 6],
    ['-5 (the most)', signals(0, 5), 1, 15],
    ['one automatic unhelpful', signals(0, 0, [0, 1]), 1, 2],
  ] as const)('%s', (_label, fb, from, to) => {
    expect(lands(from, fb)).toBe(to)
  })

  it('the weakest match never passes the strongest, whatever the ratings', () => {
    const list = [{ id: 'strong', feedback_signals: signals(0, 99) }, { id: 'middle', feedback_signals: signals(0, 0) }, { id: 'weak', feedback_signals: signals(99, 0) }]
    const order = applyFeedbackOrder(list, e => e, new Map([['strong', 10], ['middle', 5], ['weak', 1]])).map(e => e.id)
    expect(order.indexOf('strong')).toBeLessThan(order.indexOf('weak'))
  })
})

it('an automatic rating weighs half of one someone gave, and no rating changes no order', () => {
  expect(feedbackShare({ feedback_signals: signals(0, 0, [1, 0]) })).toBeCloseTo(0.025)
  expect(feedbackShare({ feedback_signals: signals(1, 0) })).toBeCloseTo(0.05)
  expect(feedbackShare({ feedback_signals: signals(1, 0, [0, 1]) })).toBeGreaterThan(0)
  const list = [{ id: 'a', feedback_signals: signals(0, 0) }, { id: 'b', feedback_signals: signals(1, 1) }]
  expect(applyFeedbackOrder(list, e => e)).toBe(list)
})
