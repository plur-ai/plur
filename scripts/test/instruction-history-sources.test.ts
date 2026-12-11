/**
 * `scripts/extract-plur-section-history.mjs` regenerates the list of instruction texts PLUR has
 * shipped. It reads a fixed list of files. When a text moves to another file and the list is not
 * updated, the generator exits 0 and writes nothing, and the guard tests for the shipped texts go
 * red with no way to turn them green. This pins the list to the files that define the texts today.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const root = join(__dirname, '..', '..')
const script = readFileSync(join(root, 'scripts', 'extract-plur-section-history.mjs'), 'utf8')
/** The files the generator reads, with the constants it takes from each. */
const sources = [...script.matchAll(/\{ path: '([^']+)', consts: \{([^}]*)\} \}/g)]
  .map(m => ({ path: m[1], consts: [...m[2].matchAll(/(\w+):/g)].map(c => c[1]) }))

const DEFINED_TODAY = [
  ['packages/cli/src/commands/init/templates.ts', ['CLAUDE_MD_SECTION', 'AGENTS_MD_SECTION', 'CURSOR_RULE_CONTENT']],
  ['packages/claw/src/system-prompt.ts', ['PLUR_SYSTEM_SECTION']],
] as const

describe('the generator of the shipped instruction texts reads the files that define them', () => {
  it('finds the list of files in the script', () => {
    expect(sources.length).toBeGreaterThanOrEqual(DEFINED_TODAY.length)
  })

  for (const [file, names] of DEFINED_TODAY) {
    it(`${file} defines ${names.join(', ')} and is in the generator's list with them`, () => {
      const text = readFileSync(join(root, file), 'utf8')
      for (const name of names) expect(text, `${name} is not defined in ${file} any more: update this test and the script`).toMatch(new RegExp(`^export const ${name} = `, 'm'))
      expect(sources.find(s => s.path === file)?.consts ?? []).toEqual(expect.arrayContaining([...names]))
    })
  }
})
