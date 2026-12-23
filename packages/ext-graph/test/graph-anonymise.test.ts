// `plur graph --anonymise` must not let real ids or recall times be recovered (#2077).
import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { buildGraph, renderGraph, type GraphEngram, type GraphInput, type GraphLinkHistory } from '../src/graph.js'

const NOW = new Date('2026-12-17T12:00:00Z')
const build = (engrams: GraphEngram[], extra: Partial<GraphInput> = {}) => buildGraph({ engrams, now: NOW, ...extra })
const link = (target: string, strength: number, updated_at?: string) => ({ target_type: 'engram', target, strength, updated_at })
/** `type` survives anonymising, so the tests use it to know which node is which engram. */
const marked = (id: string, extra: Partial<GraphEngram> = {}): GraphEngram => ({ id, statement: `statement of ${id}`, type: `m:${id}`, ...extra })
const realId = (ty: string) => ty.slice(2)

/** The FNV-1a hash the layout used to scatter unlinked engrams by their id. */
function fnv(id: string): number {
  let h = 2166136261
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619)
  return h >>> 0
}
const round = (n: number) => Math.round(n * 1e4) / 1e4

describe('anonymised export', () => {
  it('does not let an id be recovered from where an unlinked engram is placed', () => {
    // Three days, ten engrams each, with gaps in the sequence numbers. No links, so the ring's edge is 1.
    const seqs = [3, 17, 42, 108, 233, 342, 501, 640, 777, 905]
    const days = ['2026-03-01', '2026-03-02', '2026-03-03']
    const store = days.flatMap(d => seqs.map(n => marked(`ENG-${d}-${String(n).padStart(3, '0')}`)))
    const g = build(store, { anonymise: true })
    expect(g.links).toHaveLength(0)

    // The attack from the issue: for each node, try every id its day allows and keep those that land where it is.
    const last = g.nodes.at(-1)!.t || 1
    let recovered = 0
    g.nodes.forEach((n, i) => {
      const angle = 2 * Math.PI * (n.t / last) - Math.PI / 2
      const hits: string[] = []
      for (let k = 1; k <= 999; k++) {
        const id = `ENG-${n.d}-${String(k).padStart(3, '0')}`
        const r = 1.12 + 0.16 * (fnv(id) % 1000) / 1000
        if (round(r * Math.cos(angle)) === g.xy[i][0] && round(r * Math.sin(angle)) === g.xy[i][1]) hits.push(id)
      }
      // Before the fix, the real id was always among a couple of candidates.
      if (hits.length <= 3 && hits.includes(realId(n.ty))) recovered++
    })
    // Chance alone gives about 30/1000.
    expect(recovered).toBeLessThanOrEqual(2)
  })

  it('does not number engrams born on one day in the order of their ids', () => {
    const ids = Array.from({ length: 20 }, (_, i) => `ENG-2026-03-01-${String(i + 1).padStart(3, '0')}`)
    // Two stores that differ only in which engram got which id.
    const forward = ids.map((id, i) => ({ ...marked(id), type: `m:${ids[i]}` }))
    const backward = ids.map((id, i) => ({ ...marked(id), type: `m:${ids[ids.length - 1 - i]}` }))
    for (const store of [forward, backward]) {
      const g = build(store, { anonymise: true })
      expect(g.nodes.map(n => n.id)).toEqual(ids.map((_, i) => `#${i + 1}`))
      const byLabel = g.nodes.map(n => store.find(e => e.type === n.ty)!.id)
      expect(byLabel).not.toEqual(ids)
    }
  })

  it('orders engrams born on one day afresh for every export', () => {
    const store = Array.from({ length: 20 }, (_, i) => marked(`ENG-2026-03-01-${String(i + 1).padStart(3, '0')}`))
    const order = () => build(store, { anonymise: true }).nodes.map(n => n.ty).join()
    expect(order()).not.toBe(order())
  })

  it('keeps recall times to the day', () => {
    const A = 'ENG-2026-03-01-001', B = 'ENG-2026-03-03-001'
    const store = [marked(A, { associations: [link(B, 0.4, '2026-03-21')] }), marked(B, { associations: [link(A, 0.35, '2026-03-16')] })]
    const history = (times: [string, string, string]): GraphLinkHistory[] => [
      { source: A, target: B, points: [{ at: times[0], was: null, strength: 0.3 }, { at: times[2], was: 0.3, strength: 0.4 }] },
      { source: B, target: A, points: [{ at: times[0], was: null, strength: 0.3 }, { at: times[1], was: 0.3, strength: 0.35 }] },
    ]
    const early = build(store, { anonymise: true, history: history(['2026-03-11T00:00:01Z', '2026-03-16T02:00:00Z', '2026-03-21T06:30:00Z']) })
    const late = build(store, { anonymise: true, history: history(['2026-03-11T13:07:12Z', '2026-03-16T23:59:59Z', '2026-03-21T18:45:00Z']) })
    expect(late.links).toEqual(early.links)
    const youngest = Math.max(...late.nodes.map(n => n.t))
    const times = late.links[0].steps!.filter((_, i) => i % 2 === 0)
    expect(times.length).toBeGreaterThan(0)
    for (const t of times) expect(t === youngest || Number.isInteger(t - 0.5)).toBe(true)
  })
})

describe('export with ids', () => {
  it('is unchanged by anonymising being fixed', () => {
    // Same-day engrams, unlinked ones on the ring, recorded steps at a time of day, and an undated row.
    const D = 'ENG-2026-03-02-'
    const store: GraphEngram[] = [
      marked(`${D}009`), marked(`${D}002`), marked(`${D}005`, { associations: [link(`${D}002`, 0.5, '2026-03-09')] }),
      marked('ENG-2026-03-01-001', { associations: [link(`${D}009`, 0.42, '2026-03-12')] }),
      marked('ENG-2026-03-04-017'), marked('ENG-2026-03-04-003'), marked('META-undated'),
      marked('ENG-2026-03-05-001', { domain: 'acme', scope: 'group:acme/team' }),
    ]
    const g = build(store, {
      where: '~/.plur',
      history: [{ source: 'ENG-2026-03-01-001', target: `${D}009`, points: [{ at: '2026-03-07T13:07:12Z', was: null, strength: 0.3 }, { at: '2026-03-12T09:41:05Z', was: 0.3, strength: 0.42 }] }],
    })
    const sha = (s: string) => createHash('sha256').update(s).digest('hex')
    expect(sha(JSON.stringify(g))).toBe('99c2243d3534a33f5284ea51e10c0ee4ff7514f31b178bd9bd8766887cc2e82c')
    expect(sha(renderGraph(g))).toBe('9bace6c9832eb749d743c33876c2c075a388da6669ca615e270a16aeaaff8f59')
  })
})
