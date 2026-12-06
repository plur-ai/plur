/**
 * What the engine tells the serving rule (`serve-rule.ts`) about a request,
 * and the part of the rule that needs other rows: what replaced what, and
 * which side of a contradiction is given.
 */
import { statSync } from 'fs'
import { parseNamespacedId } from '../engrams.js'
import type { Plur } from '../index.js'
import { isPrimaryRow, primaryReplacements, type LoadContext } from '../inject.js'
import { logger } from '../logger.js'
import type { Engram } from '../schemas/engram.js'
import type { TensionRecord } from '../schemas/tension.js'
import { isScopeWithin, makeVisibilityPredicate } from '../scope-util.js'
import { compileServe, withReplacements, type ServableEngram, type ServePurpose, type ServeRequest } from '../serve-rule.js'
import { loadTensions } from '../tension-store.js'
import type { InjectOptions, RecallOptions } from '../types.js'

/** The options of a read that the serving rule looks at. */
export type ServingOptions = Pick<RecallOptions, 'scope' | 'scopes' | 'include_replaced'> & { include_expired?: boolean }

/** How many links deep a replacement chain is followed: enough to see the loops the rule looks for. */
const LINK_HOPS = 3

export interface ServingMethods {
  /** The request the serving rule is asked with, for a read with these options. Every read starts from it. */
  /** @internal */ _serveRequest(purpose: ServePurpose, options?: ServingOptions): ServeRequest

  /** `_applyResidualFilters`, then `_withoutReplaced`: the rows a search may return. */
  /** @internal */ _servedRows(rows: Engram[], options?: RecallOptions & { include_expired?: boolean }): Promise<Engram[]>

  /**
   * Leave out what a correction replaced and the side a confirmed
   * contradiction went against, when the memory that stands in its place can
   * be given to this asker. Looks further than `rows` for that memory.
   */
  /** @internal */ _withoutReplaced(rows: Engram[], options?: ServingOptions): Promise<Engram[]>

  /** What automatic loading needs to know besides the rows: see {@link LoadContext}. */
  /** @internal */ _loadContext(rows: readonly Engram[], options?: Pick<InjectOptions, 'scope'>): LoadContext

  /** Contradictions somebody confirmed or resolved. A mere detection is a guess and hides nothing. */
  /** @internal */ _decidedTensions(): readonly TensionRecord[]

  /** For each memory in a decided contradiction, the memories on the other side. */
  /** @internal */ _tensionPartners(): Map<string, string[]>

  /** Which memories lose a decided contradiction, and to which, among the rows `find` knows. */
  /** @internal */ _lostContradictions(find: (id: string) => Engram | undefined, scope?: string): Map<string, string[]>
}

/** `load(path)`, read again only when the file changed. */
export function cachedFile<T>(load: (path: string) => T): (path: string) => T {
  let last: { key: string; value: T } | undefined
  return path => {
    const s = statSync(path, { throwIfNoEntry: false, bigint: true })
    const key = `${path}:${s ? `${s.mtimeNs}:${s.size}:${s.ino}` : '-'}`
    if (last?.key !== key) last = { key, value: load(path) }
    return last.value
  }
}

const NONE: readonly TensionRecord[] = []
const decidedTensions = cachedFile((path): readonly TensionRecord[] => {
  try {
    return loadTensions(path).filter(r => r.status === 'confirmed' || r.status === 'resolved')
  } catch (err) {
    logger.warning(`[plur] contradictions are not applied to what is given: ${(err as Error).message}`)
    return NONE
  }
})

const isLink = (id: unknown): id is string => typeof id === 'string'
const replacements = (e: Engram): string[] => {
  const links: unknown = e.relations?.superseded_by
  return Array.isArray(links) ? links.filter(isLink) : []
}

/**
 * The side of a confirmed, unresolved contradiction that is given, or null
 * when both are. Locked wins, then pinned, then the side that belongs to the
 * scope asked for, then the newer one, then the better rated one.
 *
 * Both are given when both are locked, when either waits for review, when one
 * is the other's correction, when they are rules of two unrelated scopes, and
 * when either came from a pack, a team server or another store: a guess about
 * somebody else's memory does not hide anything.
 */
export function contradictionWinner(a: Engram, b: Engram, scope?: string): Engram | null {
  if (!isPrimaryRow(a) || !isPrimaryRow(b)) return null
  if (a.commitment === 'draft' || b.commitment === 'draft') return null
  if (replacements(a).includes(b.id) || replacements(b).includes(a.id)) return null
  const general = (e: Engram) => e.scope === 'global' || e.scope === 'local'
  if (!general(a) && !general(b) && !isScopeWithin(a.scope, b.scope) && !isScopeWithin(b.scope, a.scope)) return null
  const locked = (e: Engram) => Number(e.commitment === 'locked')
  if (locked(a) && locked(b)) return null
  const rating = (e: Engram) => (e.feedback_signals?.positive ?? 0) - (e.feedback_signals?.negative ?? 0)
  const by: Array<(e: Engram) => number> = [
    locked,
    e => Number(e.pinned === true),
    e => Number(scope !== undefined && isScopeWithin(e.scope, scope)),
    e => Date.parse(e.temporal?.learned_at ?? '') || 0,
    rating,
  ]
  for (const score of by) {
    const diff = score(a) - score(b)
    if (diff !== 0) return diff > 0 ? a : b
  }
  return a.id > b.id ? a : b
}

export const servingMethods: ServingMethods & ThisType<Plur> = {
  _serveRequest(purpose: ServePurpose, options?: ServingOptions): ServeRequest {
    const hidden = this._suppressedRow()
    return {
      purpose,
      nowMs: this._now().getTime(),
      ...(hidden ? { context: { suppressed: (_scope, _hash, e) => hidden(e) } } : {}),
      ...(options?.scopes !== undefined ? { permittedScopes: options.scopes } : {}),
      options: { includeReplaced: options?.include_replaced === true, includeExpired: options?.include_expired === true },
    }
  },

  async _servedRows(rows: Engram[], options?: RecallOptions & { include_expired?: boolean }): Promise<Engram[]> {
    return await this._withoutReplaced(this._applyResidualFilters(rows, options), options)
  },

  async _withoutReplaced(rows: Engram[], options?: ServingOptions): Promise<Engram[]> {
    if (options?.include_replaced || rows.length === 0) return rows
    const partners = this._tensionPartners()
    // A memory of another store names its correction only on the correcting row, which is one of mine.
    const told = rows.some(e => parseNamespacedId(e.id) !== null)
      ? primaryReplacements(this._primaryQueryAdapter() && !this._remoteOnly ? rows : await this._readCorpus())
      : new Map<string, string[]>()
    const links = (e: Engram): string[] => [...replacements(e), ...(told.get(e.id) ?? []), ...(partners.get(e.id) ?? [])]
    let wanted = rows.flatMap(links)
    if (wanted.length === 0) return rows
    const known = new Map(rows.map(e => [e.id, e]))
    const asked = new Set<string>()
    for (let hop = 0; hop < LINK_HOPS; hop++) {
      const missing = [...new Set(wanted)].filter(id => !known.has(id) && !asked.has(id))
      if (missing.length === 0) break
      for (const id of missing) asked.add(id)
      const found = await this._rowsByIds(missing)
      for (const e of found) if (!known.has(e.id)) known.set(e.id, e)
      wanted = found.flatMap(links)
    }
    const visible = options?.scope ? makeVisibilityPredicate(options.scope, this._grantedScopes()) : () => true
    const decide = compileServe(withReplacements(this._serveRequest('search', options), id => {
      const row = known.get(id)
      return row && visible(row.scope) ? row : undefined
    }, told, this._lostContradictions(id => known.get(id), options?.scope)))
    return rows.filter(e => decide(e as ServableEngram).serve)
  },

  _loadContext(rows: readonly Engram[], options?: Pick<InjectOptions, 'scope'>): LoadContext {
    const request = this._serveRequest('automatic')
    if (this._decidedTensions().length === 0) return { request }
    const byId = new Map(rows.map(e => [e.id, e]))
    return { request, lost: this._lostContradictions(id => byId.get(id), options?.scope) }
  },

  _decidedTensions(): readonly TensionRecord[] {
    // remote-only: the records are about personal memories.
    return this._remoteOnly ? NONE : decidedTensions(this.paths.tensions)
  },

  _tensionPartners(): Map<string, string[]> {
    const out = new Map<string, string[]>()
    const add = (id: string, other: string): void => { out.set(id, [...(out.get(id) ?? []), other]) }
    for (const r of this._decidedTensions()) { add(r.engram_a, r.engram_b); add(r.engram_b, r.engram_a) }
    return out
  },

  _lostContradictions(find: (id: string) => Engram | undefined, scope?: string): Map<string, string[]> {
    const out = new Map<string, string[]>()
    for (const r of this._decidedTensions()) {
      const a = find(r.engram_a), b = find(r.engram_b)
      if (!a || !b) continue
      const picked = r.status === 'resolved' && r.resolved_by ? this._idWithOldForms(r.resolved_by) : null
      const winner = picked ? (picked.has(r.engram_a) ? a : b) : contradictionWinner(a, b, scope)
      if (!winner) continue
      const loser = winner === a ? b : a
      out.set(loser.id, [...(out.get(loser.id) ?? []), winner.id])
    }
    return out
  },
}
