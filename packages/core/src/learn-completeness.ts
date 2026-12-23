/**
 * Non-silent optionality for `learn`:
 *  - `assessLearnCompleteness(engram)` scores the presence of high-value context fields
 *    (`kind`, `body`, `rationale`, `claim_class`, `source`, `domain`, `tags`, `contraindications`)
 *    and returns actionable missing-field feedback without breaking bare writes.
 *  - `assertStrictLearnContext(context)` enforces core richness (`rationale`, `claim_class`,
 *    `kind`, `domain`) when callers explicitly opt into `strict: true` / `--strict`.
 */
import { PlurError } from './errors.js'
import type { Engram } from './schemas/engram.js'
import type { LearnContext } from './types.js'

export type LearnCompletenessTier = 'bare' | 'partial' | 'rich'

export interface LearnCompleteness {
  /** Fraction of recommended richness fields present, rounded to 2 decimal places (0..1). */
  score: number
  /** Qualitative tier derived from `score`: bare (<0.38), partial (0.38..0.74), rich (>=0.75). */
  tier: LearnCompletenessTier
  /** Recommended high-value fields absent on the written engram. */
  missing_recommended: string[]
  /** Actionable non-blocking warnings when recommended fields are omitted. */
  warnings: string[]
}

/** High-value context fields scored by {@link assessLearnCompleteness}. */
export const RECOMMENDED_RICHNESS_FIELDS = [
  'kind',
  'body',
  'rationale',
  'claim_class',
  'source',
  'domain',
  'tags',
  'contraindications',
] as const

/** Core richness fields required when `strict: true` is passed to `learn`. */
export const STRICT_REQUIRED_FIELDS = [
  'rationale',
  'claim_class',
  'kind',
  'domain',
] as const

const STRICT_REQUIRED_SET: ReadonlySet<string> = new Set(STRICT_REQUIRED_FIELDS)

export class StrictLearnError extends PlurError {
  readonly missing: string[]

  constructor(missing: string[]) {
    const list = missing.join(', ')
    super(
      'strict_learn_incomplete',
      `Strict learn rejected: missing required richness field(s): ${list}. ` +
      'Provide rationale, claim_class, kind (structured_data.kind), and domain, or omit strict.',
    )
    this.missing = missing
  }
}

const hasText = (value: unknown): boolean =>
  typeof value === 'string' && value.trim().length > 0

const hasNonEmptyList = (value: unknown): boolean =>
  Array.isArray(value) && value.some(hasText)

function missingStrictFields(context: LearnContext): string[] {
  const sd = context.structured_data as Record<string, unknown> | undefined
  const checks: ReadonlyArray<[string, boolean]> = [
    ['rationale', hasText(context.rationale)],
    ['claim_class', hasText(context.claim_class)],
    ['kind', hasText(sd?.kind)],
    ['domain', hasText(context.domain)],
  ]
  return checks.filter(([, ok]) => !ok).map(([name]) => name)
}

/** Reject writes missing core richness fields when `context.strict === true`. */
export function assertStrictLearnContext(context: LearnContext | undefined): void {
  if (!context?.strict) return
  const missing = missingStrictFields(context)
  if (missing.length > 0) throw new StrictLearnError(missing)
}

type CompletenessTarget = Pick<
  Engram,
  'rationale' | 'claim_class' | 'source' | 'domain' | 'tags' | 'contraindications' | 'structured_data'
>

function completenessTier(presentCount: number): LearnCompletenessTier {
  if (presentCount >= 6) return 'rich'
  if (presentCount >= 3) return 'partial'
  return 'bare'
}

function completenessWarnings(
  tier: LearnCompletenessTier,
  score: number,
  missing: readonly string[],
): string[] {
  if (missing.length === 0) return []
  const coreMissing = missing.filter(f => STRICT_REQUIRED_SET.has(f))
  const extraMissing = missing.filter(f => !STRICT_REQUIRED_SET.has(f))
  const warnings: string[] = []
  if (coreMissing.length > 0) {
    const pct = Math.round(score * 100)
    warnings.push(`Engram completeness is "${tier}" (${pct}%) — missing core richness field(s): ${coreMissing.join(', ')}.`)
  }
  if (extraMissing.length > 0) {
    warnings.push(`Missing recommended context field(s): ${extraMissing.join(', ')}.`)
  }
  return warnings
}

/** Pure completeness scorer for written engrams; never mutates or throws. */
export function assessLearnCompleteness(engram: CompletenessTarget): LearnCompleteness {
  const sd = engram.structured_data as Record<string, unknown> | undefined
  const checks: ReadonlyArray<[string, boolean]> = [
    ['kind', hasText(sd?.kind)],
    ['body', hasText(sd?.body)],
    ['rationale', hasText(engram.rationale)],
    ['claim_class', hasText(engram.claim_class)],
    ['source', hasText(engram.source)],
    ['domain', hasText(engram.domain)],
    ['tags', hasNonEmptyList(engram.tags)],
    ['contraindications', hasNonEmptyList(engram.contraindications)],
  ]
  const missing = checks.filter(([, ok]) => !ok).map(([name]) => name)
  const presentCount = checks.length - missing.length
  const score = Number((presentCount / checks.length).toFixed(2))
  const tier = completenessTier(presentCount)
  return {
    score,
    tier,
    missing_recommended: missing,
    warnings: completenessWarnings(tier, score, missing),
  }
}
