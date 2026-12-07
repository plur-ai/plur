// LRN-10: Saving a statement longer than 4,096 bytes is refused, by every way
// of saving including batch import (the one exception to LRN-5), with an error
// that says to put the detail in the rationale or source; a memory over that
// size already in my store still loads and is found by keyword search.
//
// The numbers are literals from the promise. The cap is in UTF-8 BYTES, not
// characters:
//   exactly 4,096 bytes                              accepted
//   4,097 bytes                                      refused
//   2,000 three-byte characters = 6,000 bytes        refused, although it is
//                                                    under 4,096 characters
//
// "Every way of saving" is the list in helpers/every-way-of-saving.ts (the
// engine, the MCP tools, the CLI; batch import is learnBatch / plur_learn_batch).
// For each way, in one fresh store:
//   1. the 4,096-byte statement is saved (read back whole by a fresh engine) —
//      this is also the precondition for 2 and 3: the way does save;
//   2. the 4,097-byte statement: the caller is told it was refused, no memory
//      holds it, and what the caller is shown names the rationale or the source;
//   3. the same for the 6,000-byte statement of 2,000 characters.
//
// The second half of the promise is its own test: a store file written by
// hand with a 10,000-byte statement opens, lists that memory whole, and
// keyword search finds it.
import { afterEach, describe, expect, it } from 'vitest'
import { openSaveBench, savedStatements, SAVE_WAYS, way, type SaveBench } from '../helpers/every-way-of-saving.js'
import { rawStore, storedMemory } from '../helpers/corrections-inject-feedback-util.js'
import type { TempStore } from '../helpers/store.js'

const CAP_BYTES = 4096
const bytes = (s: string) => Buffer.byteLength(s, 'utf8')

/** Plain words padded to exactly `n` bytes; `marker` makes it findable. No word here triggers an ingest pattern twice. */
function sized(n: number, marker: string): string {
  const head = `${marker} runbook detail`
  const filler = ' lorem ipsum dolor sit amet'
  let s = head
  while (bytes(s) + bytes(filler) <= n) s += filler
  return s + 'x'.repeat(n - bytes(s))
}

const AT_CAP = sized(4096, 'atcapmarker')
const ONE_OVER = sized(4097, 'oneovermarker')
/** 2,000 characters of three bytes each. */
const MULTIBYTE = '語'.repeat(2000)
const ALREADY_STORED = sized(10000, 'heronmarker')

describe('LRN-10 a statement over 4,096 bytes is refused by every way of saving; one already stored still loads and is found', () => {
  let bench: SaveBench | undefined
  let raw: TempStore | undefined
  afterEach(async () => { await bench?.close(); bench = undefined; raw?.cleanup(); raw = undefined })

  it('precondition: the test statements have the sizes the promise names', () => {
    expect(bytes(AT_CAP)).toBe(4096)
    expect(bytes(ONE_OVER)).toBe(4097)
    expect([...MULTIBYTE].length).toBe(2000)
    expect(bytes(MULTIBYTE)).toBe(6000)
    expect([...MULTIBYTE].length, 'the multi-byte statement must be UNDER 4,096 characters, so only a byte count refuses it').toBeLessThan(CAP_BYTES)
    expect(bytes(ALREADY_STORED)).toBe(10000)
  })

  for (const name of SAVE_WAYS) {
    it(`${name}: 4,096 bytes is saved; 4,097 bytes and 2,000 three-byte characters are refused with an error naming the rationale or source`, async () => {
      bench = await openSaveBench()
      const w = way(bench, name)

      const atCap = await w.save(AT_CAP)
      expect((await savedStatements(bench.store)).includes(AT_CAP),
        `${name}: a statement of exactly 4,096 bytes should be saved whole, but no memory holds it. The save said: ${atCap.said.slice(0, 400)}`)
        .toBe(true)

      for (const over of [
        { what: 'a statement of 4,097 bytes', text: ONE_OVER },
        { what: 'a statement of 2,000 three-byte characters (6,000 bytes, under 4,096 characters)', text: MULTIBYTE },
      ]) {
        const answer = await w.save(over.text)
        const stored = (await savedStatements(bench.store)).some(s => s.includes(over.text))
        expect(stored,
          `${name} was given ${over.what}. Expected the save to be refused (the limit is 4,096 bytes); it was saved. ` +
          `Nothing refuses a long statement today. The save said: ${answer.said.slice(0, 200)}`)
          .toBe(false)
        expect(answer.refused,
          `${name} did not store ${over.what}, but the caller was not told it was refused. The save said: ${answer.said.slice(0, 400)}`)
          .toBe(true)
        expect(/\brationale\b|\bsource\b/i.test(answer.said),
          `${name} refused ${over.what}, but the error does not say to put the detail in the rationale or source. It said: ${answer.said.slice(0, 400)}`)
          .toBe(true)
      }
    })
  }

  it('a memory of 10,000 bytes already in the store still loads whole and is found by keyword search', async () => {
    raw = await rawStore([
      storedMemory('ENG-2025-01-01-001', ALREADY_STORED, { strength: 0.7, lastUsedDaysAgo: 1 }),
      storedMemory('ENG-2025-01-01-002', 'Lunch orders go in the shared kitchen sheet', { strength: 0.7, lastUsedDaysAgo: 1 }),
    ])
    const listed = await raw.plur.list()
    expect(listed.map(e => e.id).sort(),
      `expected the store to open with both memories, the 10,000-byte one included; it listed ${JSON.stringify(listed.map(e => e.id))}`)
      .toEqual(['ENG-2025-01-01-001', 'ENG-2025-01-01-002'])
    const big = await raw.plur.getById('ENG-2025-01-01-001')
    expect(big ? bytes(big.statement) : 0,
      'expected the 10,000-byte memory to load whole (all 10,000 bytes of its statement)').toBe(10000)

    const found = (await raw.plur.recall('heronmarker runbook', { limit: 5 })).map(e => e.id)
    expect(found, `expected keyword search for a word of the 10,000-byte memory to find it; it returned ${JSON.stringify(found)}`)
      .toContain('ENG-2025-01-01-001')
    expect(found, 'precondition: the search matched on the word, not by returning every memory').not.toContain('ENG-2025-01-01-002')
  })
})
