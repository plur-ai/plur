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
import type { StoreEntry } from '../schemas/config.js'
import type { TensionRecord } from '../schemas/tension.js'
import { isScopeWithin, makeVisibilityPredicate } from '../scope-util.js'
import { compileServe, withReplacements, type RefuseReason, type Requester, type ServableEngram, type ServePurpose, type ServeRequest } from '../serve-rule.js'
import { loadTensions } from '../tension-store.js'
import type { InjectOptions, RecallOptions } from '../types.js'

/** The options of a read that the serving rule looks at. */
export type ServingOptions = Pick<RecallOptions, 'scope' | 'scopes' | 'include_replaced' | 'requester' | 'session'> & { include_expired?: boolean }

const AGENT_SCOPE = /^agent:[^:/]+/i
const agentScope = (name: string): string => /^agent:/i.test(name) ? name : `agent:${name}`
/** Refusals about who is asking, about what the owner had removed, or because the memory does not say who may read it; every other one is about the memory's state. */
const NOT_FOR_ASKER: ReadonlySet<RefuseReason> = new Set<RefuseReason>(['scope_not_permitted', 'not_a_reader', 'suppressed', 'other_agent', 'unreadable_gate_field'])

/** How many links deep a replacement chain is followed: enough to see the loops the rule looks for. */
const LINK_HOPS = 3

export interface ServingMethods {
  /** The request the serving rule is asked with, for a read with these options. Every read starts from it. */
  /** @internal */ _serveRequest(purpose: ServePurpose, options?: ServingOptions): ServeRequest

  /** For a request in `scope`: is a memory of this scope one of a store with `grant: false`, and outside the request? */
  /** @internal */ _withheldFrom(scope: string): (rowScope: string) => boolean

  /** Who is asking. An agent is named by the caller, by the instance, by an `agent:` scope in the request, or by its session's scope, in that order. */
  /** @internal */ _requester(options?: ServingOptions): Requester | undefined

  /** The personal scopes known to be the asker's: the named agent's, the named person's, and personal stores mounted here. */
  /** @internal */ _knownOwnScopes(requester?: Requester): string[]

  /** May this memory's text be shown to whoever is asking? Looks at who may read it, not at whether it is current. */
  mayRead(engram: Engram, options?: ServingOptions): boolean

  /** {@link mayRead} for many memories. */
  /** @internal */ _readable(options?: ServingOptions): (engram: Engram) => boolean

  /** `_applyResidualFilters`, then `_withoutReplaced`: the rows a search may return. */
  /** @internal */ _servedRows(rows: Engram[], options?: RecallOptions & { include_expired?: boolean }): Promise<Engram[]>

  /**
   * Leave out what a correction replaced and the side a confirmed
   * contradiction went against, when the memory that stands in its place can
   * be given to this asker. Looks further than `rows` for that memory.
   */
  /** @internal */ _withoutReplaced(rows: Engram[], options?: ServingOptions): Promise<Engram[]>

  /** What automatic loading needs to know besides the rows: see {@link LoadContext}. */
  /** @internal */ _loadContext(rows: readonly Engram[], options?: InjectOptions): LoadContext

  /** Contradictions somebody confirmed or resolved. A mere detection is a guess and hides nothing. */
  /** @internal */ _decidedTensions(): readonly TensionRecord[]

  /** For each memory in a decided contradiction, the memories on the other side. */
  /** @internal */ _tensionPartners(): Map<string, string[]>

  /** Which memories lose a decided contradiction, and to which, among the rows `find` knows. */
  /** @internal */ _lostContradictions(find: (id: string) => Engram | undefined, scope?: string): Map<string, string[]>
}

/** The requester the environment names, or nothing. */
export function requesterFromEnv(env: NodeJS.ProcessEnv = process.env): Requester | undefined {
  const principal = env.PLUR_AS?.trim()
  const agent = env.PLUR_AGENT?.trim()
  const roles = (env.PLUR_ROLES ?? '').split(',').map(r => r.trim()).filter(Boolean)
  if (!principal && !agent && roles.length === 0) return undefined
  return { ...(principal ? { principal } : {}), ...(agent ? { agent } : {}), ...(roles.length > 0 ? { roles } : {}) }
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
    const requester = this._requester(options)
    return {
      purpose,
      nowMs: this._now().getTime(),
      ...(requester ? { requester } : {}),
      context: {
        sharedAgents: (this.config.shared_agents ?? []).map(agentScope),
        ...(options?.scope ? { withheld: this._withheldFrom(options.scope) } : {}),
        ...(hidden ? { suppressed: (_scope, _hash, e) => hidden(e) } : {}),
      },
      ...(options?.scopes !== undefined ? { permittedScopes: options.scopes } : {}),
      options: { includeReplaced: options?.include_replaced === true, includeExpired: options?.include_expired === true },
    }
  },

  _withheldFrom(scope: string): (rowScope: string) => boolean {
    const closed = (this.config.stores ?? []).filter(s => s.grant === false).map(s => s.scope)
    return rowScope => closed.some(c => isScopeWithin(rowScope, c)) && !isScopeWithin(rowScope, scope)
  },

  _requester(options?: ServingOptions): Requester | undefined {
    const stated = options?.requester ?? this._defaultRequester
    // A caller that names a person, or nobody at all, is taken at its word; one that only names its agent acts for the configured identity.
    const named = options?.requester
    const identity = named && (named.principal || named.roles || !named.agent) ? undefined : this._configuredIdentity()
    const asked = stated?.agent ?? this._defaultRequester?.agent
      ?? AGENT_SCOPE.exec(options?.scope ?? '')?.[0] ?? AGENT_SCOPE.exec(this._sessionScopes.get(options?.session) ?? '')?.[0]
    if (!stated && !identity && !asked) return undefined
    const principal = stated?.principal ?? identity
    const ownScopes = [...(stated?.ownScopes ?? []), ...this._knownOwnScopes({ principal, ownScopes: stated?.ownScopes })]
    return {
      ...stated,
      ...(principal ? { principal } : {}),
      ...(asked ? { agent: agentScope(asked) } : {}),
      // Nobody said whom the agent acts for, so no person's memories are known to be somebody else's.
      ownScopes: principal || stated?.ownScopes ? ownScopes : ['user'],
    }
  },

  _knownOwnScopes(requester?: Requester): string[] {
    const { agent, principal, ownScopes } = requester ?? {}
    const person = [...(principal ? [/^(?:user|agent):/i.test(principal) ? principal : `user:${principal}`] : []), ...(ownScopes ?? []).filter(s => s !== 'user')]
    const mounted = (this.config.stores ?? []).filter(s => /^user:/i.test(s.scope))
    // One personal scope on a server is the account signed in to from here. Two
    // belong to two people, and a file can be anybody's: then only a name tells.
    const alone = (s: StoreEntry): boolean => mounted.every(o => o.url !== s.url || o.scope === s.scope) && (s.url !== undefined || person.length === 0)
    const own = mounted.filter(s => alone(s) || person.some(p => isScopeWithin(s.scope, p))).map(s => s.scope)
    return [...own, ...(agent ? [agent] : []), ...person]
  },

  mayRead(engram: Engram, options?: ServingOptions): boolean {
    try { return this._readable(options)(engram) } catch { return false }
  },

  _readable(options?: ServingOptions): (engram: Engram) => boolean {
    const decide = compileServe(this._serveRequest('get', { ...options, include_replaced: true, include_expired: true }))
    return engram => {
      const decision = decide(engram as ServableEngram)
      return decision.serve || !NOT_FOR_ASKER.has(decision.reason)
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

  _loadContext(rows: readonly Engram[], options?: InjectOptions): LoadContext {
    const request = this._serveRequest('automatic', { scope: options?.scope, requester: options?.requester, session: options?.dial_session ?? options?.session_id })
    const ownScopes = this._knownOwnScopes(request.requester)
    if (this._decidedTensions().length === 0) return { request, ownScopes }
    const byId = new Map(rows.map(e => [e.id, e]))
    return { request, ownScopes, lost: this._lostContradictions(id => byId.get(id), options?.scope) }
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
      const winner = picked ? (picked.has(r.engram_a) ? a : picked.has(r.engram_b) ? b : null) : contradictionWinner(a, b, scope)
      if (!winner) continue
      const loser = winner === a ? b : a
      out.set(loser.id, [...(out.get(loser.id) ?? []), winner.id])
    }
    return out
  },
}
