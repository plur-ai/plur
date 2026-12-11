import { createHash } from 'crypto'
import type { Engram } from './schemas/engram.js'
import { escapeRegExp } from './redact-token.js'

/**
 * Engram ID minting, duplicate resolution, namespacing, prefixes, and pack-ID
 * helpers (split from engrams.ts).
 */

/**
 * Ids carried by more than one entry, in first-occurrence order — the ONE
 * duplicate-id detector (backup gate, Postgres save/updateMany, PGLite index).
 * Entries without a string id are ignored here (the schema rejects them).
 */
export function duplicateEngramIds(entries: readonly unknown[]): string[] {
  const seen = new Set<string>()
  const dups = new Set<string>()
  for (const e of entries) {
    const id = (e as { id?: unknown } | null)?.id
    if (typeof id !== 'string' || id.length === 0) continue
    if (seen.has(id)) dups.add(id)
    else seen.add(id)
  }
  return [...dups]
}

/**
 * Key-sorted JSON: two records are "the same content" iff this is equal. Deliberately NOT the
 * shared `canonical-json.ts`: the id of a clashing copy is a hash of this text, every machine in a
 * git sync computes it, and machines on different versions must agree. So the bytes stay exactly
 * what 0.25.0 produced (keys in plain string order, a Date as `{}`).
 */
function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return '[' + v.map(canonicalJson).join(',') + ']'
  if (v !== null && typeof v === 'object') {
    const o = v as Record<string, unknown>
    return '{' + Object.keys(o).filter(k => o[k] !== undefined).sort()
      .map(k => JSON.stringify(k) + ':' + canonicalJson(o[k])).join(',') + '}'
  }
  return JSON.stringify(v) ?? 'null'
}

/** Whether two raw records carry the same content (key order ignored) — the "exact duplicate" test. */
export function sameEngramContent(a: unknown, b: unknown): boolean {
  return canonicalJson(a) === canonicalJson(b)
}

/** One id change made by {@link resolveDuplicateIds} (or by sync's restore). */
export interface IdRename { from: string; to: string }

/**
 * The fresh id a clashing copy gets: `<id>-D<8 hex of sha256(content)>`, plus `-2`, `-3`, … if taken.
 * Deterministic on purpose: several readers detect the same clash before anyone writes back, and all must arrive
 * at the same id. Keeps the original id as prefix and matches `^(ENG|ABS|META)-[A-Za-z0-9-]+$`.
 */
export function freshDuplicateId(id: string, entry: unknown, taken: ReadonlySet<string>): string {
  const h = createHash('sha256').update(canonicalJson(entry)).digest('hex').slice(0, 8)
  const base = `${id}-D${h}`
  let candidate = base
  for (let k = 2; taken.has(candidate); k++) candidate = `${base}-${k}`
  return candidate
}

/**
 * THE duplicate-id rule, shared by the loader, the PGLite index and the Postgres writer: keep both, rename one.
 * Two synced machines learning on the same day mint the same id, so clashes happen without manual edits.
 *
 * - The FIRST copy keeps the id; a later copy with different content gets {@link freshDuplicateId}.
 * - A later copy identical to a kept copy is dropped and counted in `exactDuplicates`.
 *
 * Pure. Callers record `renames` (`recordIdRenames`); `alsoTaken` reserves ids not in `entries`.
 */
export function resolveDuplicateIds<T extends { id: string }>(
  entries: readonly T[],
  alsoTaken: Iterable<string> = [],
): { engrams: T[]; renames: IdRename[]; exactDuplicates: number } {
  const taken = new Set<string>(alsoTaken)
  const repeated = new Set<string>()
  for (const e of entries) {
    if (taken.has(e.id)) repeated.add(e.id)
    taken.add(e.id)
  }
  // Canonical content is only needed for ids that occur more than once — the
  // common store has none, so a load pays one Set pass, not a re-serialisation
  // of every record.
  if (repeated.size === 0) return { engrams: [...entries], renames: [], exactDuplicates: 0 }
  const keptContent = new Map<string, string[]>()
  const engrams: T[] = []
  const renames: IdRename[] = []
  let exactDuplicates = 0
  for (const e of entries) {
    if (!repeated.has(e.id)) { engrams.push(e); continue }
    const content = canonicalJson(e)
    const prior = keptContent.get(e.id)
    if (!prior) {
      keptContent.set(e.id, [content])
      engrams.push(e)
    } else if (prior.includes(content)) {
      exactDuplicates++
    } else {
      const to = freshDuplicateId(e.id, e, taken)
      taken.add(to)
      prior.push(content)
      renames.push({ from: e.id, to })
      engrams.push({ ...e, id: to })
    }
  }
  return { engrams, renames, exactDuplicates }
}

/** An engram-id token (`ENG-…`, `ABS-…`, `META-…`) anywhere in a string. */
export const ENGRAM_ID_TOKEN = /\b(?:ENG|ABS|META)-[A-Za-z0-9-]+/g

/** Replace engram-id tokens in a record by `map` (old id -> new id), everywhere in it. */
export function renameEngramIdRefs(v: unknown, map: ReadonlyMap<string, string>): unknown {
  if (typeof v === 'string') return v.replace(ENGRAM_ID_TOKEN, m => map.get(m) ?? m)
  if (Array.isArray(v)) return v.map(x => renameEngramIdRefs(x, map))
  if (v !== null && typeof v === 'object') {
    return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, renameEngramIdRefs(x, map)]))
  }
  return v
}

/**
 * The id a pack row is loaded under: `<id>-pack-<pack slug>` (e.g. `ENG-2026-10-18-001-pack-deploy-tips`).
 * Pack ids are minted in the author's store and can equal (accidentally or on purpose) ids of my own memories, so
 * every read path namespaces them; two packs shipping one id also stay apart. Idempotent; fits the id alphabet.
 */
export function packEngramId(id: string, packName: string): string {
  const suffix = `-pack-${packIdSlug(packName)}`
  if (id.endsWith(suffix)) return id
  return `${id}${suffix}`
}

/**
 * The pack-name part of a pack id, one per pack name.
 *
 * A name already in slug form (`release-rules`) is used as it is. Any other
 * name (`Release Rules`, `release_rules`) is lowered to a slug and followed by
 * `--` and twelve hex digits of a SHA-256 digest of the exact name. A slug-form
 * name never contains `--`, so the two kinds cannot meet, and two other names
 * that lower to the same slug differ in the digest. Lowering alone would make
 * `Release Rules` and `release-rules` hand out one id for two packs' rows.
 */
function packIdSlug(packName: string): string {
  if (/^[a-z0-9]+(-[a-z0-9]+)*$/.test(packName)) return packName
  const digest = createHash('sha256').update(packName).digest('hex').slice(0, 12)
  return `${legacyPackIdSlug(packName)}--${digest}`
}

/** The pack-name part pack ids had before {@link packIdSlug}: the name lowered to a slug, nothing more. */
function legacyPackIdSlug(packName: string): string {
  return packName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'pack'
}

/**
 * The id a pack row had under the earlier pack-id scheme (lowered name, no
 * digest), given the row's current pack id. Null when the two schemes agree,
 * which is every pack whose name is already in slug form.
 *
 * Ids of the earlier form were handed out (lookups, my memories' relations,
 * receipts) and are not rewritten anywhere, so readers resolve them with
 * {@link matchLegacyPackId}.
 */
export function legacyPackEngramId(packRowId: string, packName: string): string | null {
  const current = `-pack-${packIdSlug(packName)}`
  const legacy = `-pack-${legacyPackIdSlug(packName)}`
  if (current === legacy) return null
  const original = packRowId.endsWith(current) ? packRowId.slice(0, -current.length) : packRowId
  return original.endsWith(legacy) ? original : `${original}${legacy}`
}

/**
 * The one pack row an id of the earlier pack-id form names, or null.
 *
 * Only for an id NO loaded row carries exactly: a current id always wins, so
 * the slug-form pack `release-rules`, whose id never changed, keeps
 * `…-pack-release-rules` even beside a `Release Rules` pack that had the same
 * id before. When two pack rows answer to one earlier id (`Release Rules` and
 * `release_rules` both lowered to `release-rules`), it names neither: that id
 * was already shared by both packs, and picking one would hand out the other
 * pack's text under it.
 */
export function matchLegacyPackId<T extends { id: string }>(
  rows: ReadonlyArray<{ row: T; pack: string }>,
  id: string,
): T | null {
  if (!id.includes('-pack-')) return null
  if (rows.some(r => r.row.id === id)) return null
  const hits = rows.filter(r => legacyPackEngramId(r.row.id, r.pack) === id)
  return hits.length === 1 ? hits[0].row : null
}

/**
 * A pack's rows as read paths hand them out: each under {@link packEngramId}, with every reference to ANOTHER ROW
 * OF THE SAME PACK (relations, associations, `derived_from`, `abstract`) rewritten too, so supersession and lookup
 * inside the pack keep working. References to ids the pack does not ship are left alone. Returns copies; the pack
 * file is never touched, so feedback write-back keeps the author's ids.
 */
export function namespacePackEngrams(engrams: Engram[], packName: string): Engram[] {
  const own = new Set(engrams.map(e => e.id))
  const ref = (target: string): string => own.has(target) ? packEngramId(target, packName) : target
  const refs = (list: unknown): unknown => Array.isArray(list) ? list.map(t => typeof t === 'string' ? ref(t) : t) : list
  return engrams.map(e => {
    const out: Engram = { ...e, id: packEngramId(e.id, packName) }
    if (e.relations) {
      const rel: Record<string, unknown> = { ...e.relations }
      for (const k of Object.keys(rel)) rel[k] = refs(rel[k])
      out.relations = rel as Engram['relations']
    }
    if (Array.isArray(e.associations)) {
      out.associations = e.associations.map(a => a && a.target_type === 'engram' && typeof a.target === 'string'
        ? { ...a, target: ref(a.target) }
        : a)
    }
    if (typeof e.derived_from === 'string') out.derived_from = ref(e.derived_from)
    if (typeof e.abstract === 'string') out.abstract = ref(e.abstract)
    return out
  })
}

/**
 * Namespace a store-local id the way read paths hand it back (`ENG-{storePrefix(scope)}-…`), so a write returns
 * an id a read could produce. Idempotent; an id with this scope's legacy prefix ({@link legacyStorePrefix}) is
 * upgraded rather than wrapped twice.
 */
export function namespaceEngramId(id: string, scope: string): string {
  const prefix = storePrefix(scope)
  if (new RegExp(`^(ENG|ABS|META)-${escapeRegExp(prefix)}-`).test(id)) return id
  const legacy = new RegExp(`^(ENG|ABS|META)-${escapeRegExp(legacyStorePrefix(scope))}-(?=\\d{4}-)`)
  if (legacy.test(id)) return id.replace(legacy, `$1-${prefix}-`)
  return id.replace(/^(ENG|ABS|META)-/, `$1-${prefix}-`)
}

/**
 * The store prefix of a namespaced id and its bare form, or null for an id
 * that carries none. Both prefix forms parse: the current eleven letters and
 * the legacy three-letter form. A store prefix is always
 * followed by the four-digit year of the id it wraps, which is what tells it
 * apart from a bare id (`ENG-2026-…`) or a pack id.
 */
export function parseNamespacedId(id: string, anyTail = false): { kind: string; prefix: string; bare: string } | null {
  // `anyTail`: accept any id after the prefix, for callers that then check the
  // prefix against a CONFIGURED store's (server ids are dated, test stubs and
  // some older servers' are not). Never for stripping blind — a pack id like
  // `ENG-PACK-EM-006` parses that way too.
  const m = (anyTail ? /^(ENG|ABS|META)-([A-Z]{2,11})-(?=[A-Za-z0-9])/ : /^(ENG|ABS|META)-([A-Z]{2,11})-(?=\d{4}-)/).exec(id)
  if (!m) return null
  return { kind: m[1], prefix: m[2], bare: `${m[1]}-${id.slice(m[0].length)}` }
}

/**
 * Strip any store namespace prefix from an ID to obtain its bare form.
 * E.g. 'ENG-GPLKQZA-2026-08-13-025' -> 'ENG-2026-08-13-025'. The legacy
 * three-letter form ('ENG-GPL-2026-08-13-025') strips the same way.
 */
export function bareEngramId(id: string): string {
  return parseNamespacedId(id)?.bare ?? id
}

/**
 * The legacy three-letter store prefix
 * (e.g. 'datafund' → 'DFU', 'project:myapp' → 'PMY').
 *
 * Lossy: every `group:<org>/<team>` scope of one org gets the same one, so two
 * team stores minting the same server id on the same day would hand out one
 * namespaced id for two engrams. Kept only to READ ids in
 * that form — history, injection records and ids an agent still holds — never
 * to mint one.
 */
export function legacyStorePrefix(scope: string): string {
  const parts = scope.split(/[:\-_./]/).filter(Boolean)
  if (parts.length >= 2) {
    // Multi-part: first char of part1 + first 2 chars of part2
    const p2 = parts[1]
    return (parts[0][0] + p2[0] + (p2[1] || p2[0])).toUpperCase()
  }
  // Single word: first + middle + last char
  const w = parts[0] || scope
  if (w.length >= 3) return (w[0] + w[Math.floor(w.length / 2)] + w[w.length - 1]).toUpperCase()
  // Very short: pad with repeat
  return (w[0] + (w[1] || w[0]) + (w[2] || w[0])).toUpperCase()
}

/**
 * A store's namespace prefix: the three letters of {@link legacyStorePrefix} plus eight letters of SHA-256(scope),
 * so scopes sharing three letters still differ. Derived from the scope alone because every id path holds the scope
 * but not always the store entry. Two stores with the SAME scope share a prefix; action paths resolve to the one
 * store holding the row and refuse ambiguity. Letters only, to keep matching `^(ENG|ABS|META)-[A-Za-z0-9-]+$`.
 */
export function storePrefix(scope: string): string {
  const digest = createHash('sha256').update(scope).digest()
  let tag = ''
  // Eight letters (26^8 ≈ 2·10^11 per three-letter bucket): a collision among
  // 100k scopes of one org is about 2%, so configured scopes are still checked
  // for one (`Plur._sharedPrefixScopes`) and refused for actions by id.
  for (let i = 0; i < 8; i++) tag += String.fromCharCode(65 + (digest[i] % 26))
  return legacyStorePrefix(scope) + tag
}

/**
 * Today's id prefix `ENG-YYYY-MM-DD-`, shared by {@link generateEngramId} and `PrimaryStore.nextEngramId`.
 * New local ids are always minted in the full-date form; the legacy compact form is read but never minted.
 */
export function engramIdDatePrefix(now: Date = new Date()): string {
  return `ENG-${now.toISOString().slice(0, 10)}-`
}

/**
 * Generate the next local engram id: `ENG-YYYY-MM-DD-NNN` (same shape as server-minted ids). The legacy
 * `ENG-YYYY-MMDD-NNN` form is still parsed (spec/ENGRAM-STANDARD-v1.md §3.3) and counted in the day's sequence,
 * but never minted.
 */
export function generateEngramId(existing: Engram[], alsoAllocated: Iterable<string> = [], now: Date = new Date()): string {
  const day = now.toISOString().slice(0, 10) // YYYY-MM-DD
  const prefix = `ENG-${day}-`
  // Legacy compact form: ENG-YYYYMMDD → ENG-YYYY-MMDD-
  const legacyPrefix = `ENG-${day.slice(0, 4)}-${day.slice(5, 7)}${day.slice(8, 10)}-`
  const suffixOf = (id: string): number | null => {
    const p = id.startsWith(prefix) ? prefix : id.startsWith(legacyPrefix) ? legacyPrefix : null
    if (p === null) return null
    const n = parseInt(id.slice(p.length), 10)
    return isNaN(n) ? null : n
  }
  let max = 0
  for (const e of existing) {
    const n = suffixOf(e.id)
    if (n !== null && n > max) max = n
  }
  // Also count ids minted earlier that are no longer in the corpus (`compact()` frees ids): reusing one would merge
  // two engrams' history, restore diffs and `supersedes` edges. Callers pass ids from the append-only history log.
  // Purely additive — it can only raise `max`, so an incomplete list never causes a new collision.
  for (const id of alsoAllocated) {
    const n = suffixOf(id)
    if (n !== null && n > max) max = n
  }
  return `${prefix}${String(max + 1).padStart(3, '0')}`
}
