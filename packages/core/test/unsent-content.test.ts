import { describe, expect, it } from 'vitest'
import { EngramSchema, type Engram } from '../src/schemas/engram.js'
import { unsentContent } from '../src/unsent-content.js'

const row = (extra: object): Engram => EngramSchema.parse({
  id: 'ENG-2026-12-07-001', status: 'active', type: 'behavioral', scope: 'project:a',
  statement: 'Never deploy on a Friday', ...extra,
}) as Engram

describe('what a request to a team server leaves out', () => {
  it('is nothing for labels PLUR derives, so such a memory can still be moved', () => {
    expect(unsentContent(row({
      polarity: 'dont', summary: 'No Friday deploys', tags: ['deploy'],
      entities: [{ name: 'Friday', type: 'concept' }], structured_data: { kind: 'rule' },
    }))).toEqual([])
  })

  it('is the body, the outcome and the exceptions of a memory', () => {
    expect(unsentContent(row({
      contraindications: ['a security fix'], structured_data: { body: 'Do: wait for Monday', kind: 'rule', outcome: 'success' },
    }))).toEqual(['contraindications', 'body', 'outcome'])
  })
})
