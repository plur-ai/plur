/**
 * The store as a graph over time: engrams are dots, associations are lines.
 * `buildGraph` turns rows into data, `renderGraph` turns that into one offline
 * page (`graph/page.ts`). Unlike the memory viewer, this page needs its script.
 *
 * @module
 */
import { createHmac, randomBytes } from 'node:crypto'
import { FONTS } from './graph/fonts.js'
import { layoutGraph } from './graph/layout.js'
import { CLIENT, CSP, MARKUP, STYLE } from './graph/page.js'

export { layoutGraph, type LayoutLink } from './graph/layout.js'

/** The engram fields the graph reads: a structural subset of core's `Engram`. Rows come off disk, so every field may be missing or wrong. */
export interface GraphEngram {
  readonly id: string
  readonly statement: string
  readonly scope?: string
  readonly domain?: string
  readonly type?: string
  readonly created_at?: string
  readonly temporal?: { readonly learned_at?: string }
  readonly associations?: ReadonlyArray<{ readonly target_type?: string; readonly target: string; readonly strength: number; readonly updated_at?: string }>
}

/** One direction of a link as core recorded it (`plur.associationHistory()`). */
export interface GraphLinkHistory {
  readonly source: string
  readonly target: string
  readonly points: ReadonlyArray<{ readonly at: string; readonly was: number | null; readonly strength: number }>
}

export interface GraphInput {
  readonly engrams: readonly GraphEngram[]
  readonly history?: readonly GraphLinkHistory[]
  readonly now: Date
  /** Where the rows came from, as shown on the page. */
  readonly where?: string
  /** Leave out ids, statements, scopes, domains and `where`; keep recall times to the day. */
  readonly anonymise?: boolean
}

export interface GraphNode { id: string; t: number; d: string; ty: string; dom: string; sc: string; s: string }

/** A link between node indexes. Times are days since `first`. */
export interface GraphLink {
  a: number
  b: number
  /** Strength now. */
  s: number
  born: number
  /** When it reached `s`, as far as the store tells. */
  full: number
  /** Recorded links: the strength before the first step, 0 when that step created the link. */
  was?: number
  /** Recorded links: time, strength, time, strength. */
  steps?: number[]
}

export interface GraphData {
  first: string
  today: string
  where: string
  anonymised: boolean
  nodes: GraphNode[]
  xy: Array<[number, number]>
  links: GraphLink[]
  /** Associations whose target is not among the rows. */
  outside: number
  /** Links with recorded strengths. */
  recorded: number
}

const DAY = 86_400_000
const SNIPPET = 220
const ID_DATE = /^[A-Z]+(?:-[A-Z]+)*-(\d{4})-(\d{2})-?(\d{2})(?!\d)/

/** Midnight UTC of a date or timestamp, or undefined when it is not a real one. */
function dayOf(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined
  const day = value.slice(0, 10), ms = /^\d{4}-\d{2}-\d{2}$/.test(day) ? Date.parse(`${day}T00:00:00Z`) : NaN
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === day ? ms : undefined
}

function bornOn(e: GraphEngram): number | undefined {
  const m = ID_DATE.exec(e.id)
  return dayOf(e.created_at) ?? (m ? dayOf(`${m[1]}-${m[2]}-${m[3]}`) : undefined) ?? dayOf(e.temporal?.learned_at)
}

const round = (n: number, unit = 1e4) => Math.round(n * unit) / unit
const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10)

export function buildGraph(input: GraphInput): GraphData {
  const today = dayOf(input.now.toISOString())!
  const dated = [...new Map(input.engrams.filter(e => typeof e?.id === 'string').map(e => [e.id, e])).values()]
    .map(e => ({ e, day: Math.min(bornOn(e) ?? Infinity, today) , known: bornOn(e) !== undefined }))
  const first = dated.reduce((m, r) => (r.known ? Math.min(m, r.day) : m), today)
  for (const r of dated) if (!r.known) r.day = first
  const secret = input.anonymise === true ? secretOrder(dated.map(r => r.e.id)) : undefined
  dated.sort((p, q) => p.day - q.day || (secret ? secret.get(p.e.id)! - secret.get(q.e.id)! : 0) || (p.e.id < q.e.id ? -1 : 1))

  // Engrams born on one day are spread over that day, in id order (in secret order when anonymised).
  const perDay = new Map<number, number>(), seen = new Map<number, number>()
  for (const r of dated) perDay.set(r.day, (perDay.get(r.day) ?? 0) + 1)
  const index = new Map<string, number>()
function toGraphNode(
  e: GraphEngram,
  day: number,
  nth: number,
  perDayCount: number,
  i: number,
  first: number,
  anonymise: boolean,
): GraphNode {
  const text = String(e.statement ?? '').replace(/\s+/g, ' ').trim()
  const snippet = text.length > SNIPPET ? `${text.slice(0, SNIPPET)}…` : text
  return {
    id: anonymise ? `#${i + 1}` : e.id,
    t: round((day - first) / DAY + nth / perDayCount),
    d: isoDay(day),
    ty: String(e.type ?? ''),
    dom: anonymise ? '' : String(e.domain ?? ''),
    sc: anonymise ? '' : String(e.scope ?? ''),
    s: anonymise ? '' : snippet,
  }
}

  const nodes = dated.map(({ e, day }, i): GraphNode => {
    const nth = seen.get(day) ?? 0
    seen.set(day, nth + 1)
    index.set(e.id, i)
    return toGraphNode(e, day, nth, perDay.get(day)!, i, first, input.anonymise === true)
  })

  const { links, outside, recorded } = buildLinks(dated.map(r => r.e), nodes, index, first, input.history ?? [], secret !== undefined)
  const scatter = dated.map(r => (secret ? secret.get(r.e.id)! : hash(r.e.id)))
  return {
    first: isoDay(first), today: isoDay(today), where: input.anonymise ? '' : input.where ?? '', anonymised: input.anonymise === true,
    nodes, xy: place(scatter, nodes, links), links, outside, recorded,
  }
}

/**
 * A number per id from a key made for this export and never written out, for
 * an anonymised export to order and scatter by: anything computed from the
 * store alone could be computed again by whoever holds the store, and lead
 * back to the ids (#2077). An HMAC, not a salted FNV, whose state after the
 * salt is only 32 bits to guess.
 */
function secretOrder(ids: readonly string[]): Map<string, number> {
  const key = randomBytes(32)
  return new Map(ids.map(id => [id, createHmac('sha256', key).update(id).digest().readUInt32BE(0)]))
}

const pairKey = (a: number, b: number) => (a < b ? `${a}-${b}` : `${b}-${a}`)

type PairAccum = { a: number; b: number; s: number; updated?: number; sides: Map<string, number> }

function addPairLink(pairs: Map<string, PairAccum>, a: number, b: number, sourceId: string, s: number, updated: number | undefined): void {
  const key = pairKey(a, b)
  const had = pairs.get(key)
  if (!had) {
    pairs.set(key, { a: Math.min(a, b), b: Math.max(a, b), s, updated, sides: new Map([[sourceId, s]]) })
    return
  }
  had.sides.set(sourceId, s)
  had.s = Math.max(had.s, s)
  had.updated = Math.max(had.updated ?? -Infinity, updated ?? -Infinity)
}

function collectRowLinks(
  e: GraphEngram,
  a: number,
  index: ReadonlyMap<string, number>,
  pairs: Map<string, PairAccum>,
): number {
  let outside = 0
  const assocs = Array.isArray(e.associations) ? e.associations : []
  for (const assoc of assocs) {
    if ((assoc?.target_type ?? 'engram') !== 'engram') continue
    const b = index.get(assoc.target), s = Number(assoc.strength)
    if (b === a || !Number.isFinite(s)) continue
    if (b === undefined) { outside++; continue }
    addPairLink(pairs, a, b, e.id, s, dayOf(assoc.updated_at))
  }
  return outside
}

/** One link per pair: both engrams may hold it, and the stronger side counts. */
function buildLinks(rows: readonly GraphEngram[], nodes: readonly GraphNode[], index: ReadonlyMap<string, number>, first: number, history: readonly GraphLinkHistory[], toTheDay: boolean) {
  const days = (ms: number) => (ms - first) / DAY
  // Anonymised, a recall is placed at its day's noon, as `updated_at` is: its time of day tells when the user works.
  const recalledAt = (at: string) => (toTheDay ? Math.floor(days(Date.parse(at))) + 0.5 : days(Date.parse(at)))
  const pairs = new Map<string, PairAccum>()
  let outside = 0
  rows.forEach((e, a) => { outside += collectRowLinks(e, a, index, pairs) })
  const recordedFor = new Map<string, GraphLinkHistory[]>()
  for (const series of history) {
    const a = index.get(series.source), b = index.get(series.target)
    if (a === undefined || b === undefined || series.points.length === 0 || !pairs.has(pairKey(a, b))) continue
    const key = pairKey(a, b)
    recordedFor.set(key, [...(recordedFor.get(key) ?? []), series])
  }

  const links = [...pairs].map(([key, p]): GraphLink => {
    // Co-access needs both engrams, so a link is never older than its younger end.
    const youngest = Math.max(nodes[p.a].t, nodes[p.b].t), s = round(p.s)
    const sides = recordedFor.get(key)
    if (!sides) {
      // `updated_at` is a day, so the strength is reached at its noon.
      const full = p.updated !== undefined && Number.isFinite(p.updated) ? days(p.updated) + 0.5 : youngest
      return { a: p.a, b: p.b, s, born: youngest, full: round(Math.max(full, youngest)) }
    }
    // A side that changed before there was a record has held its strength since.
    const unrecorded = Math.max(0, ...[...p.sides].filter(([id]) => !sides.some(side => side.source === id)).map(([, held]) => round(held)))
    const { was, steps } = mergeSides(sides, unrecorded, t => round(Math.max(youngest, recalledAt(t))))
    if (steps.at(-1) !== s) steps.push(Math.max(steps.at(-2)!, round(days(p.updated ?? first) + 0.5)), s)
    return { a: p.a, b: p.b, s, born: was === 0 ? steps[0] : youngest, full: steps.at(-2)!, was, steps }
  })
  links.sort((p, q) => p.born - q.born || p.a - q.a || p.b - q.b)
  return { links, outside, recorded: recordedFor.size }
}

/** The stronger side of a link over time, from what each side recorded. */
function mergeSides(sides: readonly GraphLinkHistory[], unrecorded: number, time: (at: string) => number): { was: number; steps: number[] } {
  const now = [...sides.map(side => side.points[0].was ?? 0), unrecorded]
  const was = Math.max(...now)
  const changes = sides.flatMap((side, i) => side.points.map(p => ({ t: time(p.at), i, s: p.strength }))).sort((p, q) => p.t - q.t)
  const steps: number[] = []
  let shown = was
  changes.forEach((c, n) => {
    now[c.i] = c.s
    if (changes[n + 1]?.t === c.t) return // both sides change in one recall
    const strongest = Math.max(...now)
    if (strongest !== shown || steps.length === 0) steps.push(c.t, shown = strongest)
  })
  return { was, steps }
}

/** A stable number for an id, to scatter the unlinked engrams of an export with ids. */
function hash(id: string): number {
  let h = 2166136261
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619)
  return h >>> 0
}

/** Linked engrams by force; the others on an outer ring, clockwise by birth. */
function place(scatter: readonly number[], nodes: readonly GraphNode[], links: readonly GraphLink[]): Array<[number, number]> {
  const slot = new Map<number, number>()
  for (const l of links) for (const i of [l.a, l.b]) if (!slot.has(i)) slot.set(i, slot.size)
  const inner = layoutGraph(slot.size, links.map(l => ({ a: slot.get(l.a)!, b: slot.get(l.b)!, s: l.s })))
  const edge = inner.reduce((m, p) => Math.max(m, Math.hypot(...p)), 0) || 1
  const last = nodes.at(-1)?.t || 1
  return nodes.map((n, i) => {
    const at = slot.get(i)
    if (at !== undefined) return [round(inner[at][0]), round(inner[at][1])]
    const angle = 2 * Math.PI * (n.t / last) - Math.PI / 2, r = edge * (1.12 + 0.16 * (scatter[i] % 1000) / 1000)
    return [round(r * Math.cos(angle)), round(r * Math.sin(angle))]
  })
}

/**
 * The page, with `data` in it. Every `<` in the data is written as an escape:
 * a statement holding `<!--` and `<script` would otherwise make the browser
 * read past the end of the script block and show an empty page.
 */
export function renderGraph(data: GraphData): string {
  const links = data.links.map(l => (l.steps ? [l.a, l.b, l.s, l.born, l.full, l.was, l.steps] : [l.a, l.b, l.s, l.born, l.full]))
  const json = JSON.stringify({ ...data, links }).replace(/</g, '\\u003c')
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${CSP}">
<title>PLUR · Engram graph</title>
<style>
${FONTS}${STYLE}</style>
</head>
<body>
${MARKUP}<script>
const DATA = ${json};
${CLIENT}</script>
</body>
</html>
`
}
