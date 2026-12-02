/**
 * Overlapping tools must be told apart by their first sentence (#1894).
 *
 * Several tools read alike: status / doctor / receipt all report on the store,
 * tensions / tensions_purge / forget can all remove or retire something, and
 * similarity_search / recall both search. An agent picks a tool from the
 * description, usually from its opening words, so each one's FIRST sentence
 * says what it is for and names the neighbours it is not.
 *
 * (plur_inject / plur_inject_hybrid are handled separately, under #1913.)
 */
import { describe, it, expect } from 'vitest'
import { getToolDefinitions } from '../src/tools.js'

const NEIGHBOURS: Record<string, string[]> = {
  plur_status: ['plur_doctor', 'plur_receipt'],
  plur_doctor: ['plur_status', 'plur_receipt'],
  plur_receipt: ['plur_status', 'plur_doctor'],
  plur_tensions: ['plur_forget', 'plur_tensions_purge'],
  plur_tensions_purge: ['plur_forget', 'plur_tensions'],
  plur_forget: ['plur_tensions', 'plur_tensions_purge'],
  plur_similarity_search: ['plur_recall'],
  plur_recall: ['plur_similarity_search'],
}

/** Text up to the first sentence end (". " or end of string). */
function firstSentence(description: string): string {
  const i = description.indexOf('. ')
  return i === -1 ? description : description.slice(0, i + 1)
}

describe('overlapping tools have distinguishing first sentences (#1894)', () => {
  const all = new Map(getToolDefinitions('full').map(t => [t.name, t] as const))

  for (const [name, neighbours] of Object.entries(NEIGHBOURS)) {
    it(`${name} says when to use it and names ${neighbours.join(', ')}`, () => {
      const t = all.get(name)
      expect(t, `${name} is not registered`).toBeDefined()
      const first = firstSentence(t!.description)
      expect(first, `${name}: first sentence should start with "Use this"`).toMatch(/^Use this\b/)
      for (const n of neighbours) {
        // Word-bounded: plur_tensions must not be satisfied by plur_tensions_purge.
        expect(first, `${name}: first sentence should name ${n}`).toMatch(new RegExp(`\\b${n}\\b(?!_)`))
      }
    })
  }

  it('the first sentences are all different', () => {
    const firsts = Object.keys(NEIGHBOURS).map(n => firstSentence(all.get(n)!.description))
    expect(new Set(firsts).size).toBe(firsts.length)
  })
})
