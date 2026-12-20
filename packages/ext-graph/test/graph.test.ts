// `plur graph`: the store as a graph over time, as one offline page (#2062).
import { describe, expect, it } from 'vitest'
import { runInNewContext } from 'node:vm'
import { buildGraph, layoutGraph, renderGraph, type GraphEngram, type GraphInput } from '../src/graph.js'

const NOW = new Date('2026-12-17T12:00:00Z')
const link = (target: string, strength: number, updated_at?: string) => ({ target_type: 'engram', target, type: 'co_accessed', strength, updated_at })
const row = (id: string, extra: Partial<GraphEngram> = {}): GraphEngram => ({ id, statement: `statement of ${id}`, scope: 'group:acme/secret-team', domain: 'acme.billing', type: 'behavioral', ...extra })
const A = 'ENG-2026-0301-001', B = 'ENG-2026-03-03-001', C = 'ENG-ABC-2026-03-05-001'
const build = (engrams: GraphEngram[], extra: Partial<GraphInput> = {}) => buildGraph({ engrams, now: NOW, ...extra })
const ids = (g: ReturnType<typeof build>) => g.nodes.map(n => n.id)

describe('engrams', () => {
  it('are ordered by birth: created_at, else the date in the id, else the first day', () => {
    const g = build([row(C), row('META-x'), row(B), row('ENG-2026-12-01-009', { created_at: '2026-03-04T08:00:00Z' }), row(A)])
    expect(ids(g)).toEqual([A, 'META-x', B, 'ENG-2026-12-01-009', C])
    expect(g.first).toBe('2026-03-01')
    expect(g.nodes.map(n => Math.floor(n.t))).toEqual([0, 0, 2, 3, 4])
  })

  it('ignore an impossible date and never lie in the future', () => {
    const g = build([row(A), row('ENG-2026-13-45-001'), row('ENG-2031-01-01-001')])
    expect(g.nodes.map(n => n.d)).toEqual(['2026-03-01', '2026-03-01', '2026-12-17'])
  })

  it('may be absent', () => {
    expect(build([])).toMatchObject({ nodes: [], links: [], outside: 0 })
  })
})

describe('links', () => {
  it('are one per pair with the stronger side, and leave out targets that are not shown', () => {
    const g = build([row(A, { associations: [link(B, 0.4, '2026-03-10'), link('ENG-2026-01-01-404', 0.9), { ...link('docs/a.md', 0.9), target_type: 'document' }, link(A, 0.5)] }), row(B, { associations: [link(A, 0.6, '2026-03-12')] })])
    expect(g.links).toHaveLength(1)
    expect(g.links[0]).toMatchObject({ a: 0, b: 1, s: 0.6 })
    expect(Math.floor(g.links[0].born)).toBe(2)
    expect(Math.floor(g.links[0].full)).toBe(11)
    expect(g.outside).toBe(1)
  })

  it('use the recorded strengths, and count how many links have them', () => {
    const g = build([row(A, { associations: [link(B, 0.4)] }), row(B, { associations: [link(A, 0.35), link(C, 0.3)] }), row(C)], {
      history: [
        { source: A, target: B, points: [{ at: '2026-03-11T00:00:00Z', was: null, strength: 0.3 }, { at: '2026-03-21T00:00:00Z', was: 0.3, strength: 0.4 }] },
        { source: B, target: A, points: [{ at: '2026-03-11T00:00:00Z', was: null, strength: 0.3 }, { at: '2026-03-16T00:00:00Z', was: 0.3, strength: 0.35 }] },
        { source: A, target: 'ENG-2026-01-01-404', points: [{ at: '2026-03-11T00:00:00Z', was: null, strength: 0.3 }] },
      ],
    })
    expect(g.recorded).toBe(1)
    const ab = g.links.find(l => l.a === 0 && l.b === 1)!
    expect(ab.born).toBe(10)
    expect(ab.steps).toEqual([10, 0.3, 15, 0.35, 20, 0.4])
    expect(ab.was).toBe(0)
    expect(g.links.find(l => l.b === 2)!.steps).toBeUndefined()
  })

  it('a link older than the record starts from the strength it had', () => {
    const g = build([row(A, { associations: [link(B, 0.55)] }), row(B)], { history: [{ source: A, target: B, points: [{ at: '2026-03-11T00:00:00Z', was: 0.5, strength: 0.55 }] }] })
    expect(g.links[0]).toMatchObject({ was: 0.5, steps: [10, 0.55] })
    expect(Math.floor(g.links[0].born)).toBe(2)
  })

  it('a side with no record keeps the strength the store holds for it', () => {
    const g = build([row(A, { associations: [link(B, 0.5, '2026-03-04')] }), row(B, { associations: [link(A, 0.3)] })], { history: [{ source: B, target: A, points: [{ at: '2026-03-11T00:00:00Z', was: null, strength: 0.3 }] }] })
    expect(g.links[0]).toMatchObject({ s: 0.5, was: 0.5, steps: [10, 0.5] })
    expect(Math.floor(g.links[0].born)).toBe(2)
  })

  it('end at the strength the store holds, whatever the record says', () => {
    const g = build([row(A, { associations: [link(B, 0.3, '2026-03-20')] }), row(B)], { history: [{ source: A, target: B, points: [{ at: '2026-03-11T00:00:00Z', was: 0.5, strength: 0.55 }] }] })
    expect(g.links[0].steps!.at(-1)).toBe(0.3)
  })
})

describe('layout', () => {
  const ring = Array.from({ length: 60 }, (_, i) => ({ a: i, b: (i + 1) % 60, s: 0.5 }))
  it('is the same on every run, finite, and keeps linked engrams nearer than unlinked ones', () => {
    const p = layoutGraph(60, ring, 60)
    expect(p).toEqual(layoutGraph(60, ring, 60))
    expect(p.flat().every(Number.isFinite)).toBe(true)
    const d = (i: number, j: number) => Math.hypot(p[i][0] - p[j][0], p[i][1] - p[j][1])
    const near = ring.reduce((s, l) => s + d(l.a, l.b), 0) / 60
    const far = ring.reduce((s, l) => s + d(l.a, (l.a + 30) % 60), 0) / 60
    expect(near).toBeLessThan(far / 2)
  })

  it('places every engram, the unlinked ones outside the linked ones', () => {
    const g = build([row(A, { associations: [link(B, 0.5)] }), row(B), row(C)])
    const r = g.xy.map(([x, y]) => Math.hypot(x, y))
    expect(g.xy).toHaveLength(3)
    expect(r[2]).toBeGreaterThan(Math.max(r[0], r[1]))
  })

  it('handles a large store in seconds', () => {
    let seed = 1
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647
    const links = Array.from({ length: 33_000 }, () => ({ a: Math.floor(rnd() * 9_000), b: Math.floor(rnd() * 9_000), s: 0.3 + rnd() * 0.6 })).filter(l => l.a !== l.b)
    const t0 = Date.now()
    expect(layoutGraph(9_000, links, 80).flat().every(Number.isFinite)).toBe(true)
    expect(Date.now() - t0).toBeLessThan(30_000)
  }, 60_000)
})

const payload = (html: string) => runInNewContext(`(${/const DATA = (.*);\n/.exec(html)![1]})`)

describe('page', () => {
  const LINE_SEPARATOR = String.fromCharCode(0x2028)
  const nasty = `<!-- <script>alert(1)</script> ${LINE_SEPARATOR} $& \`\${x}\` </script><img src=x onerror=alert(1)>`
  it('is complete, loads nothing from a network, and says so to the browser', () => {
    const html = renderGraph(build([row(A), row(B)], { where: '/home/ana/.plur' }))
    expect(html.startsWith('<!doctype html>')).toBe(true)
    expect(html).not.toMatch(/__[A-Z]+__/)
    expect(html).toContain(`default-src 'none'`)
    expect(html).not.toMatch(/(src|href)\s*=\s*["']?https?:|url\(\s*["']?https?:|@import|\bfetch\(/)
  })

  it('keeps statement text inside the data', () => {
    const html = renderGraph(build([row(A, { statement: nasty })]))
    expect(html.match(/<script/g)).toHaveLength(1)
    expect(html.match(/<\/script/g)).toHaveLength(1)
    expect(html).not.toContain('<img')
    expect(payload(html).nodes[0].s).toBe(nasty.replace(/\s+/g, ' '))
  })

  it('has a script that parses', () => {
    const html = renderGraph(build([row(A, { statement: nasty })]))
    expect(() => new Function(/<script>([\s\S]*)<\/script>/.exec(html)![1])).not.toThrow()
  })

  it('anonymised, holds nothing that names or quotes a memory', () => {
    const secret = [row(A, { statement: 'the launch code', associations: [link(B, 0.5)] }), row(B), row(C)]
    const g = build(secret, { where: '/home/ana/.plur', anonymise: true, history: [{ source: A, target: B, points: [{ at: '2026-03-11T00:00:00Z', was: null, strength: 0.3 }] }] })
    const html = renderGraph(g)
    expect(html).not.toMatch(/launch code|acme|secret-team|billing|statement of|ana\/|\.plur\b|ENG-/)
    expect(ids(g)).toEqual(['#1', '#2', '#3'])
    expect(g.links).toHaveLength(1)
    expect(payload(html).anonymised).toBe(true)
  })
})
