/**
 * Memories in a repository a team shares. One rule: only the author of a
 * memory takes it out (a forget aside, which is for everyone). So a mark that
 * keeps a memory off the repository (private, named readers, draft, a personal
 * scope) changes nothing there when someone else sets it, and nothing here when
 * it arrives from there: PLUR does not write such a mark to a shared repository.
 */
import { hasRestrictedReaders } from './readers.js'
import { existsSync, readdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { readConfig } from './config.js'
import { ATTRIBUTION_UNIDENTIFIED } from './schemas/engram.js'
import { isSharedScope } from './scope-util.js'
import { effectiveVisibility } from './visibility.js'

type Row = { id?: unknown; scope?: unknown; visibility?: unknown; readers?: unknown; commitment?: unknown; status?: unknown; created_at?: unknown; attribution?: { asserted_by?: unknown } | null }

/** Who says this memory, or undefined when nobody is named. */
export function knownAuthor(row: unknown): string | undefined {
  const by = (row as Row | null)?.attribution?.asserted_by
  return typeof by === 'string' && by !== '' && by !== ATTRIBUTION_UNIDENTIFIED ? by : undefined
}

/** `mine`: did this machine's user write a memory? Its author is the configured identity, or `savedHere`: this machine's history has the save. */
export function authorCheck(root: string): { mine(row: unknown): boolean; savedHere(row: unknown): boolean } {
  let me: string | undefined
  try { me = (readConfig(join(root, 'config.yaml')).config as { provenance?: { identity?: string } }).provenance?.identity?.trim() || undefined } catch { me = undefined }
  let saved: Set<string> | undefined
  const saves = (): Set<string> => {
    const out = new Set<string>()
    const dir = join(root, 'history')
    for (const name of existsSync(dir) ? readdirSync(dir).filter(n => n.endsWith('.jsonl')) : []) {
      for (const line of readFileSync(join(dir, name), 'utf8').split('\n')) {
        if (!line.includes('"engram_created"')) continue
        try { const e = JSON.parse(line) as { engram_id: string; timestamp: string }; out.add(`${e.engram_id} ${e.timestamp}`) } catch { /* a torn line */ }
      }
    }
    return out
  }
  const savedHere = (row: unknown): boolean => {
    const r = row as Row | undefined
    // With the time: a teammate's memory can have an id this machine also gave out.
    return typeof r?.created_at === 'string' && (saved ??= saves()).has(`${String(r.id)} ${r.created_at}`)
  }
  return { savedHere, mine: row => (me !== undefined && knownAuthor(row) === me) || savedHere(row) }
}

const LINKS = ['supersedes', 'superseded_by'] as const

/** The row with replacement links only to memories in `ids`. The same object when it has no other. */
export function withLinksInside(row: unknown, ids: ReadonlySet<unknown>): unknown {
  if (row === null || typeof row !== 'object') return row
  const cut = (o: Record<string, unknown>): Record<string, unknown> => {
    let out = o
    for (const k of LINKS) {
      const v = o[k]
      if (Array.isArray(v) && v.some(id => !ids.has(id))) out = { ...out, [k]: v.filter(id => ids.has(id)) }
    }
    return out
  }
  const r = cut(row as Record<string, unknown>)
  const relations = r.relations
  if (relations === null || typeof relations !== 'object' || Array.isArray(relations)) return r
  const inside = cut(relations as Record<string, unknown>)
  return inside === relations ? r : { ...r, relations: inside }
}

/**
 * A row that arrived from a shared repository, without what PLUR does not write
 * there: the marks that would take it out, and links to memories that are not
 * in the repository (`ids`). Undefined for a new row of a personal scope,
 * or one that names its readers: it was not meant to be there.
 * `prior`: the row as this machine last shared it.
 */
export function asReceived(row: unknown, prior: unknown, ids: ReadonlySet<unknown>): unknown {
  const r = row as Row | null
  const p = prior as Row | undefined
  if (r === null || typeof r !== 'object') return row
  if (r.status === 'retired') return p === undefined ? undefined : row
  if (p === undefined && (!isSharedScope(String(r.scope ?? '')) || hasRestrictedReaders(r))) return undefined
  const out: Row = { ...r }
  if (out.readers !== undefined) delete out.readers
  if (effectiveVisibility(r) === 'private') out.visibility = p && effectiveVisibility(p) !== 'private' ? p.visibility : 'public'
  if (p && r.commitment === 'draft' && p.commitment !== 'draft') {
    if (p.commitment === undefined) delete out.commitment
    else out.commitment = p.commitment
  }
  if (p && !isSharedScope(String(r.scope ?? '')) && isSharedScope(String(p.scope ?? ''))) out.scope = p.scope
  return withLinksInside(out, ids)
}
