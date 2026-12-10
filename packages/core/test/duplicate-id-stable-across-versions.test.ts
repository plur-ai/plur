/**
 * The id a clashing copy gets is computed on every machine that sees the clash, so two
 * machines on different PLUR versions must compute the same one. These values are what
 * 0.25.0 computes; a change here makes git sync between versions keep two copies.
 */
import { describe, expect, it } from 'vitest'
import yaml from 'js-yaml'
import { freshDuplicateId, sameEngramContent } from '../src/engram-ids.js'

const ID = 'ENG-2026-0101-001'

describe('the id of a clashing copy is the one 0.25.0 computes', () => {
  it('a plain row', () => {
    expect(freshDuplicateId(ID, { id: ID, statement: 'Deploys run on Friday', scope: 'global' }, new Set()))
      .toBe('ENG-2026-0101-001-D118f3776')
  })

  it('a row whose YAML holds an unquoted date', () => {
    const row = yaml.load(`id: ${ID}\nstatement: Deploys run on Friday\nt: 2026-01-01T00:00:00Z`)
    expect(freshDuplicateId(ID, row, new Set())).toBe('ENG-2026-0101-001-D66b20b55')
  })

  it('a row with number-like keys, in either order', () => {
    const a = { id: ID, statement: 'Deploys run on Friday', structured_data: { '9': 1, '10': 2 } }
    const b = { id: ID, statement: 'Deploys run on Friday', structured_data: { '10': 2, '9': 1 } }
    expect(freshDuplicateId(ID, a, new Set())).toBe('ENG-2026-0101-001-D8fa46d81')
    expect(freshDuplicateId(ID, b, new Set())).toBe('ENG-2026-0101-001-D8fa46d81')
    expect(sameEngramContent(a, b)).toBe(true)
  })
})
