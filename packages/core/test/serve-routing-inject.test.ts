/** Both injection selections admit exactly what the serving rule allows for automatic loading, and what they admitted before they used it. */
import { describe, expect, it } from 'vitest'
import { selectAndSpread } from '../src/inject.js'
import { buildUnifiedPool } from '../src/inject-unified.js'
import { EngramSchema, type Engram } from '../src/schemas/engram.js'
import { compileServe, type ServableEngram } from '../src/serve-rule.js'
import { isExpired, isExpiredBeyondGrace, isNotYetValid } from '../src/validity.js'

const now = new Date('2026-12-06T12:00:00Z')
const nowMs = now.getTime()
const STATUS = ['active', 'retired', 'dormant', 'candidate'] as const
const COMMITMENT = [undefined, 'exploring', 'decided', 'locked', 'draft'] as const
const DATES = [
  {}, { valid_until: '2026-12-01' }, { valid_until: '2026-12-06' }, { valid_until: '2026-01-01' }, { valid_from: '2027-01-01' },
  { valid_from: '2026-01-01', valid_until: '2027-01-01' }, { valid_from: '2027-01-01', valid_until: '2026-12-01' }, { valid_until: 'whenever' },
]

/** Every combination of status, commitment and dates, with a few replacement links between rows that stay. */
function corpus(): Engram[] {
  const rows: Engram[] = []
  for (const status of STATUS) for (const commitment of COMMITMENT) for (const dates of DATES) {
    const n = String(rows.length + 1).padStart(3, '0')
    rows.push({
      ...EngramSchema.parse({
        id: `ENG-2026-01-01-${n}`, statement: `orchard note ${n}`, type: 'behavioral', scope: 'global', status, version: 2, tags: [], pinned: true,
        ...(commitment ? { commitment } : {}),
        activation: { retrieval_strength: 0.8, storage_strength: 1, frequency: 0, last_accessed: '2026-12-01' },
      }),
      temporal: { learned_at: '2026-01-01', ...dates },
    } as Engram)
  }
  const link = (from: number, to: number) => { rows[from] = { ...rows[from], relations: { broader: [], narrower: [], related: [], conflicts: [], supersedes: [], superseded_by: [rows[to].id] } } as Engram }
  link(0, 8) // replaced by a live row
  link(16, 45) // replaced by a retired row: stays
  link(5, 32) // replaced by a draft: stays
  link(21, 24); link(24, 21) // a loop replaces nothing
  return rows
}

/** The gates as both paths spelled them before. */
const before = (e: Engram, mode: 'hard' | 'soft', grace: number): boolean =>
  e.status === 'active' && e.commitment !== 'draft' && !isNotYetValid(e.temporal, nowMs)
  && !(isExpired(e.temporal, nowMs) && (mode !== 'soft' || isExpiredBeyondGrace(e.temporal, nowMs, grace)))

describe('injection admits what the serving rule allows', () => {
  for (const [mode, grace_days] of [['hard', 30], ['soft', 30], ['soft', 0], ['soft', 2], ['soft', -5]] as const) {
    it(`${mode} expiry, ${grace_days} days of grace`, () => {
      const rows = corpus()
      const byId = new Map(rows.map(e => [e.id, e]))
      const decide = compileServe({
        purpose: 'automatic', nowMs, context: { resolve: id => byId.get(id) as ServableEngram },
        options: mode === 'soft' ? { softExpiryGraceDays: grace_days } : {},
      })
      const allowed = rows.filter(e => decide(e as ServableEngram).serve).map(e => e.id)
      const replaced = [rows[0].id]
      expect(allowed).toEqual(rows.filter(e => before(e, mode, grace_days) && !replaced.includes(e.id)).map(e => e.id))

      const expiry = { mode, grace_days }
      const pool = buildUnifiedPool({ prompt: 'orchard note' }, rows, [], { expiry, now })
      expect([...pool.pins, ...pool.candidates].map(e => e.id).sort()).toEqual(allowed)

      const legacy = selectAndSpread({ prompt: 'orchard note', maxTokens: 1_000_000 }, rows, [], { expiry, now, pinned_ratio: 1 })
      expect([...legacy.directives, ...legacy.constraints, ...legacy.consider].map(e => e.id).sort()).toEqual(allowed)
    })
  }
})
