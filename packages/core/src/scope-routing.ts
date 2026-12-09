/**
 * Deterministic scope-suggestion ranker over scopes declaring `covers[]`.
 * Weighted channels (domain-prefix > tag > keyword) squash into [0, 1); callers decide via {@link decideAutoRoute}.
 */
import type { ScopeMetadata } from './schemas/scope-metadata.js'
import { isSharedScope } from './scope-util.js'

/** Confidence gate (`>=`) for auto-routing unscoped writes (not applied by `rankScopes` itself). */
export const SCOPE_MATCH_THRESHOLD = 0.5

/** Display floor for suggestion surfaces (sits between 1-keyword ≈0.12 and 2-keyword ≈0.21 so multi-signal hits always survive). */
export const SUGGEST_DISPLAY_MIN_CONFIDENCE = 0.15

/** Per-channel weights (`WEIGHT_DOMAIN = 1.5` so a lone forward domain hit lands on `SCOPE_MATCH_THRESHOLD`). */
const WEIGHT_DOMAIN = 1.5
export const WEIGHT_TAG = 0.5
const WEIGHT_KEYWORD = 0.2

/** Cap on keyword raw score so keyword overlap (alone or with one tag) must never clear `SCOPE_MATCH_THRESHOLD` into a shared scope. */
const MAX_KEYWORD_RAW = 0.8

/** Weight for reverse domain hits (`domain ⊃ cover`); never sets `coverContainsDomain` so broad engrams do not land in narrow shared scopes alone. */
const WEIGHT_DOMAIN_REVERSE = WEIGHT_TAG

/** Saturation constant for `squash(x) = x / (x + SATURATION)` (calibrated so `squash(WEIGHT_DOMAIN) === SCOPE_MATCH_THRESHOLD`). */
const SATURATION = 1.5

/** Confidence of a lone forward domain match (`squash(WEIGHT_DOMAIN) === SCOPE_MATCH_THRESHOLD`). */
export const THRESHOLD_SINGLE_DOMAIN = WEIGHT_DOMAIN / (WEIGHT_DOMAIN + SATURATION)

/** Signals carried by an engram, used to score scope fit. */
export interface ScopeSignals {
  statement: string
  domain?: string
  tags?: string[]
}

/** One ranked scope candidate. */
export interface ScopeCandidate {
  scope: string
  /** Normalized fit in [0,1], descending across the returned array. */
  confidence: number
  /** Human-readable matched signals, e.g. "domain plur.core.security ⊂ covers plur.*". */
  reason: string
  /** True on either forward or reverse domain-prefix match (for tie-breaking, not the auto-route bypass). */
  domainMatch: boolean
  /** True only for a forward domain match (`cover ⊃ domain`), which bypasses the confidence gate. */
  coverContainsDomain: boolean
  /** Segment depth of the forward-matching cover (0 if none), used to break equal-confidence ties. */
  coverSpecificity: number
}

const STOPWORDS = new Set([
  'the', 'and', 'for', 'are', 'but', 'not', 'you', 'all', 'any', 'can', 'had',
  'her', 'was', 'one', 'our', 'out', 'use', 'with', 'this', 'that', 'from',
  'have', 'has', 'his', 'its', 'who', 'how', 'why', 'what', 'when', 'where',
  'will', 'into', 'than', 'then', 'them', 'they', 'your', 'about', 'which',
])

/** Lowercase, split on non-alphanumeric (keep dots so dotted tokens survive for
 * the caller, but the keyword channel splits further), drop stopwords + tokens
 * shorter than 3 chars. */
function tokenizeStatement(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9.]+/)
    .flatMap(t => t.split('.'))
    .filter(t => t.length >= 3 && !STOPWORDS.has(t))
}

/** Normalize a cover token: lowercase, strip a trailing `.*` or `*` glob so
 * `plur.*` and `plur` compare identically as a namespace prefix. */
function normalizeCover(cover: string): string {
  return cover.toLowerCase().replace(/\.?\*$/, '')
}

/** Does `value` sit under `prefix` as a dotted namespace? `plur.core.security`
 * is under `plur` and `plur.core`; `plurple` is NOT under `plur` (segment
 * boundary, not substring). Exact equality counts. */
function isNamespacePrefix(prefix: string, value: string): boolean {
  if (!prefix) return false
  return value === prefix || value.startsWith(prefix + '.')
}

/** Squash a non-negative raw score into [0,1). Monotonic, saturating, so order
 * is preserved and confidences stay comparable across scopes. */
function squash(raw: number): number {
  if (raw <= 0) return 0
  return raw / (raw + SATURATION)
}

/**
 * Score one scope against the engram signals. Returns the raw weighted score and
 * the matched-signal reasons, or null when nothing overlaps.
 */
function scoreScope(
  signals: ScopeSignals,
  scope: string,
  covers: string[],
  weightTagOverride?: number,
): { raw: number; reasons: string[]; domainMatch: boolean; coverContainsDomain: boolean; coverSpecificity: number } | null {
  const effectiveWeightTag = weightTagOverride ?? WEIGHT_TAG
  const normalizedCovers = covers.map(c => ({ raw: c, norm: normalizeCover(c) })).filter(c => c.norm.length > 0)
  if (normalizedCovers.length === 0) return null

  let raw = 0
  let domainMatch = false
  let coverContainsDomain = false
  // Depth (segment count) of the cover that FORWARD-matched the domain.
  // A deeper cover is a more specific home; used to break ties between two scopes
  // that both forward-match the same domain with equal confidence.
  let coverSpecificity = 0
  const reasons: string[] = []

  // --- domain-prefix channel (highest weight) ---
  const domain = signals.domain?.toLowerCase().trim()
  if (domain) {
    for (const cover of normalizedCovers) {
      // Forward match (`cover ⊃ domain`): full weight and enables deterministic auto-route bypass.
      if (isNamespacePrefix(cover.norm, domain)) {
        raw += WEIGHT_DOMAIN
        domainMatch = true
        coverContainsDomain = true
        coverSpecificity = cover.norm.split('.').filter(Boolean).length
        reasons.push(`domain ${domain} ⊂ covers ${cover.raw}`)
        break
      }
      // Reverse match (`domain ⊃ cover`): down-weighted and must not bypass threshold so broad engrams never auto-route into narrow shared scopes.
      if (isNamespacePrefix(domain, cover.norm)) {
        raw += WEIGHT_DOMAIN_REVERSE
        domainMatch = true
        reasons.push(`domain ${domain} ⊃ covers ${cover.raw}`)
        break
      }
    }
  }

  // --- tag channel (medium weight) ---
  const tags = (signals.tags ?? []).map(t => t.toLowerCase().trim()).filter(Boolean)
  const matchedTags: string[] = []
  for (const tag of tags) {
    const hit = normalizedCovers.find(
      c => c.norm === tag || isNamespacePrefix(c.norm, tag) || isNamespacePrefix(tag, c.norm),
    )
    if (hit) {
      raw += effectiveWeightTag
      matchedTags.push(`tag ${tag} ~ covers ${hit.raw}`)
    }
  }
  reasons.push(...matchedTags)

  // --- statement-keyword channel (low weight, capped) ---
  const coverKeywords = new Set(normalizedCovers.flatMap(c => c.norm.split('.')).filter(t => t.length >= 3))
  const statementTokens = new Set(tokenizeStatement(signals.statement))
  const keywordHits: string[] = []
  for (const token of statementTokens) {
    if (coverKeywords.has(token)) keywordHits.push(token)
  }
  if (keywordHits.length > 0) {
    // Cap keyword contribution so word coincidence alone must not land an engram in a shared scope.
    raw += Math.min(keywordHits.length * WEIGHT_KEYWORD, MAX_KEYWORD_RAW)
    reasons.push(`keywords [${keywordHits.sort().join(', ')}] ∈ covers`)
  }

  if (raw <= 0) return null
  return { raw, reasons, domainMatch, coverContainsDomain, coverSpecificity }
}

/** Options for {@link rankScopes} — all optional; defaults match the module constants. */
export interface RankScopesOptions {
  /** Override {@link WEIGHT_TAG} for this call. Default: 0.5. */
  weightTag?: number
  /** Exclude candidates with `confidence < minConfidence` (default 0). */
  minConfidence?: number
}

/** Rank scopes with `covers[]` by fit for `signals` (confidence desc, domainMatch, coverSpecificity, scope name asc). */
export function rankScopes(
  signals: ScopeSignals,
  scopes: Array<Pick<ScopeMetadata, 'scope' | 'covers'>>,
  options?: RankScopesOptions,
): ScopeCandidate[] {
  const candidates: ScopeCandidate[] = []
  for (const meta of scopes) {
    const covers = meta.covers ?? []
    if (covers.length === 0) continue
    const scored = scoreScope(signals, meta.scope, covers, options?.weightTag)
    if (!scored) continue
    candidates.push({
      scope: meta.scope,
      confidence: Number(squash(scored.raw).toFixed(4)),
      reason: scored.reasons.join('; '),
      domainMatch: scored.domainMatch,
      coverContainsDomain: scored.coverContainsDomain,
      coverSpecificity: scored.coverSpecificity,
    })
  }
  candidates.sort((a, b) =>
    b.confidence - a.confidence ||
    (b.domainMatch ? 1 : 0) - (a.domainMatch ? 1 : 0) ||
    b.coverSpecificity - a.coverSpecificity ||
    a.scope.localeCompare(b.scope),
  )
  const min = options?.minConfidence ?? 0
  return Number.isFinite(min) && min > 0 ? candidates.filter(c => c.confidence >= min) : candidates
}

/** Who chose a write's scope: `explicit`, `session`, `default`, or `routed` (chosen from `covers`). */
export type ScopeSource = 'explicit' | 'session' | 'default' | 'routed'

export interface AutoRouteDecision {
  /** `route` = use `scope`; `refuse-shared` = only shared/refused candidates qualified; `no-match` = none qualified. */
  action: 'route' | 'refuse-shared' | 'no-match'
  /** The scope to write to, or null when the caller should use its own default. */
  scope: string | null
  /** The candidate that decided the outcome — the one routed to, or the one refused. */
  candidate: ScopeCandidate | null
  /** The highest-ranked SHARED candidate that was passed over, when there was one. */
  refusedShared: ScopeCandidate | null
}

export interface DecideAutoRouteOptions {
  /** Confidence gate for non-forward-domain candidates. Default SCOPE_MATCH_THRESHOLD. */
  matchThreshold?: number
  /** Opt in to auto-routing unscoped writes into shared scopes (default false). */
  allowSharedScope?: boolean
  /** Refuse a non-shared scope like a shared one (e.g. a remote personal scope that is not the user's own namespace). */
  refuseScope?: (scope: string) => boolean
}

/**
 * Pick an auto-route target from ranked candidates: forward-domain matches bypass `matchThreshold`,
 * while shared scopes are refused (never auto-routed unless `allowSharedScope` is true).
 */
export function decideAutoRoute(
  candidates: ScopeCandidate[],
  options: DecideAutoRouteOptions = {},
): AutoRouteDecision {
  const threshold = options.matchThreshold ?? SCOPE_MATCH_THRESHOLD
  const allowShared = options.allowSharedScope === true
  let refusedShared: ScopeCandidate | null = null
  let firstEligible: ScopeCandidate | null = null

  for (const candidate of candidates) {
    // The deterministic forward-domain bypass, then the threshold gate.
    if (!candidate.coverContainsDomain && !(candidate.confidence >= threshold)) continue
    if (!firstEligible) firstEligible = candidate
    const shared = isSharedScope(candidate.scope)
    if ((!allowShared && shared) || (!shared && options.refuseScope?.(candidate.scope) === true)) {
      if (!refusedShared) refusedShared = candidate
      continue
    }
    return { action: 'route', scope: candidate.scope, candidate, refusedShared }
  }

  if (refusedShared) {
    return { action: 'refuse-shared', scope: null, candidate: refusedShared, refusedShared }
  }
  return { action: 'no-match', scope: null, candidate: firstEligible, refusedShared: null }
}
