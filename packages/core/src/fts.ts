import { createHash } from 'crypto'
import type { Engram } from './schemas/engram.js'

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'that', 'this', 'with', 'from', 'are', 'was',
  'were', 'been', 'have', 'has', 'not', 'but', 'its', 'you', 'your',
  'can', 'will', 'should', 'would', 'could', 'may', 'might',
  'am', 'an', 'as', 'at', 'be', 'by', 'do', 'he', 'if', 'in', 'is', 'it', 'me', 'my', 'of', 'on', 'or', 'so', 'to', 'up', 'us', 'we',
])

/** Shortest token `ftsTokenize` emits (used by stored-token prefix checks). */
export const MIN_TOKEN_LENGTH = 2

/** Version of `ftsTokenize`; bump on any change so indexed stores reindex (mismatches never match). */
export const TOKENIZER_VERSION = 5

/** Version of {@link engramSearchText} field composition; bump when indexed fields change. */
export const SEARCH_TEXT_VERSION = 2

/**
 * Combined search-index version (`TOKENIZER_VERSION * 1000 + SEARCH_TEXT_VERSION`, never equal
 * to a bare tokenizer version). Stale rows re-derive lazily in the background, never on hooks.
 */
export const SEARCH_INDEX_VERSION = TOKENIZER_VERSION * 1000 + SEARCH_TEXT_VERSION

/** Spaceless scripts indexed as character bigrams (uses `Script_Extensions` to keep marks attached). */
const SPACELESS_RUN = /[\p{Script_Extensions=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}\p{Script_Extensions=Thai}\p{Script_Extensions=Khmer}\p{Script_Extensions=Lao}\p{Script_Extensions=Myanmar}]{2,}/gu

/** Max characters per spaceless run bigram-indexed (bump {@link TOKENIZER_VERSION} if changed). */
export const MAX_SPACELESS_RUN_CHARS = 512

/** Scripts where two-character tokens match inside longer stems. */
const SHORT_WORD_SCRIPT = /[\p{Script_Extensions=Hangul}\p{Script_Extensions=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}\p{Script_Extensions=Thai}\p{Script_Extensions=Khmer}\p{Script_Extensions=Lao}\p{Script_Extensions=Myanmar}]/u

export function ftsTokenize(text: string): string[] {
  const lower = text.normalize('NFC').toLowerCase()

  // Strip spaceless runs first (indexed as bigrams below), and retain combining marks (\p{M}).
  const wordSource = lower
    .replace(SPACELESS_RUN, ' ')
    .replace(/[^\p{L}\p{N}\p{M}_\s]/gu, ' ')

  const tokens = wordSource
    .split(/\s+/)
    .filter(w => w.length >= MIN_TOKEN_LENGTH)
    .filter(w => !STOP_WORDS.has(w))

  // Emit capped character bigrams for spaceless script runs from `lower`.
  for (const run of lower.match(SPACELESS_RUN) ?? []) {
    const span = Math.min(run.length, MAX_SPACELESS_RUN_CHARS)
    for (let i = 0; i < span - 1; i++) tokens.push(run.slice(i, i + 2))
  }
  return tokens
}

/** Context fields enriched into searchable text (shared by stored engrams and incoming writes). */
export interface SearchTextFields {
  statement: string
  domain?: string | null
  tags?: string[] | null
  entities?: Engram['entities']
  temporal?: Engram['temporal']
  rationale?: string | null
  source?: string | null
  dual_coding?: Engram['dual_coding']
  knowledge_anchors?: Engram['knowledge_anchors']
  /** Only `body` is read. */
  structured_data?: { body?: unknown } | Record<string, unknown> | null
}

/** Build searchable text from context fields using the same layout as stored engrams. */
export function searchTextFrom(fields: SearchTextFields): string {
  return engramSearchText({
    ...fields,
    tags: fields.tags ?? [],
    domain: fields.domain ?? undefined,
    rationale: fields.rationale ?? undefined,
    source: fields.source ?? undefined,
    structured_data: fields.structured_data ?? undefined,
  } as unknown as Engram)
}

/** Per-process WeakMap token cache keyed on engram identity and current search text. Callers must not mutate the array. */
const engramTokenCache = new WeakMap<object, { text: string; tokens: string[]; set?: Set<string> }>()

function tokenEntry(engram: Engram): { text: string; tokens: string[]; set?: Set<string> } {
  const text = engramSearchText(engram)
  const hit = engramTokenCache.get(engram)
  if (hit && hit.text === text) return hit
  const entry = { text, tokens: ftsTokenize(text) }
  engramTokenCache.set(engram, entry)
  return entry
}

/** `ftsTokenize(engramSearchText(e))`, cached per engram object (see above). */
export function engramTokens(engram: Engram): string[] {
  return tokenEntry(engram).tokens
}

/** The distinct tokens of {@link engramTokens}, cached with them. Callers must not mutate it. */
export function engramTermSet(engram: Engram): Set<string> {
  const entry = tokenEntry(engram)
  return entry.set ??= new Set(entry.tokens)
}

/** True when a token set contains `qt` under {@link termMatches} — the df rule. */
function termSetMatches(termSet: Set<string>, qt: string): boolean {
  if (termSet.has(qt)) return true
  for (const t of termSet) if (termMatches(t, qt)) return true
  return false
}

/** Build searchable text from all engram fields (`tags` read defensively; validated engrams always have it). */
export function engramSearchText(engram: Engram): string {
  const parts = [engram.statement]
  if (engram.domain) parts.push(engram.domain.replace(/\./g, ' '))
  if (engram.tags?.length) parts.push(engram.tags.join(' '))
  if (engram.entities) {
    for (const e of engram.entities) {
      parts.push(e.name)
      if (e.type !== 'other') parts.push(e.type)
    }
  }
  if (engram.temporal) {
    if (engram.temporal.valid_from) parts.push(engram.temporal.valid_from)
    if (engram.temporal.valid_until) parts.push(engram.temporal.valid_until)
  }
  if (engram.rationale) parts.push(engram.rationale)
  if (engram.source) parts.push(engram.source)
  if (engram.dual_coding) {
    if (engram.dual_coding.example) parts.push(engram.dual_coding.example)
    if (engram.dual_coding.analogy) parts.push(engram.dual_coding.analogy)
  }
  if (engram.knowledge_anchors && engram.knowledge_anchors.length > 0) {
    for (const a of engram.knowledge_anchors) {
      if (a.snippet) parts.push(a.snippet)
    }
  }
  const body = (engram.structured_data as { body?: unknown } | undefined)?.body
  if (typeof body === 'string' && body.trim()) parts.push(body)
  return parts.join(' ')
}

/** MD5 change-detector hash of raw `engramSearchText` stored alongside embeddings. */
export function embeddingContentHash(engram: Engram): string {
  return hashEmbeddedText(engramSearchText(engram))
}

/** md5 of an already-derived string. Exported so stores can hash the same way. */
export function hashEmbeddedText(text: string): string {
  return createHash('md5').update(text).digest('hex')
}

/** Corpus-wide BM25 statistics required when scoring a narrowed candidate subset. */
export interface CorpusStats {
  /** Total documents in the full corpus. */
  N: number
  /** Document frequency per query token under {@link termMatches}; stores must not supply approximate `df`. */
  df: Map<string, number>
  /** Corpus-wide mean document length in tokens (`avgdl`). */
  avgDocLength: number
}

/** True for 2-char spaced-script words that match whole-word only. */
export function isWholeWordOnly(token: string): boolean {
  return token.length === 2 && !SHORT_WORD_SCRIPT.test(token)
}

/** Shared BM25 matching rule for `ftsScore`, `computeIdf`, and {@link CorpusStats} stores. */
export function termMatches(t: string, qt: string): boolean {
  if ((t.length === 2 || qt.length === 2) && (isWholeWordOnly(t) || isWholeWordOnly(qt))) return t === qt
  return t.includes(qt) || qt.startsWith(t)
}

/** Compute IDF weights for query tokens from `stats` if supplied, otherwise from `engrams`. */
export function computeIdf(
  engrams: Engram[],
  queryTokens: string[],
  stats?: CorpusStats,
): Map<string, number> {
  if (stats) {
    if (stats.N === 0) return new Map()
    const idf = new Map<string, number>()
    for (const qt of queryTokens) {
      const df = stats.df.get(qt) ?? 0
      idf.set(qt, bm25Idf(stats.N, df))
    }
    return idf
  }

  const N = engrams.length
  if (N === 0) return new Map()

  // Pre-tokenize all engrams
  const engramTermSets = engrams.map(e => engramTermSet(e))

  const idf = new Map<string, number>()
  for (const qt of queryTokens) {
    let df = 0
    for (const termSet of engramTermSets) {
      if (termSetMatches(termSet, qt)) df++
    }
    idf.set(qt, bm25Idf(N, df))
  }
  return idf
}

/** Merge secondary-store/pack documents into primary `CorpusStats` so union scoring uses exact `N`, `df`, and `avgDocLength`. */
export function extendCorpusStats(
  stats: CorpusStats,
  queryTokens: string[],
  outsiders: Engram[],
): CorpusStats {
  if (outsiders.length === 0) return stats
  const termSets: Array<Set<string>> = []
  let totalLen = 0
  for (const e of outsiders) {
    const terms = engramTokens(e)
    totalLen += terms.length
    termSets.push(new Set(terms))
  }
  const df = new Map(stats.df)
  for (const qt of queryTokens) {
    let added = 0
    for (const set of termSets) {
      if (termSetMatches(set, qt)) added++
    }
    if (added > 0) df.set(qt, (df.get(qt) ?? 0) + added)
  }
  const N = stats.N + outsiders.length
  return {
    N,
    df,
    avgDocLength: N > 0 ? (stats.avgDocLength * stats.N + totalLen) / N : 0,
  }
}

const BM25_K1 = 1.2
const BM25_B = 0.75

/** Score an engram against query tokens using BM25 with IDF, TF saturation, and length normalization */
export function ftsScore(engram: Engram, queryTokens: string[], idfWeights?: Map<string, number>, avgDocLength?: number): number {
  return ftsScoreDetail(engram, queryTokens, idfWeights, avgDocLength).score
}

/** BM25 score plus IDF-weighted query coverage in [0, 1] for hybrid fusion. */
export function ftsScoreDetail(
  engram: Engram, queryTokens: string[], idfWeights?: Map<string, number>, avgDocLength?: number,
): { score: number; coverage: number } {
  const allTerms = engramTokens(engram)
  if (queryTokens.length === 0) return { score: 0, coverage: 0 }

  const docLen = allTerms.length
  const avgdl = avgDocLength && avgDocLength > 0 ? avgDocLength : docLen

  // Determine if any IDF weight is non-zero (i.e., not all terms are corpus-universal)
  const hasNonZeroIdf = idfWeights && Array.from(idfWeights.values()).some(v => v > 0)

  let score = 0
  let weightTotal = 0
  let weightMatched = 0
  for (const qt of queryTokens) {
    let effectiveIdf: number
    if (!idfWeights) {
      // No IDF provided — use uniform weight=1 (pure BM25 TF+length mode)
      effectiveIdf = 1
    } else if (hasNonZeroIdf) {
      // Some terms are discriminative — skip zero-IDF (corpus-universal) terms
      effectiveIdf = idfWeights.get(qt) ?? 0
      if (effectiveIdf === 0) continue
    } else {
      // All IDF weights are zero (tiny/uniform corpus) — fall back to uniform weight=1
      effectiveIdf = 1
    }

    // Count term frequency. Shares `termMatches` with `computeIdf` — tf and df
    // counted under different rules is not BM25, and nothing would report it.
    weightTotal += effectiveIdf
    let tf = 0
    for (const t of allTerms) {
      if (termMatches(t, qt)) tf++
    }
    if (tf === 0) continue
    weightMatched += effectiveIdf

    // BM25 formula: IDF * (tf * (k1 + 1)) / (tf + k1 * (1 - b + b * docLen / avgdl))
    const numerator = tf * (BM25_K1 + 1)
    const denominator = tf + BM25_K1 * (1 - BM25_B + BM25_B * docLen / avgdl)
    score += effectiveIdf * (numerator / denominator)
  }

  return { score, coverage: weightTotal > 0 ? weightMatched / weightTotal : 0 }
}

/** Search engrams by text query with BM25 scoring */
export function searchEngrams(
  engrams: Engram[],
  query: string,
  limit = 20,
  stats?: CorpusStats,
): Engram[] {
  return searchEngramsScored(engrams, query, limit, stats).map(r => r.engram)
}

/** Always-positive BM25 IDF (`log(1 + (N - df + 0.5) / (df + 0.5))`): common terms keep a small weight, never zero. */
export function bm25Idf(N: number, df: number): number {
  return Math.log(1 + (N - df + 0.5) / (df + 0.5))
}

export interface ScoredKeywordHit { engram: Engram; score: number; coverage: number }

/** {@link searchEngrams}, keeping each hit's BM25 score and query coverage. Same order. */
export function searchEngramsScored(
  engrams: Engram[],
  query: string,
  limit = 20,
  stats?: CorpusStats,
): ScoredKeywordHit[] {
  const queryTokens = ftsTokenize(query)
  if (queryTokens.length === 0) return []
  const idfWeights = computeIdf(engrams, queryTokens, stats)

  // Use corpus `stats.avgDocLength` when narrowed; candidate mean length skews BM25 length normalization.
  const avgDocLength = stats
    ? stats.avgDocLength
    : engrams.length > 0
      ? engrams.reduce((sum, e) => sum + engramTokens(e).length, 0) / engrams.length
      : 0

  let scored = engrams
    .map(e => ({ engram: e, ...ftsScoreDetail(e, queryTokens, idfWeights, avgDocLength) }))
    .filter(r => r.score > 0)

  // Fall back to uniform weights if every matched token had 0 IDF on a tiny/uniform corpus.
  if (scored.length === 0) {
    scored = engrams
      .map(e => ({ engram: e, ...ftsScoreDetail(e, queryTokens, undefined, avgDocLength) }))
      .filter(r => r.score > 0)
  }

  return scored
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
}

/** How much two texts say the same, by shared words: 1 the same words, 0 none in common (shared / all distinct words). */
export function lexicalSimilarity(a: string, b: string): number {
  const x = new Set(ftsTokenize(a)), y = new Set(ftsTokenize(b))
  const shared = [...x].filter(w => y.has(w)).length
  return x.size + y.size > 0 ? shared / (x.size + y.size - shared) : 0
}

/** Below this, shared words say little about a duplicate. */
const LEXICAL_REPORT_FLOOR = 0.3

/** The three closest of `rows` by {@link lexicalSimilarity}, with their text; none that shares little. */
export function closestByWords<T extends { id: string; statement: string }>(statement: string, rows: readonly T[]): Array<{ id: string; score: number; statement: string }> {
  return rows.map(r => ({ id: r.id, score: lexicalSimilarity(statement, r.statement), statement: r.statement.length > 240 ? `${r.statement.slice(0, 240)}…` : r.statement }))
    .filter(r => r.score >= LEXICAL_REPORT_FLOOR).sort((a, b) => b.score - a.score).slice(0, 3)
}
