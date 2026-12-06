/**
 * The extensions around one search or injection.
 *
 * Extensions name memories by id and never hand one over: every row served
 * comes from core's own list, and the serving rule is asked again about each
 * one after the last extension has answered.
 */
import type { Plur } from '../index.js'
import type { RankingInfo } from '../hybrid-search.js'
import { embedderStatus } from '../embeddings.js'
import { scoresInOrder } from '../feedback-order.js'
import { generateInjectionId } from '../history.js'
import { getPackMetadata, isInjectVisible, primaryReplacements } from '../inject.js'
import { buildInjectionQuery } from '../inject-unified.js'
import type { ExtensionContextBlock, HookOperation, ServePlan } from '../extensions/runner.js'
import type { ExtensionsResult, HookName, ServedItem, ServeOperation } from '../extensions/types.js'
import type { Engram } from '../schemas/engram.js'
import { compileServe, type ServableEngram } from '../serve-rule.js'
import type { InjectOptions, RecallOptions } from '../types.js'

/** The hooks that take part in a search or an injection. */
export const SERVE_HOOKS: readonly HookName[] = ['beforeServe', 'rank', 'filterServed', 'afterServe']

/**
 * Set on the options of a read PLUR makes for itself (a duplicate check, a
 * lookup before a forget): nothing is served, so no extension runs. A symbol
 * kept out of the package's exports, so no caller's arguments can carry it.
 */
export const OWN_READ: unique symbol = Symbol('plur.ownRead')

type Candidate = ServedItem & { engram: Engram }

const within = (domain: unknown, root: string): boolean =>
  typeof domain === 'string' && (domain === root || domain.startsWith(`${root}.`) || domain.startsWith(`${root}/`))

/** One search as it is to be run. */
export interface SearchCall<O> {
  /** The text to search this machine with. */
  query: string
  options: O | undefined
  limit: number
}

export class ServePass {
  readonly injectionId = generateInjectionId()
  /** The score each candidate of an injection was chosen by. */
  readonly scores = new Map<string, number>()

  constructor(
    private readonly plur: Plur,
    private readonly op: HookOperation,
    readonly plan: ServePlan,
    private readonly operation: ServeOperation,
    private readonly task: string,
    /** Which of the later hooks any extension has. */
    readonly has: { rank: boolean; filter: boolean; after: boolean },
    private readonly sessionId?: string,
  ) {}

  /** The local search text: an extension's query and phrasings, or the caller's own. Team servers are sent the caller's. */
  searchText(query: string): string {
    return this.plan.expansions.length ? buildInjectionQuery(this.plan.query ?? query, this.plan.expansions) : this.plan.query ?? query
  }

  /** The caller's options, narrowed to the scopes extensions left. */
  narrowed<O extends { scopes?: string[] }>(options: O | undefined): O | undefined {
    return this.plan.scopes === undefined ? options : { ...options, scopes: [...this.plan.scopes] } as O
  }

  /** Do the extensions' domains and kinds let this memory through? */
  matches(e: Pick<Engram, 'domain' | 'type'>): boolean {
    const { domains, kinds } = this.plan.criteria
    return (!domains || domains.some(d => within(e.domain, d))) && (!kinds || kinds.includes(e.type))
  }

  /** Could extensions move or remove a match? Then a search looks further than its limit, so there is something behind what they take out. */
  get wide(): boolean {
    return this.has.rank || this.has.filter || Object.keys(this.plan.criteria).length > 0
  }

  /** False when the meaning model found this memory further away than extensions allow. */
  closeEnough(id: string, closeness?: ReadonlyMap<string, number>): boolean {
    const c = closeness?.get(id)
    return this.plan.criteria.minCloseness === undefined || c === undefined || c >= this.plan.criteria.minCloseness
  }

  async rank(order: ReadonlyArray<{ id: string; score: number }>): Promise<Array<{ id: string; score: number }>> {
    return await this.op.rank(order)
  }

  /**
   * The memories extensions asked for by id that this call may be given: each
   * passes the rule for automatic loading, the caller's scopes as narrowed and
   * everything else the caller asked for. So a forgotten, held, replaced or
   * expired memory, or one of another scope, is never added this way.
   */
  async included(options: RecallOptions | InjectOptions | undefined, already: ReadonlySet<string>): Promise<Engram[]> {
    const ids = (this.plan.include ?? []).map(i => i.id).filter(id => !already.has(id))
    if (ids.length === 0) return []
    const { plur } = this
    const found = new Map<string, Engram>()
    for (const row of await plur._rowsByIds(ids)) if (ids.includes(row.id) && !found.has(row.id)) found.set(row.id, row)
    // What replaces them: their own links, and links only the replacing row carries.
    const others = new Map<string, Engram>()
    let told: Map<string, string[]> | undefined
    if (plur._primaryQueryAdapter() && !plur._remoteOnly) {
      const links = [...found.values()].flatMap(e => e.relations?.superseded_by ?? [])
      for (const row of await plur._rowsByIds(links)) others.set(row.id, row)
    } else {
      const corpus = await plur._readCorpus()
      for (const row of corpus) others.set(row.id, row)
      told = primaryReplacements(corpus)
    }
    const decide = compileServe({
      purpose: 'automatic',
      nowMs: plur._now().getTime(),
      ...(this.plan.scopes !== undefined ? { permittedScopes: this.plan.scopes } : {}),
      context: {
        resolve: id => (others.get(id) ?? found.get(id)) as ServableEngram | undefined,
        replacedBy: id => { const by = told?.get(id); return by ? { ids: by, why: 'superseded' } : undefined },
      },
    })
    let rows = ids.flatMap(id => found.get(id) ?? []).filter(e => decide(e as ServableEngram).serve && this.matches(e))
    if (this.operation === 'recall') return plur._filterRemoteRows(rows, this.narrowed(options as RecallOptions))
    const onRequest = new Set(plur._loadInstalledPacks().filter(p => getPackMetadata(p.manifest).injection_policy === 'on_request').map(p => p.manifest.name))
    rows = rows.filter(e => isInjectVisible(e.scope, options?.scope, plur._grantedScopes()) && !onRequest.has((e as { _pack?: string })._pack ?? ''))
    return (options as InjectOptions | undefined)?.include_pinned === false ? rows.filter(e => e.pinned !== true) : rows
  }

  /** Ask `filterServed`. Returns the ids that stay. */
  async keep(items: readonly ServedItem[]): Promise<Set<string>> {
    return new Set((await this.op.filterServed(items)).map(i => i.id))
  }

  noteIncluded(served: ReadonlySet<string>): void {
    if (this.plan.include) this.op.noteIncluded(this.plan.include, served)
  }

  noteContextDropped(extensions: readonly string[]): void {
    for (const name of extensions) this.op.noteContextDropped(name, 'its text did not fit the share of the injection budget extensions have, and was left out')
  }

  /** `mode` is the search's own report; an empty map counts only while the model works. */
  private embedderRan(closeness: ReadonlyMap<string, number> | undefined, mode?: string): boolean {
    if (closeness?.size) return true
    return (mode === undefined ? closeness !== undefined : mode === 'hybrid') && embedderStatus().available
  }

  async afterServe(items: readonly ServedItem[], closeness: ReadonlyMap<string, number> | undefined, mode?: string): Promise<ExtensionContextBlock[]> {
    return await this.op.afterServe({ operation: this.operation, task: this.task, items, injectionId: this.injectionId, embedder: this.embedderRan(closeness, mode) })
  }

  /** The labels extensions gave to what is served, by memory id. */
  get labels(): ReturnType<HookOperation['servedLabels']> { return this.op.servedLabels() }

  /** What extensions returned; also writes what they did to the session's record. */
  done(): ExtensionsResult | undefined {
    this.plur._recordExtensionActivity(this.op.takeActivity(), this.sessionId)
    return this.op.result()
  }

  /** The steps between a ranked list and what a search answers. */
  async finishRecall(ranked: readonly Engram[], info: RankingInfo | undefined, options: RecallOptions | undefined, limit: number, mode?: string): Promise<Engram[]> {
    const cap = Math.max(0, Math.min(limit, this.plan.limit ?? limit))
    const item = (engram: Engram, score: number): Candidate => {
      const closeness = info?.closeness?.get(engram.id)
      return { id: engram.id, statement: engram.statement, kind: engram.type, score, ...(closeness !== undefined ? { closeness } : {}), engram }
    }
    const scores = scoresInOrder(ranked.map(e => e.id), info?.scores)
    // A search may find a memory waiting for review, marked as such. Only the
    // caller's own search may: not one an extension reworded, and not one
    // that looked past the limit for the extensions' sake.
    const reworded = this.plan.query !== undefined || this.plan.expansions.length > 0
    const pool = ranked.map((e, i) => item(e, scores[i])).filter((c, i) =>
      this.matches(c.engram) && this.closeEnough(c.id, info?.closeness)
      && (c.engram.commitment !== 'draft' || (!reworded && i < limit)))
    let list = await this.op.rank(pool)
    // Memories asked for by id have the first places of the limit reserved, after the matches they stand beside.
    const natural = new Set(list.slice(0, cap).map(c => c.id))
    const extra = (await this.included(options, natural)).slice(0, cap)
    const asked = new Set(extra.map(e => e.id))
    const low = list.length ? Math.min(...list.map(c => c.score)) : 0
    list = [...list.filter(c => !asked.has(c.id)).slice(0, cap - extra.length), ...extra.map(e => item(e, low))]
    const kept = await this.keep(list)
    // The rule decides last, on core's own rows.
    const allowed = new Set(this.plur._filterRemoteRows(list.map(c => c.engram), this.narrowed(options)).map(e => e.id))
    list = list.filter(c => kept.has(c.id) && allowed.has(c.id))
    this.noteIncluded(new Set(list.filter(c => asked.has(c.id)).map(c => c.id)))
    const context = await this.afterServe(list.map(({ engram: _engram, ...shown }) => shown), info?.closeness, mode)
    this.op.returnContext([...this.plan.context, ...context])
    return list.map(c => c.engram)
  }
}
