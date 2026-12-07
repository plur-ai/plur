/**
 * Which memories one version of engrams.yaml has and another does not. A sync
 * asks this on every pull and push, of stores of tens of megabytes, so a file
 * in the layout PLUR writes is cut into its rows without parsing it. Any other
 * file is parsed.
 */
import yaml from 'js-yaml'
import { engramStoreEntries, resolveDuplicateIds } from './engrams.js'

interface Item { text?: string; row: () => unknown }
/** The rows of one version, by id. */
export type StoreItems = ReadonlyMap<string, Item>

const idOf = (r: unknown): unknown => (r as { id?: unknown } | null)?.id

/** The duplicate-id rule of the loader, on raw rows: the first copy keeps the id, a different later one gets a fresh id. */
export function withUniqueIds(rows: unknown[]): { rows: unknown[]; renames: Array<{ from: string; to: string }> } {
  const named = rows.filter((r): r is { id: string } => typeof idOf(r) === 'string')
  const { engrams, renames, exactDuplicates } = resolveDuplicateIds(named)
  if (renames.length === 0 && exactDuplicates === 0) return { rows, renames }
  return { rows: [...engrams, ...rows.filter(r => typeof idOf(r) !== 'string')], renames }
}

export function itemsOf(rows: unknown[]): StoreItems {
  return new Map(withUniqueIds(rows).rows.map(r => [typeof idOf(r) === 'string' ? idOf(r) as string : `content:${JSON.stringify(r)}`, { row: () => r }]))
}

const ROW_START = /^ {2}- id: (["']?)([A-Z]+-[\w-]+)\1$/

/**
 * The rows as text, or null when the file is not laid out as PLUR writes it:
 * a line `engrams:`, then rows that start with `  - id: …` and continue
 * four or more spaces in. YAML indentation makes such a start a row and
 * nothing else: text inside a row is deeper.
 */
function cut(text: string): StoreItems | null {
  const lines = text.split(/\r?\n/)
  const start = lines.indexOf('engrams:')
  if (start === -1) return null
  const out = new Map<string, Item>()
  const add = (id: string, from: number, to: number) => {
    const part = lines.slice(from, to).join('\n').trimEnd()
    out.set(id, { text: part, row: () => (yaml.load(part) as unknown[])[0] })
  }
  let id: string | null = null
  let from = 0
  let i = start + 1
  for (; i < lines.length; i++) {
    const line = lines[i]
    if (line.startsWith('    ')) {
      // The id would go on here.
      if (id === null || (i === from + 1 && line[4] === ' ')) return null
      continue
    }
    if (line === '') continue
    const m = ROW_START.exec(line)
    if (!m) {
      if (/^[A-Za-z_]/.test(line)) break
      return null
    }
    if (id !== null) add(id, from, i)
    id = m[2]
    from = i
    if (out.has(id)) return null
  }
  if (id === null) return null
  add(id, from, i)
  return out
}

/** Throws when the text is not a store PLUR can read. */
export function readItems(path: string, text: string | null): StoreItems {
  if (text === null) return new Map()
  return cut(text) ?? itemsOf(engramStoreEntries(path, text, Buffer.byteLength(text)))
}

/** An emptied store gives out the day's ids again, so the same id can be another memory: other words, and made at another time. */
export function isOther(a: unknown, b: unknown): boolean {
  const [x, y] = [a, b] as Array<{ statement?: unknown; created_at?: unknown } | null>
  return x?.statement !== y?.statement && String(x?.created_at ?? '') !== String(y?.created_at ?? '')
}

/** The rows of `side` that `kept` does not have, also not under the fresh id a second row with one id gets. */
export function lostRows(side: StoreItems, kept: StoreItems): unknown[] {
  let renamed: Map<string, Item[]> | undefined
  const underFreshId = (id: string, row: unknown): boolean => {
    if (!renamed) {
      renamed = new Map()
      for (const [k, item] of kept) {
        const old = /^(.+)-D[0-9a-f]{8}(?:-\d+)?$/.exec(k)?.[1]
        if (old !== undefined) renamed.set(old, [...(renamed.get(old) ?? []), item])
      }
    }
    return (renamed.get(id) ?? []).some(item => !isOther(row, item.row()))
  }
  const lost: unknown[] = []
  for (const [id, item] of side) {
    const k = kept.get(id)
    if (k && ((item.text !== undefined && item.text === k.text) || !isOther(item.row(), k.row()))) continue
    const row = item.row()
    if (!underFreshId(id, row)) lost.push(row)
  }
  return lost
}
