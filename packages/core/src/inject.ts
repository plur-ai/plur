import type { Engram } from './schemas/engram.js'
import type { PackManifest } from './schemas/pack.js'
import { parseNamespacedId } from './engrams.js'
import { classifyPolarity } from './polarity.js'
import { computeConfidence } from './confidence.js'
import { isScopeWithin, makeVisibilityPredicate } from './scope-util.js'
import { collapseLineTerminators } from './sanitize.js'
import { compileServe, withReplacements, type ServableEngram, type ServeDecision, type ServeRequest } from './serve-rule.js'
import { isExpired } from './validity.js'
import { readersText } from './readers.js'

/**
 * Recall/inject asymmetry, deliberate: an explicit `scope=global` INJECT returns
 * only `global`-scoped engrams (targeted injection), while an explicit
 * `scope=global` RECALL returns all personal-family engrams, and a project-scope
 * inject filter passes all personal-family scopes. A change that makes global
 * inject a personal-family catch-all MUST rename this constant. See the
 * D1-ASYMMETRY tests.
 */
export const INJECT_GLOBAL_IS_TARGETED = true

export interface InjectionContext {
  prompt: string
  scope?: string
  /**
   * Mounted-scope visibility grants: scopes from `config.yaml`
   * `stores:` entries. Engrams in these scopes pass the `scope` visibility
   * filter like the personal family. Visibility-only — never an
   * authorization widening; see `makeVisibilityPredicate` in scope-util.ts.
   */
  grantedScopes?: readonly string[]
  session_id?: string
  /**
   * Budget for the WHOLE injection — directives + constraints + consider +
   * spread. Default: 8000 (~10% of 80K context).
   */
  maxTokens?: number
  minRelevance?: number   // Default: 0.3
  /**
   * The user's own task, when `prompt` also carries appended session context
   * (stored task, branch, recent turns). The INJ-1 check of which words the
   * task names reads this; retrieval reads `prompt`.
   */
  intentPrompt?: string
}

export type ScoredEngram = Engram & {
  keyword_match: number
  raw_score: number
  score: number
}

export type AgentEngram = Omit<ScoredEngram, 'associations'>
export type WireEngram = Omit<AgentEngram, 'keyword_match' | 'raw_score' | 'score'> & {
  confidence_score: number
}

/** Injection layer for progressive disclosure */
export type InjectionLayer = 1 | 2 | 3

export interface InternalInjectionResult {
  directives: WireEngram[]
  constraints: WireEngram[]
  consider: WireEngram[]
  /** Estimated tokens per bucket; `directives + consider` ≤ `maxTokens`. */
  tokens_used: { directives: number; consider: number }
  /**
   * Association edges dropped during spreading activation, by reason.
   * `dropped_unresolvable`: target id not found in local engramMap (remote-only
   * or deleted engram). `dropped_retired`: target found but status !== 'active'.
   * Absent when both counts are zero.
   */
  spread_drops?: { dropped_unresolvable: number; dropped_retired: number }
  /**
   * Pinned engrams that were NOT delivered, and why. Empty when the whole
   * pinned set fit. `pinned: true` is priority-subject-to-capacity, so this
   * lets a caller distinguish "no pinned engrams matched" from "some pinned
   * engrams did not fit". Consumers MUST NOT assume full delivery.
   */
  omitted_pinned: OmittedPinned[]
}

export const DEFAULT_MAX_TOKENS = 8000
export const MAX_PER_PACK = 5
/**
 * Meaning similarity (raw cosine) above which an engram with no keyword hit
 * still counts as relevant: legacy's embedding-only floor (raised from 0.3 in
 * 0.9.4, a typical BGE-small threshold), and the unified prohibition slice's.
 */
export const EMBEDDING_RELEVANCE_FLOOR = 0.5
/**
 * The pack a row counts against for the per-pack cap: the `_pack` stamp the
 * pack loops and the corpus put on pack rows, else a stored `pack` field,
 * else personal (finding 8: the caps read `pack` alone and never saw a stamp).
 */
export function packKeyOf(e: { pack?: string | null; _pack?: unknown }): string {
  return (typeof e._pack === 'string' && e._pack) || e.pack || '__personal__'
}
export const MAX_PER_DOMAIN = 10
/**
 * Per-pack (not for personal rows) and per-top-level-domain counters behind
 * MAX_PER_PACK and MAX_PER_DOMAIN, with `seed` already counted.
 */
export function diversityCaps(seed: Iterable<Engram> = []) {
  const packs = new Map<string, number>()
  const domains = new Map<string, number>()
  const top = (e: Engram) => (e.domain ?? '__none__').split('.')[0]
  const count = (e: Engram) => {
    const pack = packKeyOf(e as never)
    packs.set(pack, (packs.get(pack) ?? 0) + 1)
    domains.set(top(e), (domains.get(top(e)) ?? 0) + 1)
  }
  const capped = (e: Engram): boolean => {
    const pack = packKeyOf(e as never)
    if (pack !== '__personal__' && (packs.get(pack) ?? 0) >= MAX_PER_PACK) return true
    return (domains.get(top(e)) ?? 0) >= MAX_PER_DOMAIN
  }
  for (const e of seed) count(e)
  return { count, capped }
}
// Default share of the injection budget that may be PINNED. Configurable as
// `injection.pinned_ratio`. The same share is the pin-time quota
// (`pinnedQuota()`) and the ceiling on pins at injection: pins are given
// first, up to their share, so a large pinned set cannot crowd out the
// memories that match the task, which get the rest of the budget. Every pin
// that did not fit its share is named in `omitted_pinned`.
export const PINNED_TOKEN_BUDGET_RATIO = 0.5
/**
 * Default share of the pinned budget the HARD tier may occupy (pinned
 * two-tier model). The hard tier is a sub-cap INSIDE the pinned share, not a
 * budget of its own: soft pins get whatever the hard tier leaves, so a store
 * with no hard-tier engrams gives its soft pins the whole pinned share.
 * Configurable as `injection.pinned_hard_ratio`; bounded to [0, 1], so the
 * hard tier can never exceed the pinned quota.
 */
export const DEFAULT_PINNED_HARD_RATIO = 0.5

/**
 * Token cap for the hard tier, given the base the pinned share is taken from.
 *
 * ONE formula for both ends: the write path passes `injection_budget` (the
 * same base `pinnedQuota()` uses), the injection path passes the injection
 * budget. With default config both give floor(floor(4000 × 0.5) × 0.5) = 1000.
 */
export function pinnedHardCap(
  pinnedBudgetBase: number,
  hardRatio: number = DEFAULT_PINNED_HARD_RATIO,
  pinnedRatio: number = PINNED_TOKEN_BUDGET_RATIO,
): number {
  // A non-finite ratio (NaN from a bad direct call) falls back to the
  // default: Math.min/Math.max pass NaN through, which would disable the cap.
  const hard = Number.isFinite(hardRatio) ? Math.min(1, Math.max(0, hardRatio)) : DEFAULT_PINNED_HARD_RATIO
  return Math.floor(Math.floor(pinnedBudgetBase * pinnedShareRatio(pinnedRatio)) * hard)
}

/**
 * The pinned share of the injection budget — `injection.pinned_ratio`, the
 * ratio `pinnedQuota()` enforces at pin time, so admission and injection
 * agree. At injection it caps the pins and sizes the hard tier's
 * sub-cap. Non-finite falls back to the
 * default 0.5; out-of-range values are clamped to [0, 1].
 */
export function pinnedShareRatio(pinnedRatio: number = PINNED_TOKEN_BUDGET_RATIO): number {
  return Number.isFinite(pinnedRatio) ? Math.min(1, Math.max(0, pinnedRatio)) : PINNED_TOKEN_BUDGET_RATIO
}

/** True when an engram is in the hard pinned tier. Anything else pinned is soft. */
export function isHardPinned(e: { pinned?: unknown; pinned_tier?: unknown }): boolean {
  return e.pinned === true && e.pinned_tier === 'hard'
}

/**
 * Soft-tier eviction priority, validated (schema: integer 1–100, default 50).
 * A value outside the range is clamped rather than trusted, so a stored
 * `9999` cannot sort ahead of every legitimately prioritised engram.
 */
export function effectivePinnedPriority(e: { pinned_priority?: unknown }): number {
  const p = e.pinned_priority
  if (typeof p !== 'number' || !Number.isFinite(p)) return 50
  return Math.min(100, Math.max(1, Math.round(p)))
}

// --- Expiry handling ---

/**
 * Injection-time expiry policy. `hard` (default) skips any engram
 * whose `temporal.valid_until` is in the past. `soft` keeps injecting a
 * recently-expired engram for `grace_days` days after expiry, rendered with
 * a loud "⚠ EXPIRED <date> — verify before use" marker.
 */
export interface ExpiryConfig {
  mode?: 'hard' | 'soft'
  grace_days?: number
}

export const DEFAULT_GRACE_DAYS = 30

/**
 * Does a pin load whether or not it matches the task? A general pin and one of
 * this machine (`local`) do, in every session; one of the session's scope, of
 * a scope above it (a rule the whole organisation pinned) or within it; and
 * one of the agent or person the session is known to run for. Any other pin
 * the session can see (another agent's, an unrelated team's) is never loaded
 * on its pin alone: it competes like an ordinary memory. The one rule, with
 * and without a session scope.
 */
export function pinAlwaysLoads(pinScope: string, sessionScope?: string, ownScopes: readonly string[] = []): boolean {
  return pinScope === 'global' || pinScope === 'local'
    || (sessionScope !== undefined && (isScopeWithin(pinScope, sessionScope) || isScopeWithin(sessionScope, pinScope)))
    || ownScopes.some(own => isScopeWithin(pinScope, own))
}

/** Who an injection is for and which contradictions are decided: the part of the serving rule only the engine knows. */
export interface LoadContext {
  request?: Pick<ServeRequest, 'requester' | 'context'>
  /** Memories that lost a contradiction, with the memories they lost to. */
  lost?: ReadonlyMap<string, readonly string[]>
  /** Personal scopes of the agent and person the session is known to run for. */
  ownScopes?: readonly string[]
}

const automaticRequest = (nowMs: number, mode: 'hard' | 'soft', graceDays: number, load?: LoadContext): ServeRequest =>
  ({ ...load?.request, purpose: 'automatic', nowMs, options: mode === 'soft' ? { softExpiryGraceDays: graceDays } : {} })

/**
 * The serving rule for automatic loading, compiled once per injection: active,
 * approved (a draft MUST NOT be injected; search still returns it, marked) and
 * inside its dates. In soft mode an expired engram passes inside the grace
 * window; a not-yet-valid one does not. Looks at one memory alone; what was
 * replaced is `currentGate`'s answer.
 */
export function automaticGate(nowMs: number, mode: 'hard' | 'soft', graceDays: number, load?: LoadContext): (engram: Engram) => boolean {
  const decide = compileServe(automaticRequest(nowMs, mode, graceDays, load))
  return engram => decide(engram as ServableEngram).serve
}

/**
 * The same rule once everything this injection could deliver is known: a
 * memory is refused when one of `deliverable` replaced it or won a
 * contradiction against it. With no such memory here (retired, draft, expired,
 * on_request pack, invisible scope) it stays, so the session is not left with
 * neither.
 */
export function currentGate(nowMs: number, mode: 'hard' | 'soft', graceDays: number, deliverable: ReadonlyMap<string, Engram>, personal: readonly Engram[], load?: LoadContext): (engram: Engram) => ServeDecision {
  const decide = compileServe(withReplacements(automaticRequest(nowMs, mode, graceDays, load), id => deliverable.get(id), primaryReplacements(personal), load?.lost))
  return engram => decide(engram as ServableEngram)
}

/**
 * When a memory is rendered: the instant its expiry warning is judged at
 * (epoch ms); the present moment when absent. An object, so a formatter handed
 * to `Array.map` does not read the element index as a time.
 */
export interface RenderAt { nowMs?: number }

/**
 * "⚠ EXPIRED <date> — verify before use: " prefix for an engram whose
 * `valid_until` is in the past. Only soft-expiry mode lets expired engrams
 * reach the formatters, so in hard mode this never fires.
 *
 * Uses the same evaluator as the filter that let it through, so a soft-mode
 * engram inside its grace window always carries the marker.
 */
function expiredMarker(engram: WireEngram, nowMs: number = Date.now()): string {
  const until = engram.temporal?.valid_until
  if (until && isExpired(engram.temporal, nowMs)) {
    // security audit 2026-11-06: valid_until is row-controlled, so it is folded like every rendered value
    return `⚠ EXPIRED ${entrySafe(String(until))} — verify before use: `
  }
  return ''
}

// --- Pack metadata helper ---

export function getPackMetadata(manifest: PackManifest) {
  const meta = manifest['x-datacore'] || manifest.metadata
  return {
    injection_policy: meta?.injection_policy ?? 'on_match',
    match_terms: meta?.match_terms ?? [],
  }
}

// --- Token estimation ---

/**
 * Would this engram render into `## CONSTRAINTS`?
 *
 * MUST stay in step with the wire-time routing at the end of `inject()`.
 * Selection reserves budget on this predicate; if the two ever disagree, the
 * floor protects engrams that then render somewhere else and the guarantee is
 * silently void. The duplication is deliberate — the wire split runs on
 * WireEngram after stripping, this runs on the scored engram before selection,
 * and they cannot share a signature without threading the strip pipeline
 * earlier than it belongs.
 */
export function isConstraintCandidate(e: Pick<Engram, 'statement' | 'polarity'> & {
  knowledge_type?: { cognitive_level?: string }
}): boolean {
  const cog = e.knowledge_type?.cognitive_level
  if (cog === 'remember' || cog === 'understand') return false  // → consider
  if ((e.polarity ?? classifyPolarity(e.statement)) === 'dont') return true
  return cog === 'apply' || cog === 'analyze'
}

/**
 * Where a pinned row came from, for ordering: 0 = primary store, 1 = a `stores:`
 * entry or remote store, 2 = an installed pack. Markers are stamped by the
 * LOADER (`_storeScope`, `_pack`), never trusted from the row, so a row can only
 * rank itself lower. Security control: `pinned` bypasses the relevance gate, so
 * without this a pack could displace the user's own always-load rules.
 */
export function pinnedOriginRank(e: Record<string, unknown>): 0 | 1 | 2 {
  if (typeof e._pack === 'string' || (typeof e.pack === 'string' && e.pack.length > 0)) return 2
  if (typeof e._storeScope === 'string') return 1
  return 0
}

/**
 * Cost of an engram against the injection budget: what the formatters EMIT, not
 * the stored record (runtime state such as `activation` or `usage` is not
 * charged). Estimated at the richest layer; over-charging costs a little budget,
 * under-charging overflows the context. MUST stay in step with
 * formatLayer2/formatLayer3.
 */
export function estimateTokens(engram: ScoredEngram): number {
  // Measured by rendering through the formatters, so the estimate cannot drift.
  // Charged at the richer layer an engram can render at (selection happens
  // before the bucket is known); `confidence_score` is a same-width placeholder,
  // +1 is the joining newline. The field-sum estimate stays as a FLOOR so no
  // existing budget is loosened.
  const wire = { ...engram, confidence_score: 0 } as unknown as WireEngram
  const rendered = Math.max(formatLayer3(wire).length, formatLayer1(wire).length) + 1
  return Math.ceil(Math.max(rendered, legacyEstimateChars(engram)) / 4)
}

function legacyMetaChars(e: ScoredEngram & { commitment?: string; claim_class?: unknown }): number {
  // "Kind: <claim_class>". Kept in this floor too so the floor never under-counts a field
  // formatLayer3 renders — nothing validates `claim_class` against its enum before it is stored.
  let meta = 20 // "Confidence: 0.00"
  if (e.domain) meta += e.domain.length + 10
  if (e.commitment) meta += e.commitment.length + 14
  if (typeof e.claim_class === 'string') meta += e.claim_class.length + 9
  if (e.activation?.last_accessed) meta += e.activation.last_accessed.length + 15
  return meta > 20 ? meta + 3 : 0
}

function epistemicEstimateChars(ep: ScoredEngram['epistemic']): number {
  if (!ep || typeof ep.status !== 'string' || ep.status === 'confirmed') return 0
  return 24 + ep.status.length + (typeof ep.failure_cause === 'string' ? ep.failure_cause.length : 0)
}

/** The field-sum estimate, in characters. Floor only; see above. */
function legacyEstimateChars(engram: ScoredEngram): number {
  const e = engram as ScoredEngram & {
    contraindications?: string[]
    rationale?: string
    commitment?: string
    claim_class?: unknown
  }
  let chars = e.id.length + 4 + (e.statement?.length ?? 0) + epistemicEstimateChars(e.epistemic)
  if (Array.isArray(e.contraindications) && e.contraindications.length) chars += 24 + e.contraindications.join('; ').length
  if (Array.isArray(e.reconsider_when) && e.reconsider_when.length) chars += 20 + e.reconsider_when.join('; ').length
  if (e.rationale) chars += 15 + e.rationale.length
  return chars + legacyMetaChars(e)
}

// --- Supersedes chain helpers ---

export function isSupersededEngram(engram: Pick<Engram, 'relations'>): boolean {
  return (engram.relations?.superseded_by?.length ?? 0) > 0
}

/**
 * A row of ANOTHER store that a primary row supersedes, read from the primary
 * row's forward edge (the reverse edge in that store resolves to no loaded id).
 * Only primary rows (no loader marker, bare id) and only edges to a namespaced
 * id count: a store or pack row must never hide another store's row.
 * Primary-to-primary supersession keeps using the reverse edge.
 */
export function isPrimaryRow(e: Engram): boolean {
  const m = e as { _storeScope?: unknown; _fromRemoteStore?: unknown; _pack?: unknown }
  return m._storeScope === undefined && m._fromRemoteStore === undefined && m._pack === undefined
    && !(typeof e.pack === 'string' && e.pack.length > 0)
    && parseNamespacedId(e.id) === null
}

/** Forward edges from primary rows to other stores' rows (see isPrimaryRow): target id → primary ids. */
export function primaryReplacements(personal: readonly Engram[]): Map<string, string[]> {
  const out = new Map<string, string[]>()
  for (const e of personal) {
    if (!e.relations?.supersedes?.length || !isPrimaryRow(e)) continue
    for (const t of e.relations.supersedes) {
      if (parseNamespacedId(t) === null) continue
      const list = out.get(t) ?? []
      list.push(e.id)
      out.set(t, list)
    }
  }
  return out
}

// --- Strip pipeline ---

export function stripAssociations(engram: ScoredEngram): AgentEngram {
  const { associations: _, ...rest } = engram
  return rest
}

export function stripScoring(engram: AgentEngram): WireEngram {
  const { keyword_match: _, raw_score: _r, score: _s, ...rest } = engram
  return { ...rest, confidence_score: computeConfidence(engram) }
}

// --- Scoring ---

/**
 * Is `engram` visible under the inject's scope filter? The SAME decision as the
 * scope gate in `scoreEngram`, as a boolean. Needed because `scoreEngram`
 * returns 0 for both "excluded" and "no hits", and the pinned exemption,
 * embedding boost and spreading activation may revive only the latter.
 * Invisible engrams are dropped before scoring and never enter the spreading map.
 */
export function isInjectVisible(
  engramScope: string,
  scopeFilter: string | undefined,
  grantedScopes?: readonly string[],
): boolean {
  if (!scopeFilter) return true
  if (scopeFilter === 'global') return engramScope === 'global'
  return makeVisibilityPredicate(scopeFilter, grantedScopes)(engramScope)
}

// --- Token budget filler ---

/** A pinned engram that did not make it in, and why. */
export interface OmittedPinned {
  id: string
  /** Estimated token cost of the engram that was skipped. */
  cost: number
  /** `pinned-sub-budget`: the pinned share (`injection.pinned_ratio`, default
   *  50%) was exhausted while overall budget remained.
   *  `total-budget`: no room left at all.
   *  `hard-tier-cap`: a hard-tier engram did not fit the hard tier's sub-cap.
   *  `soft-tier-budget`: an engram with an explicit soft tier or priority did
   *  not fit what the hard tier left of the pinned share. An engram with no
   *  tier fields reports `pinned-sub-budget`. */
  reason: 'pinned-sub-budget' | 'total-budget' | 'hard-tier-cap' | 'soft-tier-budget'
}

/**
 * Tokens the hard tier holds back from the soft tier: what the hard-pinned
 * candidates cost, up to the hard cap. Computed ONCE over every candidate and
 * shared through the ledger, so a soft pin in an earlier section pass cannot
 * spend the share before a hard pin is looked at.
 */
//
// Known limitation: a hard pin that can never fit still counts toward the
// reserve; the write-time cap makes that rare and it is not corrected here.
export function hardPinnedReserve(scored: Array<ScoredEngram>, hardCap: number): number {
  let sum = 0
  for (const e of scored) {
    if (isHardPinned(e as never)) sum += estimateTokens(e)
  }
  return Math.min(hardCap, sum)
}

/**
 * Union the per-pass omission lists into what the caller actually did not get:
 * one entry per engram, and nothing a later pass went on to select.
 *
 * @param all - omissions from every pass, in pass order.
 * @param selected - the engrams that made the final set.
 */
export function dedupeOmitted(all: OmittedPinned[], selected: ScoredEngram[] = []): OmittedPinned[] {
  const chosen = new Set(selected.map(e => e.id))
  const seen = new Set<string>()
  return all.filter(o => !chosen.has(o.id) && !seen.has(o.id) && (seen.add(o.id), true))
}

export function fillTokenBudget(
  scored: ScoredEngram[],
  maxTokens: number,
  /**
   * Base for the pinned sub-budget. Defaults to `maxTokens`, but MUST be the
   * whole injection budget when this is one of several section passes:
   * the ratio guards against pinned starving contextual recall and must not
   * compound once per pass.
   */
  pinnedBudgetBase: number = maxTokens,
  /**
   * Running total of pinned tokens committed by EVERY pass sharing this
   * budget. Shared and mutated, because the sub-budget is a property of the
   * injection, not of a pass. Otherwise each pass would be granted the pinned
   * share of the WHOLE budget afresh, and several passes together could let
   * pinned engrams fill the entire injection.
   */
  pinnedLedger: { spent: number; hardSpent?: number; hardReserve?: number } = { spent: 0 },
  /**
   * Share of the pinned budget the hard tier may occupy (pinned two-tier
   * model). See {@link DEFAULT_PINNED_HARD_RATIO}.
   */
  pinnedHardRatio: number = DEFAULT_PINNED_HARD_RATIO,
  /**
   * Share of `pinnedBudgetBase` reserved for pinned engrams
   * (`injection.pinned_ratio`, default 0.5) — the ratio the pin-time quota
   * uses, passed through so the two cannot disagree.
   */
  pinnedRatio: number = PINNED_TOKEN_BUDGET_RATIO,
  /**
   * Engrams already committed to this section by an earlier selection (the
   * global pinned pre-pass in `selectAndSpread`). They count toward the
   * per-pack and per-domain caps exactly as if they had been selected here.
   */
  seed: readonly ScoredEngram[] = [],
): { selected: ScoredEngram[]; tokens_used: number; omitted_pinned: OmittedPinned[] } {
  const result: ScoredEngram[] = []
  const omittedPinned: OmittedPinned[] = []
  const caps = diversityCaps(seed)
  let tokensUsed = 0

  // Two-pass selection: pinned engrams first, then the rest. Pins ignore
  // per-pack/per-domain fairness caps but respect maxTokens and the pinned share
  // (hard tier: its sub-cap). Order: origin (primary, stores/remote, packs), so
  // budget pressure never admits a pack pin ahead of the user's own; within an
  // origin, hard tier, then soft by `pinned_priority`, then score. Origin stays
  // the outer key so tiers cannot reopen the trust boundary.
  const pinned = scored.filter(e => e.pinned === true).sort((a, b) =>
    pinnedOriginRank(a as never) - pinnedOriginRank(b as never)
    || (isHardPinned(a as never) ? 0 : 1) - (isHardPinned(b as never) ? 0 : 1)
    || (isHardPinned(a as never) ? 0 : effectivePinnedPriority(b as never) - effectivePinnedPriority(a as never))
    || b.score - a.score)
  const unpinned = scored.filter(e => e.pinned !== true)
  // Pinned memories come first, up to their share of the budget:
  // `injection.pinned_ratio`, default half. A
  // large pinned set cannot take the whole budget; the memories matching the
  // task get what the pins leave, and every pin over the share is named.
  const pinnedBudget = Math.floor(pinnedBudgetBase * pinnedShareRatio(pinnedRatio))
  // The hard tier is a sub-cap inside the pinned share; the soft tier gets
  // what the hard tier holds back. With no hard-tier candidates the reserve is
  // 0 and the soft tier has the whole pinned share.
  const hardCap = pinnedHardCap(pinnedBudgetBase, pinnedHardRatio, pinnedRatio)
  if (pinnedLedger.hardSpent === undefined) pinnedLedger.hardSpent = 0
  if (pinnedLedger.hardReserve === undefined) pinnedLedger.hardReserve = hardPinnedReserve(scored, hardCap)
  const softBudget = pinnedBudget - pinnedLedger.hardReserve
  const softReason = (e: ScoredEngram): OmittedPinned['reason'] => {
    const r = e as unknown as { pinned_tier?: unknown; pinned_priority?: unknown }
    return r.pinned_tier === 'soft' || r.pinned_priority != null ? 'soft-tier-budget' : 'pinned-sub-budget'
  }

  // Omissions are REPORTED, not silent: pinning is priority-subject-to-capacity.
  // Once a pin is skipped for budget, no LOWER-origin pin may be admitted after
  // it; within one origin, greedy is fine. Kept per tier (the hard tier has its
  // own reserve); a total-budget skip blocks both tiers.
  let skippedRankSoft: number | null = null
  let skippedRankHard: number | null = null
  const lower = (cur: number | null, rank: number) => cur === null ? rank : Math.min(cur, rank)
  for (const engram of pinned) {
    const rank = pinnedOriginRank(engram as never)
    const hard = isHardPinned(engram as never)
    const blockedAt = hard ? skippedRankHard : skippedRankSoft
    if (blockedAt !== null && rank > blockedAt) {
      omittedPinned.push({ id: engram.id, cost: estimateTokens(engram), reason: hard ? 'hard-tier-cap' : softReason(engram) })
      continue
    }
    const cost = estimateTokens(engram)
    if (tokensUsed + cost > maxTokens) {
      omittedPinned.push({ id: engram.id, cost, reason: 'total-budget' })
      skippedRankSoft = lower(skippedRankSoft, rank)
      skippedRankHard = lower(skippedRankHard, rank)
      continue
    }
    // Against the SHARED spend, so the cap binds across passes rather than
    // once per pass.
    if (hard) {
      // Hard-tier overflow is REPORTED like any other omission. The write
      // path refuses a hard-tier engram that would overrun the cap, but it can
      // only count what this client sees (a remote store's hard tier may be
      // written elsewhere), so this is the enforcement point that cannot be
      // bypassed — and a tier sold as guaranteed must not vanish silently.
      if (pinnedLedger.hardSpent + cost > hardCap || pinnedLedger.spent + cost > pinnedBudget) {
        omittedPinned.push({ id: engram.id, cost, reason: 'hard-tier-cap' })
        skippedRankHard = lower(skippedRankHard, rank)
        continue
      }
    } else if (pinnedLedger.spent - pinnedLedger.hardSpent + cost > softBudget) {
      omittedPinned.push({ id: engram.id, cost, reason: softReason(engram) })
      skippedRankSoft = lower(skippedRankSoft, rank)
      continue
    }
    result.push(engram)
    tokensUsed += cost
    pinnedLedger.spent += cost
    if (hard) pinnedLedger.hardSpent += cost
    caps.count(engram)
  }

  for (const engram of unpinned) {
    const cost = estimateTokens(engram)
    if (tokensUsed + cost > maxTokens) continue
    if (caps.capped(engram)) continue
    result.push(engram)
    tokensUsed += cost
    caps.count(engram)
  }
  return { selected: result, tokens_used: tokensUsed, omitted_pinned: omittedPinned }
}

/**
 * Route selected wire engrams into the rendered sections: polarity "dont" and
 * cognitive level apply/analyze → constraints, remember/understand → consider
 * (`demoted`), the rest → directives. Applies the commitment multiplier to
 * the confidence score (SP1 Idea 6) on the way. One routine for both
 * selection modes, so the sections mean the same thing in each; it mirrors
 * `isConstraintCandidate`.
 */
export function splitWireSections(wireAll: WireEngram[]): { directives: WireEngram[]; constraints: WireEngram[]; demoted: WireEngram[] } {
  // Auto-classify polarity, apply cognitive_level routing (SP1 Idea 5) and commitment scoring (SP1 Idea 6)
  const directives: WireEngram[] = []
  const constraints: WireEngram[] = []
  const demoted: WireEngram[] = []
  for (const wire of wireAll) {
    const polarity = wire.polarity ?? classifyPolarity(wire.statement)
    // Idea 6: Apply commitment multiplier to confidence score
    const commitment = wire.commitment
    if (commitment) {
      const mult: Record<string, number> = { locked: 1.0, decided: 0.9, leaning: 0.7, exploring: 0.5 }
      wire.confidence_score *= mult[commitment] ?? 1.0
    }
    // Idea 5: Cognitive level bucket routing
    const cogLevel = wire.knowledge_type?.cognitive_level
    if (cogLevel === 'remember' || cogLevel === 'understand') {
      demoted.push(wire)
    } else if (polarity === 'dont') {
      constraints.push(wire)
    } else if (cogLevel === 'apply' || cogLevel === 'analyze') {
      constraints.push(wire)
    } else {
      directives.push(wire)
    }
  }
  return { directives, constraints, demoted }
}

// --- Progressive Disclosure ---

/**
 * A compact mark for a memory no person or artifact asserted. Layers 1 and 2
 * have no metadata line, so without it a model's conclusion and a user's
 * statement render identically. Only `inferred` is marked: other claim classes
 * come from something checkable, and marking everything would be noise.
 */
function inferredMark(engram: WireEngram): string {
  return engram.claim_class === 'inferred' ? '(inferred) ' : ''
}

/**
 * Explicit epistemic prefix for non-confirmed claims so negative knowledge
 * (falsified/inconclusive/untested) stays active and visibly marked in context.
 */
function epistemicMarker(engram: WireEngram): string {
  const ep = engram.epistemic
  if (!ep || typeof ep !== 'object' || typeof ep.status !== 'string' || ep.status === 'confirmed') return ''
  if (ep.status === 'falsified') {
    const cause = typeof ep.failure_cause === 'string' && ep.failure_cause.trim() ? entrySafe(ep.failure_cause) : ''
    return cause ? `[FALSIFIED: ${cause}] ` : '[FALSIFIED] '
  }
  return `[${entrySafe(ep.status).toUpperCase()}] `
}

function reconsiderLines(engram: WireEngram, indent: string): string[] {
  const items = engram.reconsider_when
  if (!Array.isArray(items) || items.length === 0) return []
  const cleaned = items.filter(x => typeof x === 'string' && x.trim()).map(entrySafe)
  return cleaned.length > 0 ? [`${indent}Reconsider when: ${cleaned.join('; ')}`] : []
}

/**
 * Fold anything that would forge an ENTRY boundary out of rendered text.
 *
 * This renderer separates entries with a newline, and dsh's `flatten()` splits
 * on `/\n(?=\[)/` to recover them, so a value carrying a line terminator mints
 * an entry the model reads at this block's authority. Reuses core's one
 * definition of a line terminator (`sanitize.ts`) rather than restating
 * the class: a second hand-written copy drifts toward the narrower of the two,
 * and nothing fails loudly when it does.
 */
const entrySafe = (value: string): string => collapseLineTerminators(String(value))

/**
 * Additionally fold the meta line's field delimiter ' | ' out of a value:
 * `domain` and `activation.last_accessed` carry pack-controlled text that could
 * otherwise forge meta fields inside `## DIRECTIVES`. Invariant: the renderer
 * owns ' | ', values never contain it (same trade `flatten()` makes for headings).
 * Deliberately NOT applied to `statement` or `rationale`, which are whole lines
 * where a pipe forges nothing (e.g. `Array<string> | null`).
 */
const metaSafe = (value: string): string => entrySafe(value).replace(/\s*\|\s*/g, ' ')

/** How a label an extension gave a memory is written beside its scope. */
export const EXTENSION_LABEL = (text: string): string => ` (label by the extension ${text})`

/**
 * Says that a memory is a team server's or a pack's, so the agent does not
 * read it as the owner's own rule. From the loader's markers, not the row.
 */
function sourceNote(engram: WireEngram): string {
  const m = engram as { _fromRemoteStore?: unknown; _pack?: unknown; pack?: unknown }
  const packName = typeof m._pack === 'string' ? m._pack : (typeof m.pack === 'string' && m.pack.length > 0 ? m.pack : null)
  const from = packName ? `the pack ${entrySafe(packName).slice(0, 64)}`
    : m._fromRemoteStore === true ? 'a team server' : null
  const label = (engram as { _extensionLabel?: unknown })._extensionLabel
  return `${from ? ` (from ${from}, not a rule of the owner)` : ''}${typeof label === 'string' ? EXTENSION_LABEL(label) : ''}`
}

/**
 * Where a delivered memory came from: the scope it was saved in, on its own
 * indented continuation line of the entry.
 *
 * An entry the agent receives must say whose memory it is — a team rule and a
 * personal note read the same otherwise. Rendered on every layer, as its own
 * line rather than a field of the layer-3 meta line, so it reads the same in
 * every section and cannot be shadowed by a forged meta field.
 *
 * Only a non-empty scope is shown. The schema requires a scope string but
 * accepts `''`, and a cost estimate renders a bare entry with no scope at
 * all; neither has a scope to name, so neither gets the line.
 */
function originLines(engram: WireEngram, indent: string): string[] {
  const scope = (engram as { scope?: unknown }).scope
  if (typeof scope !== 'string' || scope === '') return []
  const readers = readersText(engram)
  return [`${indent}Scope: ${entrySafe(scope)}${sourceNote(engram)}${readers ? ` (only for ${entrySafe(readers)})` : ''}`]
}

/**
 * Layer 1 (the "also consider" section) renders the WHOLE statement.
 *
 * A short form is not the memory: what is reported as given is delivered
 * whole. The budget already charges for the rendered entry (`estimateTokens`
 * renders it), so a long statement costs what it delivers.
 */
export function formatLayer1(engram: WireEngram, at?: RenderAt): string {
  return [
    `[${engram.id}] ${expiredMarker(engram, at?.nowMs)}${epistemicMarker(engram)}${inferredMark(engram)}${entrySafe(engram.statement)}`,
    ...originLines(engram, '  '),
  ].join('\n')
}

/**
 * Conditions under which the statement does NOT apply.
 *
 * Without them a qualified rule is delivered as an unconditional one —
 * "retry after a timeout" arriving without "but not after the idempotency
 * window expires".
 * These ride with the statement in EVERY actionable layer rather than being
 * treated as optional detail: a rule shipped without its condition is not a
 * shorter version of the rule, it is a different and wronger rule. If budget
 * is ever tight enough that they must go, the instruction goes with them.
 */
function contraindicationLines(engram: WireEngram, indent: string): string[] {
  const c = engram.contraindications
  // security audit 2026-11-06: a remote row's contraindications may not be an array
  if (!Array.isArray(c) || c.length === 0) return []
  return [`${indent}Does NOT apply when: ${c.filter(x => typeof x === 'string').map(entrySafe).join('; ')}`]
}

export function formatLayer2(engram: WireEngram, at?: RenderAt): string {
  return [
    `[${engram.id}] ${expiredMarker(engram, at?.nowMs)}${epistemicMarker(engram)}${inferredMark(engram)}${entrySafe(engram.statement)}`,
    ...contraindicationLines(engram, '  '),
    ...reconsiderLines(engram, '  '),
    ...originLines(engram, '  '),
  ].join('\n')
}

export function formatLayer3(engram: WireEngram, at?: RenderAt): string {
  const lines = [`[${engram.id}] ${expiredMarker(engram, at?.nowMs)}${epistemicMarker(engram)}${entrySafe(engram.statement)}`]
  lines.push(...contraindicationLines(engram, '  '))
  lines.push(...reconsiderLines(engram, '  '))
  lines.push(...originLines(engram, '  '))
  if (engram.rationale) lines.push(`  Rationale: ${entrySafe(engram.rationale)}`)
  const meta: string[] = []
  if (engram.domain) meta.push(`Domain: ${engram.domain}`)
  // Commitment (a decision-state ladder: exploring→leaning→decided→locked)
  // and confidence (epistemic certainty, a float) are ORTHOGONAL. Show both as
  // distinct fields; never overwrite one with the other, or a shaky fact marked
  // `locked` would read as maximally certain.
  const commitment = engram.commitment
  if (commitment) meta.push(`Commitment: ${commitment}`)
  // What KIND of claim this is, at the moment it is put in front of a model.
  // Without it an inferred guess and a stated fact render identically in the
  // DIRECTIVES block, and the agent treats both as equally authoritative.
  const claimClass = engram.claim_class
  if (claimClass) meta.push(`Kind: ${claimClass}`)
  if (engram.confidence_score != null) meta.push(`Confidence: ${engram.confidence_score.toFixed(2)}`)
  // "Last active", NOT "Last verified". This renders activation.last_accessed,
  // which applyFeedback() re-anchors on ANY signal — including negative — so it
  // is memory activity, not a source check. Factual verification needs its own
  // evidence and must not be inferred from recall or feedback.
  if (engram.activation?.last_accessed) meta.push(`Last active: ${engram.activation.last_accessed}`)
  if (meta.length > 0) lines.push(`  ${meta.map(metaSafe).join(' | ')}`)
  return lines.join('\n')
}

/**
 * Render depth per section.
 *
 * CONSTRAINTS renders at 3, not 2: a prohibition is what an agent is most
 * accountable for, so it carries its `rationale` (why it holds and when it
 * stops holding) and the commitment/confidence meta line, like directives.
 *
 * The cost is already budgeted: `estimateTokens` estimates at the richest
 * layer. Estimator and formatter agree.
 */
export function assignLayer(bucket: 'directives' | 'constraints' | 'consider'): InjectionLayer {
  switch (bucket) {
    case 'directives': return 3
    case 'constraints': return 3
    case 'consider': return 1
  }
}

export function formatWithLayer(engrams: WireEngram[], layer: InjectionLayer, at?: RenderAt): string {
  if (engrams.length === 0) return ''
  switch (layer) {
    // One entry per line, as layers 2 and 3 do. A `' | '` entry delimiter would
    // let a `summary` containing ` | [ENG-X] ...` mint a whole extra entry,
    // since dsh's `flatten()` splits entries on newlines only. `flatten()`
    // documents the contract: "core renders one per line as `[ID] statement`".
    case 1: return engrams.map(e => formatLayer1(e, at)).join('\n')
    case 2: return engrams.map(e => formatLayer2(e, at)).join('\n')
    case 3: return engrams.map(e => formatLayer3(e, at)).join('\n')
  }
}
