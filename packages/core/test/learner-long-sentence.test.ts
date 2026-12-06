// #1619: extraction time grows with the length of a message, not with its square.
import { expect, it } from 'vitest'
import { extractLearnings } from '../src/learner.js'

const MIB = 1 << 20
const user = (content: string) => [{ role: 'user', content }]
const FIRST = 'No, use cyan for the codename, not violet.'

// Shapes that make the "X, not Y" pattern retry from every position.
it.each([
  ['one long sentence', '- '.repeat(MIB / 2)],
  ['commas without "not"', 'a, '.repeat(MIB / 3)],
  ['one long word', 'n'.repeat(MIB)],
  ['many sentences just under the length limit', `${'- '.repeat(990)}.\n`.repeat(MIB / 1982)],
])('1 MiB of %s is read in under a second', (_name, text) => {
  const started = performance.now()
  const found = extractLearnings(user(`${FIRST} ${text}`))
  expect(performance.now() - started).toBeLessThan(1000)
  expect(found.map(c => c.statement)).toEqual(['use cyan for the codename, not violet'])
}, 5_000)

it('a pasted sentence far too long to be a learning is not stored', () => {
  expect(extractLearnings(user(`always ${'word '.repeat(1000)}`))).toEqual([])
})

it('a correction is found on each line of text with bare carriage returns', () => {
  expect(extractLearnings(user('some words here\ruse pnpm, not npm')).map(c => c.statement)).toEqual(['use pnpm, not npm'])
})
