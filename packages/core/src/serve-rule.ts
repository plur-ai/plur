/**
 * The one rule for whether a memory may be given to whoever asks.
 *
 * A leaf module with no I/O, no clock and no state: the answer depends on the
 * memory and the request alone. Whatever depends on other rows (what replaced
 * what, what is suppressed, which agents are shared) arrives in `ServeContext`.
 * Date rules come from `validity.ts`; "now" comes from the request.
 *
 * What was asked for (scope filter, domain, minimum strength) is not decided
 * here: this module only says what may be served.
 * @module
 */
import type { Readers } from './readers.js'
import type { Engram } from './schemas/engram.js'
import { isScopeWithin, scopeAllowFilter } from './scope-util.js'
import { evaluationInstant, isExpired, isExpiredBeyondGrace, isNotYetValid } from './validity.js'

/** Why a memory is being read. */
export type ServePurpose = 'automatic' | 'search' | 'get' | 'export' | 'forensic'

export type RefuseReason =
  | 'scope_not_permitted' | 'not_a_reader' | 'forgotten' | 'suppressed'
  | 'awaiting_review' | 'replaced' | 'lost_contradiction'
  | 'outside_validity' | 'other_agent' | 'unreadable_gate_field'

export type ServeMark =
  | 'awaiting_review' | 'replaced' | 'lost_contradiction' | 'expired' | 'not_yet_valid' | 'forgotten'

/** One cell of the decision table. */
export type ServeAction = 'refuse' | 'allow' | 'mark'

/** Who is asking. Built by the surface from its own configuration, not from tool arguments. */
export interface Requester {
  /** Matched against `attribution.asserted_by` and `readers.principals`. */
  principal?: string
  roles?: readonly string[]
  /** The asking agent's own scope, e.g. `agent:miles`. Naming one turns personal-scope isolation on. */
  agent?: string
  /** Personal scopes that are this requester's own besides `agent`, `principal` and `user:<principal>`. */
  ownScopes?: readonly string[]
  /** The store owner at a terminal. */
  owner?: boolean
}

export type { Readers }

/** One suppressed content hash in one scope. */
export interface SuppressedHash { scope: string; hash: string }

/** Facts about other rows, gathered once per request by the caller. */
export interface ServeContext {
  /** True when this memory is suppressed in this scope, by its stored hash or by its text. Matching is the caller's. */
  suppressed?: (scope: string, contentHash: string | undefined, engram: ServableEngram) => boolean
  /** The same fact as data (exact scope, exact hash), which a storage backend can put in a query. */
  suppressedHashes?: readonly SuppressedHash[]
  /**
   * Replacements a memory's own row does not show: forward links from rows of
   * the primary store, and resolved contradictions. The caller builds it from
   * primary rows only; a pack or team-server row is not a source.
   */
  replacedBy?: (id: string) => { ids: readonly string[]; why: 'superseded' | 'tension' } | undefined
  /** Look a loaded row up by id, so the rule can tell whether a replacement can itself be served. */
  resolve?: (id: string) => ServableEngram | undefined
  /** Scopes of stores the owner closed to this request (`grant: false`). */
  withheld?: (scope: string) => boolean
  /** Agent scopes the owner opened to every agent. */
  sharedAgents?: readonly string[]
}

export interface ServeRequest {
  purpose: ServePurpose
  /** The evaluation instant, epoch ms. */
  nowMs: number
  /** Absent: nobody is named. Personal scopes stay open; restricted memories stay closed. */
  requester?: Requester
  /** Absent: any scope. Empty: nothing. Membership is exact, and the list is never widened. */
  permittedScopes?: readonly string[]
  context?: ServeContext
  options?: {
    /** Search and get only. */
    includeReplaced?: boolean
    /** Search and get only. */
    includeExpired?: boolean
    /** Forensic only, and only for `requester.owner`. */
    includeForgotten?: boolean
    /** Automatic loading only: days an expired memory is still loaded, marked. */
    softExpiryGraceDays?: number
  }
}

export type ServeDecision =
  | { serve: true; marks: readonly ServeMark[] }
  | { serve: false; reason: RefuseReason; replacedBy?: readonly string[] }

/** The fields of a memory the rule reads. */
export type ServableEngram =
  Pick<Engram, 'id' | 'scope' | 'status' | 'temporal' | 'relations' | 'attribution'>
  & { commitment?: string; readers?: Readers; content_hash?: string }

const row = (automatic: ServeAction, search: ServeAction, get: ServeAction, exported: ServeAction, forensic: ServeAction) =>
  Object.freeze({ automatic, search, get, export: exported, forensic })

/**
 * The decision table: for each reason and purpose, what happens to a memory
 * that fails that reason. Rows are in evaluation order; the first refusal wins
 * and marks accumulate. Request options turn some refusals into marks:
 * `includeForgotten` (forensic, owner), `includeReplaced` and `includeExpired`
 * (search and get), `softExpiryGraceDays` (automatic). No option lifts the
 * first four rows or the last, and a forgotten memory is never served to an
 * agent: its forensic cell lifts for the owner alone, with `includeForgotten`.
 */
export const SERVE_TABLE: Readonly<Record<RefuseReason, Readonly<Record<ServePurpose, ServeAction>>>> = Object.freeze({
  scope_not_permitted:   row('refuse', 'refuse', 'refuse', 'refuse', 'refuse'),
  not_a_reader:          row('refuse', 'refuse', 'refuse', 'refuse', 'refuse'),
  suppressed:            row('refuse', 'refuse', 'refuse', 'refuse', 'refuse'),
  other_agent:           row('refuse', 'refuse', 'refuse', 'refuse', 'refuse'),
  forgotten:             row('refuse', 'refuse', 'refuse', 'refuse', 'refuse'),
  awaiting_review:       row('refuse', 'mark',   'mark',   'refuse', 'mark'),
  replaced:              row('refuse', 'refuse', 'refuse', 'refuse', 'mark'),
  lost_contradiction:    row('refuse', 'refuse', 'refuse', 'refuse', 'mark'),
  outside_validity:      row('refuse', 'refuse', 'refuse', 'refuse', 'mark'),
  unreadable_gate_field: row('refuse', 'refuse', 'refuse', 'refuse', 'refuse'),
})

const REASONS = Object.keys(SERVE_TABLE) as RefuseReason[]
const DAY_MS = 86_400_000
const STATUSES: readonly unknown[] = ['active', 'dormant', 'retired', 'candidate']
const COMMITMENTS: readonly unknown[] = ['exploring', 'leaning', 'decided', 'locked', 'draft']
const UNIDENTIFIED = 'unidentified'
/** An `agent:` or `user:` scope. The prefix is compared without regard to case, like the shared-scope test. */
const PERSONAL_OWNED = /^(?:agent|user):/i

const ALLOW: ServeDecision = Object.freeze({ serve: true as const, marks: Object.freeze([]) as readonly ServeMark[] })
const REFUSED = Object.freeze(Object.fromEntries(
  REASONS.map(reason => [reason, Object.freeze({ serve: false as const, reason })]),
)) as Readonly<Record<RefuseReason, ServeDecision>>
const UNREADABLE = REFUSED.unreadable_gate_field

const isString = (v: unknown): v is string => typeof v === 'string'
const isStringList = (v: unknown): v is readonly string[] => Array.isArray(v) && v.every(isString)
/** No value: the field is not there, or holds an explicit null. */
const absent = (v: unknown): v is null | undefined => v === undefined || v === null

/**
 * The readers of a memory, or `null` when the field cannot be read. Only a
 * missing field means "everyone in the scope": a null, a wrong shape, an
 * unknown mode or a list that is not text is unreadable, because the absence
 * of this field is its most permissive value.
 */
function readReaders(value: unknown): Readers | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const r = value as { mode?: unknown; principals?: unknown; roles?: unknown }
  if (r.mode !== 'author' && r.mode !== 'named' && r.mode !== 'scope') return null
  if (r.principals !== undefined && !isStringList(r.principals)) return null
  if (r.roles !== undefined && !isStringList(r.roles)) return null
  return value as Readers
}

/** The identified author of a memory, or nothing. `unidentified` names nobody. */
function authorOf(e: ServableEngram): string | undefined {
  const by: unknown = e.attribution?.asserted_by
  return isString(by) && by !== '' && by !== UNIDENTIFIED ? by : undefined
}

/** A memory's own replacement links: a list, `undefined` for none, `null` when unreadable. */
function ownLinks(relations: unknown): readonly string[] | undefined | null {
  if (absent(relations)) return undefined
  if (typeof relations !== 'object' || Array.isArray(relations)) return null
  const links: unknown = (relations as { superseded_by?: unknown }).superseded_by
  if (absent(links)) return undefined
  return isStringList(links) ? links : null
}

/** A validity bound that is set. An empty string is no bound, as in validity.ts. */
const isSet = (bound: unknown): boolean => !absent(bound) && bound !== ''

type Temporal = ServableEngram['temporal']

/** Everything about a request that does not depend on the memory. */
interface Plan {
  purpose: ServePurpose
  nowMs: number
  /** The table cell for each reason, after the request's options. */
  act: Readonly<Record<RefuseReason, ServeAction>>
  /** Soft-expiry grace in days; `null` when expiry is hard. */
  graceDays: number | null
  principal: string | undefined
  roles: readonly string[]
  /** Personal scopes that are the requester's own; `null` when no agent is named. */
  own: readonly string[] | null
}

/**
 * Read the request once. Throws on a time that is not a finite number or a
 * purpose the table does not have: answering as if the request were valid
 * would serve memories nobody decided to serve.
 */
function planFor(req: ServeRequest): Plan {
  const purpose = req.purpose
  if (!Object.prototype.hasOwnProperty.call(SERVE_TABLE.forgotten, purpose)) {
    throw new TypeError(`Unknown serve purpose: "${String(purpose)}"`)
  }
  const nowMs = req.nowMs
  if (typeof nowMs !== 'number' || !Number.isFinite(nowMs)) {
    throw new RangeError(`Serve request needs a finite nowMs, got ${String(nowMs)}`)
  }
  const options = req.options
  const requester = req.requester
  const explicit = purpose === 'search' || purpose === 'get'
  const act = {} as Record<RefuseReason, ServeAction>
  for (const reason of REASONS) {
    let cell = SERVE_TABLE[reason][purpose]
    if (cell === 'refuse') {
      if (reason === 'forgotten') {
        if (purpose === 'forensic' && requester?.owner === true && options?.includeForgotten === true) cell = 'mark'
      } else if (reason === 'replaced' || reason === 'lost_contradiction') {
        if (explicit && options?.includeReplaced === true) cell = 'mark'
      } else if (reason === 'outside_validity') {
        if (explicit && options?.includeExpired === true) cell = 'mark'
      }
    }
    act[reason] = cell
  }
  const grace = options?.softExpiryGraceDays
  const graceDays = purpose === 'automatic' && typeof grace === 'number' && grace > 0 ? grace : null

  const named = requester?.principal
  const principal = isString(named) && named !== '' && named !== UNIDENTIFIED ? named : undefined
  const stated = requester?.roles
  const roles = isStringList(stated) ? stated : []
  let own: string[] | null = null
  const agent = requester?.agent
  if (isString(agent) && agent !== '') {
    own = [agent]
    for (const shared of req.context?.sharedAgents ?? []) own.push(shared)
    if (principal !== undefined) {
      own.push(principal)
      if (!PERSONAL_OWNED.test(principal)) own.push(`user:${principal}`)
    }
    for (const scope of requester?.ownScopes ?? []) own.push(scope)
  }
  return { purpose, nowMs, act, graceDays, principal, roles, own }
}

/**
 * Compile a request into a function for hot paths. Everything that depends on
 * the request alone is worked out here, once.
 *
 * The compiled function applies the gates in table order: permitted scope,
 * readers, suppression, another agent's or person's scope, forgotten, waiting
 * for review, replaced or lost a contradiction, valid dates. The first refusal
 * wins; marks accumulate. A gating field that is present but cannot be read
 * refuses at its own gate, under every purpose.
 *
 * A replaced memory is hidden only when a replacement can itself be served to
 * this asker; otherwise it stays, unmarked. A locked memory is not hidden by a
 * contradiction it lost. Once the request names an agent, other agents'
 * `agent:` scopes and other people's `user:` scopes are closed to it.
 *
 * A memory with nothing to mark gets one shared frozen answer, and the date
 * rules are not called for a memory with no validity window.
 */
export function compileServe(req: ServeRequest): (e: ServableEngram) => ServeDecision {
  const plan = planFor(req)
  const { act, nowMs, graceDays, principal, own } = plan
  const ctx = req.context
  const permitted = req.permittedScopes === undefined ? null : scopeAllowFilter(req.permittedScopes)
  const roles = plan.roles.length > 0 ? new Set(plan.roles) : null

  const suppressedFn = ctx?.suppressed ?? null
  let suppressedIn: Map<string, Set<string>> | null = null
  if (ctx?.suppressedHashes?.length) {
    suppressedIn = new Map()
    for (const s of ctx.suppressedHashes) {
      const hashes = suppressedIn.get(s.scope)
      if (hashes) hashes.add(s.hash)
      else suppressedIn.set(s.scope, new Set([s.hash]))
    }
  }
  const replacedBy = ctx?.replacedBy ?? null
  const resolve = ctx?.resolve ?? null

  /** The cell for a reason; when judging a replacement, a mark counts as a refusal. */
  const cell = (reason: RefuseReason, asReplacement: boolean): ServeAction =>
    asReplacement && act[reason] === 'mark' ? 'refuse' : act[reason]

  /** Does following replacement links from `start` lead back to `target`? */
  const leadsBack = (start: string, target: string): boolean => {
    const seen = new Set<string>()
    const stack = [start]
    while (stack.length > 0) {
      const id = stack.pop()!
      if (id === target) return true
      if (seen.has(id)) continue
      seen.add(id)
      const links = ownLinks(resolve?.(id)?.relations)
      if (links) for (const next of links) stack.push(next)
      const told = replacedBy?.(id)
      if (told) for (const next of told.ids) stack.push(next)
    }
    return false
  }

  /**
   * The replacements of `e` that count: loaded, servable to this asker with
   * nothing else refusing or marking them (the replaced gate aside), and not
   * part of a loop back to `e`.
   */
  const counting = (e: ServableEngram, ids: readonly string[], into: string[]): void => {
    for (const id of ids) {
      if (id === e.id || into.includes(id)) continue
      const replacement = resolve?.(id)
      if (!replacement || !run(replacement, true).serve) continue
      if (leadsBack(id, e.id)) continue
      into.push(id)
    }
  }

  const run = (e: ServableEngram, asReplacement: boolean): ServeDecision => {
    let marks: ServeMark[] | null = null

    // 1. Scope the asker is permitted.
    const scope: unknown = e.scope
    if (!isString(scope)) return UNREADABLE
    if (permitted !== null && act.scope_not_permitted !== 'allow' && !permitted(scope)) return REFUSED.scope_not_permitted
    if (ctx?.withheld?.(scope)) return REFUSED.scope_not_permitted

    // 2. Readers inside the scope.
    const stated: unknown = e.readers
    if (stated !== undefined) {
      const readers = readReaders(stated)
      if (readers === null) return UNREADABLE
      if (readers.mode !== 'scope' && act.not_a_reader !== 'allow') {
        let reads = false
        if (readers.mode === 'author') {
          reads = principal !== undefined && authorOf(e) === principal
        } else {
          if (principal !== undefined && readers.principals !== undefined) reads = readers.principals.includes(principal)
          if (!reads && roles !== null && readers.roles !== undefined) {
            for (const role of readers.roles) if (roles.has(role)) { reads = true; break }
          }
        }
        if (!reads) return REFUSED.not_a_reader
      }
    }

    // 3. Suppressed content.
    const hash: unknown = e.content_hash
    if (!absent(hash) && !isString(hash)) return UNREADABLE
    if (act.suppressed !== 'allow') {
      const h = isString(hash) ? hash : undefined
      if (suppressedFn !== null && suppressedFn(scope, h, e)) return REFUSED.suppressed
      if (suppressedIn !== null && h !== undefined && suppressedIn.get(scope)?.has(h)) return REFUSED.suppressed
    }

    // 4. Another agent's or another person's scope, once the request names an agent.
    if (own !== null && act.other_agent !== 'allow' && PERSONAL_OWNED.test(scope)) {
      let mine = false
      for (const root of own) if (isScopeWithin(scope, root)) { mine = true; break }
      if (!mine) return REFUSED.other_agent
    }

    // 5. Forgotten: only an active memory is live.
    const status: unknown = e.status
    if (status !== 'active') {
      if (!STATUSES.includes(status)) return UNREADABLE
      const a = cell('forgotten', asReplacement)
      if (a === 'refuse') return REFUSED.forgotten
      if (a === 'mark') (marks ??= []).push('forgotten')
    }

    // 6. Waiting for review.
    const commitment: unknown = e.commitment
    if (!absent(commitment)) {
      if (!COMMITMENTS.includes(commitment)) return UNREADABLE
      if (commitment === 'draft') {
        const a = cell('awaiting_review', asReplacement)
        if (a === 'refuse') return REFUSED.awaiting_review
        if (a === 'mark') (marks ??= []).push('awaiting_review')
      }
    }

    // 7. Replaced, or lost a contradiction. A replacement is not judged on being replaced itself.
    const links = ownLinks(e.relations)
    if (links === null) return UNREADABLE
    if (!asReplacement) {
      const told = replacedBy === null ? undefined : replacedBy(e.id)
      if ((links !== undefined && links.length > 0) || told !== undefined) {
        const superseders: string[] = []
        if (links !== undefined) counting(e, links, superseders)
        if (told !== undefined && told.why === 'superseded') counting(e, told.ids, superseders)
        if (superseders.length > 0 && act.replaced !== 'allow') {
          if (act.replaced === 'refuse') return { serve: false, reason: 'replaced', replacedBy: superseders }
          ;(marks ??= []).push('replaced')
        }
        // A locked memory does not lose a contradiction.
        if (told !== undefined && told.why === 'tension' && commitment !== 'locked' && act.lost_contradiction !== 'allow') {
          const winners: string[] = []
          counting(e, told.ids, winners)
          if (winners.length > 0) {
            if (act.lost_contradiction === 'refuse') return { serve: false, reason: 'lost_contradiction', replacedBy: winners }
            ;(marks ??= []).push('lost_contradiction')
          }
        }
      }
    }

    // 8. Valid dates. No window, no date parsing.
    const temporal: unknown = e.temporal
    // An unreadable date counts as no bound, as in validity.ts, so it hides
    // nothing. Only a bound that reads applies.
    if (!absent(temporal) && typeof temporal === 'object' && !Array.isArray(temporal)) {
      const t = temporal as NonNullable<Temporal>
      const from: unknown = t.valid_from
      const until: unknown = t.valid_until
      const hasFrom = isSet(from) && isString(from)
      const hasUntil = isSet(until) && isString(until)
      if (hasFrom || hasUntil) {
        const early = hasFrom && isNotYetValid(t, nowMs)
        const late = hasUntil && isExpired(t, nowMs)
        if (early || late) {
          let a = cell('outside_validity', asReplacement)
          if (a === 'refuse' && !early && graceDays !== null && !isExpiredBeyondGrace(t, nowMs, graceDays)) a = 'mark'
          if (a === 'refuse') return REFUSED.outside_validity
          if (a === 'mark') {
            if (early) (marks ??= []).push('not_yet_valid')
            if (late) (marks ??= []).push('expired')
          }
        }
      }
    }

    return marks === null ? ALLOW : { serve: true, marks }
  }

  return e => run(e, false)
}

/**
 * May this memory be given to this asker? Pure: the same memory and request
 * give the same answer, and the system clock is never read. See `compileServe`
 * for the order of the gates; use it instead when deciding for many memories.
 */
export function decideServe(e: ServableEngram, req: ServeRequest): ServeDecision {
  return compileServe(req)(e)
}

/** A request that also knows the rows around a memory: what replaced it, and what it lost to. */
export function withReplacements(
  request: ServeRequest,
  resolve: (id: string) => Engram | undefined,
  told: ReadonlyMap<string, readonly string[]>,
  lost: ReadonlyMap<string, readonly string[]> | undefined,
): ServeRequest {
  const replacedBy: ServeContext['replacedBy'] = id => {
    const ids = told.get(id)
    if (ids) return { ids, why: 'superseded' }
    const winners = lost?.get(id)
    return winners && { ids: winners, why: 'tension' }
  }
  return { ...request, context: { ...request.context, resolve: id => resolve(id) as ServableEngram | undefined, replacedBy } }
}

/**
 * A request as a plain struct a storage backend can compile into its query.
 * A backend honours a key by keeping exactly the rows described; core still
 * runs `compileServe` on what comes back, so the struct only makes limits
 * accurate, it is not what keeps a memory from being served.
 */
export interface ServePredicate {
  /**
   * Reasons this struct cannot express for this request, in table order. A
   * backend that honours every key has applied every other reason in full.
   */
  afterQuery: readonly RefuseReason[]
  /** Keep rows whose `unreadable` column is false. */
  excludeUnreadable: true
  /** Keep rows with this status; `null` keeps every status. */
  status: 'active' | null
  /** Keep rows whose scope is in this list, exactly; `null` keeps every scope, an empty list keeps none. */
  scopes: readonly string[] | null
  /** Drop rows whose commitment is `draft`. */
  excludeDraft: boolean
  /**
   * Keep rows where `valid_from_ms` is null or `<= validAtMs`, and
   * `valid_until_ms` is null or `>= validAtMs - graceMs`; `null` keeps every row.
   */
  validAtMs: number | null
  graceMs: number
  /**
   * Keep rows whose `readers_mode` is null or `scope`; `author` rows whose
   * `author` equals `principal`; `named` rows whose `readers_keys` share a key
   * with `keys`. `null` keeps every row.
   */
  reader: { principal: string | null; keys: readonly string[] } | null
  /**
   * Keep an `agent:` or `user:` scope (prefix compared without regard to case)
   * only when it is one of `own` or below one, by `:` or `/`. `null` keeps every row.
   */
  agent: { own: readonly string[] } | null
  /** Drop rows whose scope and `content_hash` both equal an entry. */
  suppressedHashes: readonly SuppressedHash[]
}

/**
 * The storage-side form of a request, derived from the same table as
 * `compileServe`. Replacement stays out of it, because whether a memory is
 * hidden depends on whether its replacement can be served; so does a
 * suppression given only as a function.
 */
export function servePredicate(req: ServeRequest): ServePredicate {
  const plan = planFor(req)
  const { act } = plan
  const ctx = req.context
  const afterQuery = REASONS.filter(reason =>
    ((reason === 'replaced' || reason === 'lost_contradiction') && act[reason] === 'refuse')
    || (reason === 'suppressed' && act.suppressed !== 'allow' && ctx?.suppressed !== undefined))
  const keys: string[] = []
  if (plan.principal !== undefined) keys.push(`p:${plan.principal}`)
  for (const role of plan.roles) keys.push(`r:${role}`)
  return {
    afterQuery,
    excludeUnreadable: true,
    status: act.forgotten === 'refuse' ? 'active' : null,
    scopes: act.scope_not_permitted === 'allow' || req.permittedScopes === undefined ? null : [...req.permittedScopes],
    excludeDraft: act.awaiting_review === 'refuse',
    validAtMs: act.outside_validity === 'refuse' ? plan.nowMs : null,
    graceMs: act.outside_validity === 'refuse' && plan.graceDays !== null ? plan.graceDays * DAY_MS : 0,
    reader: act.not_a_reader === 'allow' ? null : { principal: plan.principal ?? null, keys },
    agent: plan.own === null || act.other_agent === 'allow' ? null : { own: plan.own },
    suppressedHashes: act.suppressed === 'allow' ? [] : [...(ctx?.suppressedHashes ?? [])],
  }
}

/** The gating values of one memory, as a storage backend would index them. */
export interface ServeColumns {
  scope: string | null
  status: string | null
  commitment: string | null
  content_hash: string | null
  /** The identified author; null when there is none or it is `unidentified`. */
  author: string | null
  /** First instant the memory is valid, epoch ms; null when it has no start. */
  valid_from_ms: number | null
  /** Last instant the memory is valid, epoch ms; null when it has no end. */
  valid_until_ms: number | null
  /** Null when the memory has no `readers`. */
  readers_mode: Readers['mode'] | null
  /** For `named` readers: `p:<principal>` and `r:<role>` entries. Empty otherwise. */
  readers_keys: readonly string[]
  /** A gating field is present but unreadable. */
  unreadable: boolean
}

/** Last instant a bound includes, by validity.ts; null when validity.ts rejects it. */
function closesAtMs(bound: string): number | null {
  try {
    return evaluationInstant(bound)
  } catch {
    return null
  }
}

/**
 * First instant a bound includes. validity.ts opens a whole day at its start
 * and an instant at itself, so the answer is one of two candidates, and its
 * own `isNotYetValid` picks which.
 */
function opensAtMs(bound: string): number | null {
  const closes = closesAtMs(bound)
  if (closes === null) return null
  const t = { valid_from: bound } as NonNullable<Temporal>
  for (const opens of [closes, closes - (DAY_MS - 1)]) {
    if (isNotYetValid(t, opens - 1) && !isNotYetValid(t, opens)) return opens
  }
  return null
}

/**
 * The values `servePredicate` filters on, computed with the same field
 * readers and the same date rules as `compileServe`, so a backend does not
 * re-implement either. `unreadable` is true for exactly the memories the rule
 * refuses as unreadable when no earlier gate refuses them first.
 */
export function serveColumns(e: ServableEngram): ServeColumns {
  let unreadable = false
  const scope: unknown = e.scope
  if (!isString(scope)) unreadable = true
  const status: unknown = e.status
  if (!STATUSES.includes(status)) unreadable = true
  const commitment: unknown = e.commitment
  if (!absent(commitment) && !COMMITMENTS.includes(commitment)) unreadable = true
  const hash: unknown = e.content_hash
  if (!absent(hash) && !isString(hash)) unreadable = true
  if (ownLinks(e.relations) === null) unreadable = true

  let mode: Readers['mode'] | null = null
  const keys: string[] = []
  const stated: unknown = e.readers
  if (stated !== undefined) {
    const readers = readReaders(stated)
    if (readers === null) unreadable = true
    else {
      mode = readers.mode
      if (mode === 'named') {
        for (const p of readers.principals ?? []) keys.push(`p:${p}`)
        for (const r of readers.roles ?? []) keys.push(`r:${r}`)
      }
    }
  }

  let fromMs: number | null = null
  let untilMs: number | null = null
  const temporal: unknown = e.temporal
  if (!absent(temporal)) {
    // An unreadable date counts as no bound, as in the rule above.
    if (typeof temporal === 'object' && !Array.isArray(temporal)) {
      const from: unknown = (temporal as { valid_from?: unknown }).valid_from
      const until: unknown = (temporal as { valid_until?: unknown }).valid_until
      if (isSet(from) && isString(from)) fromMs = opensAtMs(from)
      if (isSet(until) && isString(until)) untilMs = closesAtMs(until)
    }
  }

  return {
    scope: isString(scope) ? scope : null,
    status: isString(status) && STATUSES.includes(status) ? status : null,
    commitment: isString(commitment) && COMMITMENTS.includes(commitment) ? commitment : null,
    content_hash: isString(hash) ? hash : null,
    author: authorOf(e) ?? null,
    valid_from_ms: fromMs,
    valid_until_ms: untilMs,
    readers_mode: mode,
    readers_keys: keys,
    unreadable,
  }
}
