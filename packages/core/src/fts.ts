import { createHash } from 'crypto'
import type { Engram } from './schemas/engram.js'

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'that', 'this', 'with', 'from', 'are', 'was',
  'were', 'been', 'have', 'has', 'not', 'but', 'its', 'you', 'your',
  'can', 'will', 'should', 'would', 'could', 'may', 'might',
  'am', 'an', 'as', 'at', 'be', 'by', 'do', 'he', 'if', 'in', 'is', 'it', 'me', 'my', 'of', 'on', 'or', 'so', 'to', 'up', 'us', 'we',
])

/**
 * Shortest token `ftsTokenize` can emit.
 *
 * Both paths emit it: two-letter words, and character pairs of scripts written
 * without spaces.
 *
 * Anything reasoning about the shortest STORED token (e.g.
 * `PostgresAdapter.reversePrefixes`) must read this constant rather than
 * restate the floor.
 */
export const MIN_TOKEN_LENGTH = 2

/**
 * Version of `ftsTokenize`'s output contract. Bump on ANY change that can alter
 * the token list for the same input.
 * Stores that tokenize at write time (e.g. `PostgresAdapter`'s exact BM25
 * pushdown) rely on one tokenizer producing both stored and query tokens; a
 * mismatch fails silently (rows never match), so such stores reindex when
 * this changes.
 */
export const TOKENIZER_VERSION = 5

/**
 * Version of what {@link engramSearchText} composes from an engram (overhaul
 * D9). Bump on ANY change to which fields feed the search text, or in what
 * form: the stored tokens (Postgres) and the embedded text were derived from
 * the old composition and stop agreeing with the new one.
 *
 * History:
 *   1 — statement, domain, tags, entities, temporal, rationale, source,
 *       dual-coding cues, knowledge-anchor snippets.
 *   2 — 2026-11-10 (W10). Adds `structured_data.body`, the structured form a
 *       capture writes (when to apply, what to do, why, pitfalls, anchors).
 */
export const SEARCH_TEXT_VERSION = 2

/**
 * The stamp a store records beside text derived for search (`tokens_version`
 * in Postgres). It moves when the tokenizer OR the search-text composition
 * changes, so a row derived under either older contract reads as stale and is
 * re-derived lazily, in the background, by the existing backfill — never on a
 * hook's critical path. Embedding caches need no stamp: every one of them keys
 * a vector on the hash of the exact text embedded (`embeddingContentHash`,
 * the file cache's per-entry hash), so a changed text re-embeds only the rows
 * whose text changed, once.
 *
 * Encoded so the tokenizer part stays readable: v5 tokenizer + search text v2
 * = 5002. Never equal to a bare tokenizer version, which is what rows written
 * before this stamp existed carry.
 */
export const SEARCH_INDEX_VERSION = TOKENIZER_VERSION * 1000 + SEARCH_TEXT_VERSION

/** Tokenize text into searchable terms */
/**
 * Scripts written without spaces between words, indexed as character BIGRAMS
 * (no per-language segmenter dependency).
 * Uses `Script_Extensions`, NOT `Script`: marks like U+30FC ー (Script=Common),
 * 々 and Thai's THANTHAKHAT would otherwise split runs in the wrong place.
 */
const SPACELESS_RUN = /[\p{Script_Extensions=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}\p{Script_Extensions=Thai}\p{Script_Extensions=Khmer}\p{Script_Extensions=Lao}\p{Script_Extensions=Myanmar}]{2,}/gu

/**
 * Scripts whose words are routinely one or two characters, so the Latin-shaped
 * `length > 2` floor would erase them. Korean example: 도커 ("docker") is two
 * syllable blocks.
 */
/**
 * Longest space-less run that gets fully bigram-indexed: far above any real
 * statement, far below what lets one pasted document dominate a shared GIN
 * index. Changing it alters tokens, so bump {@link TOKENIZER_VERSION} and reindex.
 */
export const MAX_SPACELESS_RUN_CHARS = 512

/** Scripts where two characters are a piece of a longer run or stem, and match inside it. */
const SHORT_WORD_SCRIPT = /[\p{Script_Extensions=Hangul}\p{Script_Extensions=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}\p{Script_Extensions=Thai}\p{Script_Extensions=Khmer}\p{Script_Extensions=Lao}\p{Script_Extensions=Myanmar}]/u

export function ftsTokenize(text: string): string[] {
  // Composed first: an accent typed as its own character is the same word.
  const lower = text.normalize('NFC').toLowerCase()

  // PART 1 — the character class must keep MARKS, not just letters and digits.
  //
  // `\w` is ASCII-only: it would strip every non-Latin script and cut
  // accented Latin at each accent. `\p{L}\p{N}` alone is not sufficient
  // either: Devanagari vowel signs and Thai tone marks are NONSPACING MARKS
  // (\p{Mn}), so without \p{M} Hindi tokenizes to nothing and Thai shatters
  // into fragments the length filter then drops.
  const wordSource = lower
    // PART 2a — remove space-less runs BEFORE splitting on whitespace.
    //
    // Ordering dependency: the Unicode class above preserves a Han run as a
    // single "word", so leaving it in the word path would index the whole run
    // AND all its bigrams. Strip here, re-add as bigrams below.
    .replace(SPACELESS_RUN, ' ')
    .replace(/[^\p{L}\p{N}\p{M}_\s]/gu, ' ')

  const tokens = wordSource
    .split(/\s+/)
    // PART 3 — the length floor. Two-letter words are ordinary in every
    // script (je, بن, 도커, Go); the English ones that say nothing are stop
    // words, and `isWholeWordOnly` keeps the rest from matching inside others.
    //
    // Deliberately NOT relaxed to one (a lone 猫 is not indexed): a single
    // character cannot be bigram-indexed, and `PostgresAdapter.reversePrefixes`
    // reads MIN_TOKEN_LENGTH.
    .filter(w => w.length >= MIN_TOKEN_LENGTH)
    .filter(w => !STOP_WORDS.has(w))

  // Space-less scripts, indexed as character bigrams.
  // Read from `lower`, not from wordSource — the runs were stripped there.
  for (const run of lower.match(SPACELESS_RUN) ?? []) {
    // Capped. A run of length n emits n-1 bigrams, and every one becomes
    // a row in Postgres's GIN index — so a 5,000-character CJK engram writes
    // ~5,000 index entries where English prose of the same length writes a few
    // hundred. Uncapped, one pasted document could dominate the index.
    //
    // The cap is per RUN, not per engram, so ordinary statements — which are
    // assertions, not documents — are untouched: nothing here changes for a run
    // under the limit, which is essentially all of them. A run over it is
    // TRUNCATED rather than dropped: its opening is the part a query is most
    // likely to share, and indexing a prefix beats indexing nothing.
    const span = Math.min(run.length, MAX_SPACELESS_RUN_CHARS)
    for (let i = 0; i < span - 1; i++) tokens.push(run.slice(i, i + 2))
  }
  return tokens
}

/**
 * The context fields that enrich a statement into searchable text.
 *
 * Named separately from `Engram` so a not-yet-stored write can be turned into
 * the SAME text an existing engram would produce. Dedup compares an incoming
 * statement against stored engrams; embedding the bare statement on one side
 * and enriched text on the other is not a like-for-like comparison. Context
 * pushes distinct pairs and genuine duplicates apart; dropping it from one side
 * collapses them together.
 */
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
  /** Only `body` is read (W10). */
  structured_data?: { body?: unknown } | Record<string, unknown> | null
}

/**
 * Build searchable text from context fields. Single definition so the stored
 * and incoming sides cannot drift apart.
 */
export function searchTextFrom(fields: SearchTextFields): string {
  // `engramSearchText` reads `engram.tags.length` unguarded — fine for a
  // schema-validated Engram, a crash for a partial write. Normalise first.
  return engramSearchText({
    ...fields,
    tags: fields.tags ?? [],
    domain: fields.domain ?? undefined,
    rationale: fields.rationale ?? undefined,
    source: fields.source ?? undefined,
    structured_data: fields.structured_data ?? undefined,
  } as unknown as Engram)
}

/**
 * Per-process token cache for engrams. Keyword search used to tokenise every
 * engram three times per query (IDF, mean length, score) and again on every
 * grow-loop pass; on a 14k-engram store that was ~4.5 s of a unified
 * injection. Keyed on the engram object (garbage-collected with it) and
 * checked against the current search text, so an edited engram is
 * re-tokenised. Callers must not mutate the returned array.
 */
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

/**
 * Build searchable text from all engram fields.
 *
 * `tags` is read defensively. A schema-validated Engram always has it, but this
 * function is also reached from paths that splice in partially-built objects
 * (e.g. learnBatch's dedup accumulator). There an unguarded read would throw
 * into a surrounding catch and silently degrade dedup, so this takes the
 * default instead.
 */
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
  // Provenance: helps surface engrams by their origin (URL, paper, conversation ref).
  if (engram.source) parts.push(engram.source)
  // Dual-coding cues: example + analogy are *meant* to be alternate retrieval
  // anchors — same memory, different verbal route in. Including them in the
  // search corpus is the whole point of the field.
  if (engram.dual_coding) {
    if (engram.dual_coding.example) parts.push(engram.dual_coding.example)
    if (engram.dual_coding.analogy) parts.push(engram.dual_coding.analogy)
  }
  // Knowledge-anchor snippets: short excerpts from linked source documents.
  // Text-bearing; should retrieve when a query matches the snippet content.
  if (engram.knowledge_anchors && engram.knowledge_anchors.length > 0) {
    for (const a of engram.knowledge_anchors) {
      if (a.snippet) parts.push(a.snippet)
    }
  }
  // Structured body (W10, search-text v2): the structured form a capture
  // writes — when to apply, what to do, why, pitfalls, anchors. It is the
  // situation text a future task will contain, which a one-line statement
  // usually lacks (C3, 2026-11-09: +7 points top-10 recall). Strings only;
  // the rest of `structured_data` is bookkeeping or labels, not prose.
  const body = (engram.structured_data as { body?: unknown } | undefined)?.body
  if (typeof body === 'string' && body.trim()) parts.push(body)
  return parts.join(' ')
}

/**
 * Hash of the exact text an engram's embedding was computed from, stored beside
 * the vector so a rewritten statement is not ranked by its old vector.
 * - Hashes the RAW `engramSearchText` passed to `embed()`, not its lossy
 *   tokenization (which drops stop words: "use X" vs "do not use X").
 * - md5: a change detector, not a security boundary.
 * - The WRITER hashes what it embedded, so a concurrent update self-heals
 *   instead of pairing a new-text hash with an old-text vector.
 */
export function embeddingContentHash(engram: Engram): string {
  return hashEmbeddedText(engramSearchText(engram))
}

/** md5 of an already-derived string. Exported so stores can hash the same way. */
export function hashEmbeddedText(text: string): string {
  return createHash('md5').update(text).digest('hex')
}

/**
 * Corpus-wide IDF statistics, supplied by a store that can compute them without
 * materialising the corpus. `computeIdf` otherwise derives `N` and `df` from the
 * engrams it is handed, which is wrong for a narrowed candidate set and fails
 * silently (only ranking degrades). A store that narrows MUST supply these.
 */
export interface CorpusStats {
  /** Total number of documents in the corpus — not in the candidate set. */
  N: number
  /**
   * Corpus-wide document frequency per query token, under the SAME matching
   * rule `ftsScore` applies (`t.includes(qt) || qt.startsWith(t)`). A store
   * that cannot reproduce that rule exactly must not supply stats at all —
   * approximate `df` is worse than local `df`, because it is wrong in a way
   * that does not correlate with the candidate set and cannot be reasoned about.
   */
  df: Map<string, number>
  /**
   * Corpus-wide mean document length in tokens — BM25's `avgdl`.
   *
   * Required for the same reason `N` is. BM25 normalises each document's length
   * against the corpus average; deriving that average from the NARROWED
   * candidates uses a systematically larger number, because candidates are by
   * construction the documents containing a query term. Every candidate then
   * looks shorter than average, the length penalty is under-applied, and the
   * ranking shifts.
   */
  avgDocLength: number
}

/**
 * A two-letter word of a script that writes whole words with letters and
 * spaces (je, go, بن). It matches itself only: inside longer words it is
 * everywhere.
 */
export function isWholeWordOnly(token: string): boolean {
  return token.length === 2 && !SHORT_WORD_SCRIPT.test(token)
}

/**
 * True when a document term matches a query term under BM25's matching rule.
 * The single definition shared by `ftsScore`, `computeIdf` and
 * {@link CorpusStats} stores: `df` and `tf` counted under different rules is
 * not BM25, silently. Forward is substring (`auth` → `transferWithAuthorization`);
 * reverse is prefix-only (`deploy` matches `deploying`, `yin` does not).
 */
export function termMatches(t: string, qt: string): boolean {
  if ((t.length === 2 || qt.length === 2) && (isWholeWordOnly(t) || isWholeWordOnly(qt))) return t === qt
  return t.includes(qt) || qt.startsWith(t)
}

/**
 * Compute IDF weights for query tokens.
 *
 * When `stats` is supplied, uses those corpus-wide figures. Otherwise derives
 * them from `engrams`, which is correct only if `engrams` IS the corpus — see
 * {@link CorpusStats}.
 */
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

/**
 * Extend store-supplied corpus statistics with outsider documents (secondary
 * stores, packs), so the union is scored against its true statistics.
 * With primary-only stats, a term absent from the primary corpus gets `df = 0`
 * and maximal IDF, letting weak outsider rows outrank strong primary matches.
 * Outsiders are already in memory, so figures are exact. `df` counts under
 * {@link termMatches}, the same rule `computeIdf` uses (see CorpusStats.df).
 */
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

/**
 * BM25 score plus query coverage: the share of the query's term weight (the
 * same effective IDF the score uses) carried by query terms this engram
 * contains, in [0, 1]. A document that matches every informative query word
 * has coverage 1; one that matches a single word out of four equally rare
 * ones has 0.25. Hybrid fusion uses it to weigh how much a keyword hit says.
 */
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

/** A BM25 hit with its score and query coverage (see {@link ftsScoreDetail}). */
/**
 * The always-positive BM25 idf, log(1 + (N − df + 0.5) / (df + 0.5)). A word
 * found in most or all memories gets a small weight, never zero: with the
 * earlier log(N / (1 + df)), a word in 3 of 4 memories scored nothing, so in a
 * small store only memories with a rarer word were found at all.
 */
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
  // `stats` present means `engrams` is a NARROWED candidate set and the corpus
  // figures had to come from the store — see CorpusStats. Absent means
  // `engrams` is the whole corpus and deriving them here is correct.
  const idfWeights = computeIdf(engrams, queryTokens, stats)

  // Compute average document length for BM25 normalization.
  //
  // From `stats` when narrowing happened, because `engrams` is then the
  // candidate set, whose mean length has no reason to equal the corpus mean —
  // it can fall either side of it. Using it mis-applies BM25's length penalty
  // and reorders results. Pinned by the length-skew fixture in corpus-stats.test.ts.
  const avgDocLength = stats
    ? stats.avgDocLength
    : engrams.length > 0
      ? engrams.reduce((sum, e) => sum + engramTokens(e).length, 0) / engrams.length
      : 0

  let scored = engrams
    .map(e => ({ engram: e, ...ftsScoreDetail(e, queryTokens, idfWeights, avgDocLength) }))
    .filter(r => r.score > 0)

  // Fallback: on tiny/uniform corpora, every query token can be either
  // corpus-universal (IDF skipped to 0) or corpus-absent (tf=0), collapsing
  // all scores to 0. Re-score with uniform weights so we still surface
  // lexically-similar docs.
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
