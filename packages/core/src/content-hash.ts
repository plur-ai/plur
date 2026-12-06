import { createHash } from 'crypto'

/**
 * Version of the `normalizeStatement` output contract. v1: ASCII `\w`; v2: the
 * Unicode class; v3: composed text (NFC), and the marks that change what a
 * statement says are kept. Bump on any change to non-empty normalized output,
 * with a migration: stored `content_hash` values go stale.
 */
export const HASH_NORMALIZER_VERSION = 3

const WORD = /[\p{L}\p{N}\p{M}_]/u
const NON_WORD = /[^\p{L}\p{N}\p{M}_\s]/gu

/** The rewrites of {@link normalizeStatement}, in order. */
const RULES: ReadonlyArray<readonly [RegExp, string | ((c: string) => string)]> = [
  // Long runs first, so that the rules below stay linear. A line break is kept for the line-start rule.
  [/\s+/g, run => run.includes('\n') ? '\n' : ' '], [/-{3,}/g, '--'], [/={4,}/g, ' '],
  // Full-width signs, as East Asian keyboards type them, and the typographic minus.
  [/[＜＞＝＋－％]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xfee0)],
  [/−/g, '-'],
  // A quote or list mark at the start of a line, an arrow and a ruler are layout.
  [/^\s*(?:>+\s?(?![\s\p{N}])|\+\s)/gmu, ''],
  [/<[-=]+>|[-=]+>|<[-=]{2,}|<-(?!\p{N})/gu, ' '],
  // One spelling per comparison. `==` and `===` are `=`.
  [/[!/]=+/g, '≠'], [/>=/g, '≥'], [/<=/g, '≤'], [/={2,3}/g, '='],
  // 2026-12-06, 2026/12/06 and 20261206 are one date.
  [/(?<!\p{N})(\p{N}{4})[-/.](\p{N}{2})[-/.](\p{N}{2})(?!\p{N})/gu, '$1$2$3'],
  // A minus counts before a number (-5, 1-5), not inside a word (gpt-4, e-mail).
  [/(?<=[\p{L}\p{M}_])-|-(?![$€£¥]?\.?\p{N})/gu, ''],
  // 1.5, 1/5 and 10:30 are not 15 and 1030.
  [/(?<!\p{N})[.:/]|[.:/](?!\p{N})/gu, ''],
  // A plus on its own is a separator; in C++, 5+ or +5 it is not.
  [/(?<=\s)\++(?=\s)/g, ' '],
  // Everything else that is not a word is punctuation.
  [/[^\p{L}\p{N}\p{M}_\s<>=≠≤≥+%.:/-]/gu, ''],
  // "> 1 %" and ">1%" are one spelling.
  [/\s*([<>=≠≤≥])\s*/g, '$1'], [/\s+%/g, '%'],
  [/\s+/g, ' '],
]

/**
 * Normalize a statement for hash comparison: composed form, lower case, no
 * punctuation, single spaces. Comparisons, signs, percent and the separators
 * inside numbers are kept, so "> 1%" and "< 1%" are two statements.
 * A statement without a letter or digit gives ''.
 */
export function normalizeStatement(statement: string): string {
  let text = statement.normalize('NFC').toLowerCase()
  if (!WORD.test(text)) return ''
  for (const [from, to] of RULES) text = text.replace(from, to as string)
  return text.trim()
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')

/**
 * Compute SHA256 content hash of a normalized statement.
 * Used for fast exact-duplicate detection.
 *
 * A statement that normalizes to the empty string (all punctuation, all emoji)
 * hashes to the SHA-256 of `''`, shared by every such statement, so the value
 * is not usable for dedup. Callers that write or match on hashes must treat
 * "normalizes to empty" as "no hash"; see {@link isHashable} and
 * `Plur.repairContentHashes`.
 */
export function computeContentHash(statement: string): string {
  return sha256(normalizeStatement(statement))
}

/** The hash PLUR 0.19 to 0.24 stored (normalizer v2). */
export function legacyContentHash(statement: string): string {
  return sha256(statement.toLowerCase().replace(NON_WORD, '').replace(/\s+/g, ' ').trim())
}

/**
 * Whether a statement has enough content for its hash to identify it.
 *
 * False only for statements that normalize away entirely.
 */
export function isHashable(statement: string): boolean {
  return normalizeStatement(statement).length > 0
}

/** The hash versions before 0.19 stored (normalizer v1, ASCII letters only). */
const firstContentHash = (statement: string) => sha256(statement.toLowerCase().replace(/[^\w\s]/g, '').replace(/\s+/g, ' ').trim())

type HashedRow = { statement: string; content_hash?: string }

/**
 * The test for "this stored memory says the same thing as `statement`", or
 * null when the statement cannot be hashed. A row of a store that was not
 * migrated carries an older hash, or none; it is found by that and then judged
 * by its text, because an older hash also covers other statements.
 */
export function sameContent(statement: string): ((row: HashedRow) => boolean) | null {
  const normalized = normalizeStatement(statement)
  if (normalized === '') return null
  const hashes = new Set([sha256(normalized), legacyContentHash(statement), firstContentHash(statement)])
  return row => (!row.content_hash || hashes.has(row.content_hash)) && typeof row.statement === 'string' && normalizeStatement(row.statement) === normalized
}

/** {@link sameContent} through a store's own hash lookup. */
export async function findSameContent<T extends HashedRow>(
  find: (hash: string, scope: string) => Promise<T | null>, statement: string, scope: string,
): Promise<T | null> {
  const same = sameContent(statement)
  if (!same) return null
  for (const hash of new Set([computeContentHash(statement), legacyContentHash(statement)])) {
    const row = await find(hash, scope)
    if (row && same(row)) return row
  }
  return null
}
