/**
 * Formal-verification run (ScopeInject cluster, candidate 1): every engram
 * `selectAndSpread` delivers must be VISIBLE under the inject's scope filter.
 *
 * `scoreEngram` returns 0 both for "excluded by scope" and for "no keyword
 * hits", and three later paths revived a 0: the pinned exemption, the
 * semantic-only embedding boost, and spreading activation (which looked a
 * target up in a map that held every active engram regardless of scope).
 * Model: spec/formal/PlurSpec/ScopeInject.lean (`selected_visible`).
 */
import { describe, it, expect } from 'vitest'
import { selectAndSpread } from '../src/inject.js'
import { EngramSchema } from '../src/schemas/engram.js'

// A fixed `last_accessed`, the day before the fixed instant every selection
// below is evaluated at (`AT`), so the scores do not move as real time passes.
const today = '2026-09-20'

const mk = (id: string, scope: string, statement: string, extra: Record<string, unknown> = {}) => ({
  ...EngramSchema.parse({
    id, statement, type: 'behavioral', scope, status: 'active', version: 2, tags: [],
    activation: { retrieval_strength: 0.9, storage_strength: 1, frequency: 0, last_accessed: today },
  }),
  ...extra,
})
const ids = (r: ReturnType<typeof selectAndSpread>) =>
  [...r.directives, ...r.constraints, ...r.consider].map(e => e.id)

const visible = mk('ENG-2026-0920-001', 'project:a', 'use the deploy script for releases')

describe('inject visibility — no path revives a scope-excluded engram', () => {
  // Scores decay with the age of `last_accessed`, so the fixtures' fixed
  // 2026-09-20 date made the good case depend on the wall clock: by mid-October
  // the source engram's decayed score put the spread to its association below
  // the spread floor and the test failed on unchanged code. Every selection
  // here is evaluated at a fixed instant (`now`); decay is not under test.
  const AT = { now: new Date('2026-09-21T12:00:00Z') }

  it('a pinned engram in an ungranted shared scope is not injected under project scope', () => {
    const pin = mk('ENG-2026-0920-002', 'group:acme/other', 'secret team rule about payroll', { pinned: true })
    const r = selectAndSpread({ prompt: 'how to deploy releases', scope: 'project:a' }, [visible, pin], [], AT)
    expect(ids(r)).toContain(visible.id)
    expect(ids(r)).not.toContain(pin.id)
  })

  it('INJECT_GLOBAL_IS_TARGETED holds for pinned engrams too', () => {
    const pinU = mk('ENG-2026-0920-003', 'user:x', 'personal pinned rule', { pinned: true })
    const g = mk('ENG-2026-0920-004', 'global', 'deploy with care')
    const r = selectAndSpread({ prompt: 'deploy', scope: 'global' }, [g, pinU], [], AT)
    expect(ids(r)).toEqual([g.id])
  })

  it('a semantic-only embedding boost does not revive a scope-excluded engram', () => {
    const boosted = mk('ENG-2026-0920-005', 'group:acme/other', 'unrelated text here')
    const r = selectAndSpread({ prompt: 'how to deploy releases', scope: 'project:a' }, [visible, boosted], [],
      AT, new Map([[boosted.id, 0.9]]))
    expect(ids(r)).not.toContain(boosted.id)
  })

  it('spreading activation does not reach a scope-excluded association target', () => {
    const hidden = mk('ENG-2026-0920-006', 'group:acme/other', 'hidden associated rule')
    const src = mk('ENG-2026-0920-007', 'project:a', 'use the deploy script for releases', {
      associations: [{ target_type: 'engram', target: hidden.id, type: 'semantic', strength: 0.9 }],
    })
    const r = selectAndSpread({ prompt: 'how to deploy releases', scope: 'project:a' }, [src, hidden], [], AT)
    expect(ids(r)).toEqual([src.id])
    // Excluded by scope is neither retired nor unresolvable.
    expect(r.spread_drops).toBeUndefined()
  })

  it('a pack pinned engram in an excluded scope is not injected', () => {
    const packPin = mk('ENG-2026-0920-008', 'group:acme/other', 'pack pinned rule', { pinned: true })
    const r = selectAndSpread({ prompt: 'how to deploy releases', scope: 'project:a' }, [visible],
      [{ manifest: { name: 'p', version: '1' } as never, engrams: [packPin] } as never], AT)
    expect(ids(r)).not.toContain(packPin.id)
  })

  it('good case: visible pinned, boosted and associated engrams still arrive', () => {
    // Of the session's own scope: a granted but unrelated team's pin no longer loads on its pin alone (#1933).
    const pin = mk('ENG-2026-0920-009', 'project:a', 'an unmatched pinned rule', { pinned: true })
    const boosted = mk('ENG-2026-0920-010', 'user:me', 'unrelated text here')
    const assoc = mk('ENG-2026-0920-011', 'project:a:sub', 'associated visible rule')
    const src = mk('ENG-2026-0920-007', 'project:a', 'use the deploy script for releases', {
      associations: [{ target_type: 'engram', target: assoc.id, type: 'semantic', strength: 0.9 }],
    })
    const r = selectAndSpread(
      { prompt: 'how to deploy releases', scope: 'project:a', grantedScopes: ['group:acme/eng'] },
      [src, pin, boosted, assoc], [], AT, new Map([[boosted.id, 0.9]]))
    expect(ids(r)).toEqual(expect.arrayContaining([src.id, pin.id, boosted.id, assoc.id]))
  })
})
