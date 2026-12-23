import { createHash } from 'crypto'
import { loadEngrams, saveEngrams } from '../engrams.js'
import { RESERVED_STRUCTURED_DATA_KEYS } from '../enrich.js'
import { withLock } from '../file-lock.js'
import { isPersonalScope } from '../scope-util.js'
import type { Engram } from '../schemas/engram.js'

/**
 * Pack projection, scope gating, and version ordering (ADR-0007, #1023, #1024, #1026).
 */

export interface PackScopeGateResult {
  target_scope?: string
  global_engram_count: number
  flattened_scopes: string[]
}

export interface ProjectionDiff {
  pack: string
  target_scope?: string
  added: string[]
  removed: string[]
  modified: string[]
  unchanged: string[]
  flattened_scopes: string[]
}

const SEMVER_RE = /^v?(\d+)\.(\d+)(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/

interface ParsedSemver {
  major: number
  minor: number
  patch: number
  prerelease: string[]
}

function parseSemver(raw: string | undefined): ParsedSemver | null {
  if (!raw) return null
  const m = SEMVER_RE.exec(raw.trim())
  if (!m) return null
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: m[3] !== undefined ? Number(m[3]) : 0,
    prerelease: m[4] ? m[4].split('.') : [],
  }
}

function comparePrereleasePart(ai: string | undefined, bi: string | undefined): number {
  if (ai === bi) return 0
  if (ai === undefined) return -1
  if (bi === undefined) return 1
  const aNum = /^\d+$/.test(ai)
  const bNum = /^\d+$/.test(bi)
  if (aNum && bNum) return Number(ai) < Number(bi) ? -1 : 1
  if (aNum !== bNum) return aNum ? -1 : 1
  return ai < bi ? -1 : 1
}

function comparePrerelease(a: string[], b: string[]): number {
  if (a.length === 0 && b.length === 0) return 0
  if (a.length === 0) return 1
  if (b.length === 0) return -1
  const len = Math.max(a.length, b.length)
  for (let i = 0; i < len; i++) {
    const cmp = comparePrereleasePart(a[i], b[i])
    if (cmp !== 0) return cmp
  }
  return 0
}

/**
 * Compare two pack version strings by SemVer core precedence (build metadata ignored).
 * Returns -1 (a < b), 0 (equal), 1 (a > b), or null when either version fails to parse.
 */
export function comparePackVersions(a: string | undefined, b: string | undefined): number | null {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (!pa || !pb) return null
  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1
  return comparePrerelease(pa.prerelease, pb.prerelease)
}

function assertGlobalScopeAllowed(
  targetScope: string | undefined,
  personalScopes: string[],
  opts: { acceptGlobal?: boolean },
): void {
  if (targetScope && isPersonalScope(targetScope) && !opts.acceptGlobal) {
    throw new Error(
      `Refusing to install pack into personal-family scope "${targetScope}" without explicit acceptance. `
      + 'Pass --accept-global (acceptGlobal: true) to allow personal/global scope, or choose a shared --scope (e.g. project:myapp or group:acme/eng).',
    )
  }
  // Fail closed for every caller (#2070): no target scope means acceptGlobal is required.
  if (!targetScope && personalScopes.length > 0 && !opts.acceptGlobal) {
    const sample = personalScopes[0]
    throw new Error(
      `Pack ships ${personalScopes.length} engram(s) with personal scope "${sample}", which writes into your personal namespace. `
      + 'Pass --scope <scope> (e.g. --scope group:acme/engineering or --scope project:myapp) to assign a target scope, '
      + 'or pass --accept-global (accept_global: true) to accept global scope explicitly.',
    )
  }
}

/**
 * Enforce #1024: a pack cannot silently put engrams into personal/global scope without explicit acceptance.
 *
 * The gate is unconditional (#2070) for installs and updates through `_installPackDir`,
 * whichever entry point called. `acceptGlobal: true` is the only opt-out, for trusted
 * callers such as the bundled packs `plur init` installs. `requireScope` is deprecated
 * and ignored. Re-projecting pack directories already present under packs/ (legacy
 * migration, feedback on an unprojected pack) does not come through here, so a pack
 * that arrived outside install (copied by hand, or via shared sync) is not gated.
 */
export function checkPackGlobalScopeGate(
  engrams: ReadonlyArray<{ scope?: string }>,
  opts: { scope?: string; acceptGlobal?: boolean; /** @deprecated ignored since #2070; the gate always runs */ requireScope?: boolean },
): PackScopeGateResult {
  const rawScope = opts.scope
  const targetScope = rawScope !== undefined ? rawScope.trim() : undefined
  if (rawScope !== undefined && !targetScope) {
    throw new Error('Target scope cannot be empty — pass a scope such as "project:myapp" or "group:acme/eng".')
  }
  const personalScopes = engrams.map(e => e.scope ?? 'global').filter(s => isPersonalScope(s))
  assertGlobalScopeAllowed(targetScope, personalScopes, opts)
  const flattened = targetScope
    ? [...new Set(engrams.map(e => e.scope ?? 'global').filter(s => s !== targetScope))].sort()
    : []
  return {
    ...(targetScope ? { target_scope: targetScope } : {}),
    global_engram_count: personalScopes.length,
    flattened_scopes: flattened,
  }
}

function stripTransientKeys(row: Engram): Engram {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(row)) {
    if (!k.startsWith('_')) out[k] = v
  }
  return out as unknown as Engram
}

const SIGNATURE_FIELDS = [
  'statement', 'type', 'scope', 'domain', 'rationale', 'tags', 'contraindications',
  'commitment', 'claim_class', 'structured_data', 'visibility', 'verticals',
  'epistemic', 'reconsider_when', 'measured_under', 'pack',
] as const

function contentSignature(e: Engram): string {
  const row = e as unknown as Record<string, unknown>
  return JSON.stringify(SIGNATURE_FIELDS.map(k => (k === 'tags' || k === 'contraindications') ? (row[k] ?? []) : (row[k] ?? null)))
}

const COMMITMENT_RANK: Record<string, number> = {
  draft: 0,
  exploring: 1,
  leaning: 2,
  decided: 3,
}

function clampPackCommitment(c: Engram['commitment']): Engram['commitment'] {
  return c === 'locked' ? 'decided' : c
}

function preservePromotedCommitment(
  baseCommitment: Engram['commitment'],
  existingCommitment: Engram['commitment'],
): Engram['commitment'] {
  const b = clampPackCommitment(baseCommitment)
  const e = clampPackCommitment(existingCommitment)
  if (!e) return b
  if (!b) return e
  return (COMMITMENT_RANK[e] ?? -1) > (COMMITMENT_RANK[b] ?? -1) ? e : b
}

export function packDirOfProjectedRow(row: Engram): string | undefined {
  const sd = row.structured_data
  if (!sd || typeof sd !== 'object' || Array.isArray(sd)) return undefined
  const dir = (sd as Record<string, unknown>)._pack_dir
  return typeof dir === 'string' && dir.length > 0 ? dir : undefined
}

function matchesProjectedPackOwner(row: Engram, packName: string, packDir?: string): boolean {
  const rowDir = packDirOfProjectedRow(row)
  if (packDir && rowDir) return rowDir === packDir
  if (rowDir && !packDir) return false
  return row.pack === packName
}

function packTombstoneReason(e: Engram): string | undefined {
  const tb = e.structured_data?.pack_tombstone
  if (!tb || typeof tb !== 'object' || Array.isArray(tb)) return undefined
  const reason = (tb as Record<string, unknown>).reason
  return typeof reason === 'string' ? reason : undefined
}

function withoutPackTombstone(sd: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!sd || !('pack_tombstone' in sd)) return sd
  const rest = { ...sd }
  delete rest.pack_tombstone
  return Object.keys(rest).length > 0 ? rest : undefined
}

function withPackTombstone(e: Engram, nowIso: string, reason: string): Engram {
  return {
    ...e,
    status: 'retired',
    updated_at: nowIso,
    structured_data: {
      ...(e.structured_data ?? {}),
      pack_tombstone: { retired_at: nowIso, reason },
    },
  }
}

function sanitizeIncomingPackSd(
  sd: Record<string, unknown> | undefined,
  extraReserved?: ReadonlySet<string>,
): Record<string, unknown> | undefined {
  if (!sd || typeof sd !== 'object' || Array.isArray(sd)) return undefined
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(sd)) {
    if (k.startsWith('_') || RESERVED_STRUCTURED_DATA_KEYS.has(k) || extraReserved?.has(k)) continue
    out[k] = v
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function preserveHostPackSd(
  sd: Record<string, unknown> | undefined,
  extraReserved?: ReadonlySet<string>,
): Record<string, unknown> | undefined {
  if (!sd || typeof sd !== 'object' || Array.isArray(sd)) return undefined
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(sd)) {
    if (k.startsWith('_') || RESERVED_STRUCTURED_DATA_KEYS.has(k) || extraReserved?.has(k)) {
      out[k] = v
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function stripSec3HostFields(row: Engram): void {
  const rec = row as Record<string, unknown>
  delete rec.pinned
  delete rec.pinned_tier
  delete rec.pinned_priority
  delete rec.locked_at
  delete rec.locked_reason
}

export function buildProjectedEngram(
  incoming: Engram,
  packName: string,
  targetScope: string | undefined,
  existing?: Engram,
  opts?: { packDir?: string; explicitScope?: boolean; extraReservedKeys?: ReadonlySet<string> },
): { row: Engram; reactivated: boolean } {
  const clean = stripTransientKeys(incoming)
  const incomingSd = sanitizeIncomingPackSd(clean.structured_data, opts?.extraReservedKeys)
  const nextScope = targetScope ?? clean.scope
  const packDir = opts?.packDir ?? (existing ? packDirOfProjectedRow(existing) : undefined)
  const baseSd = packDir
    ? { ...(incomingSd ?? {}), _pack_dir: packDir }
    : incomingSd
  const base: Engram = {
    ...clean,
    pack: packName,
    scope: nextScope,
    commitment: clampPackCommitment(clean.commitment),
    ...(baseSd !== undefined ? { structured_data: baseSd } : { structured_data: undefined }),
  }
  stripSec3HostFields(base)
  if (!existing) return { row: base, reactivated: false }

  const tombstone = packTombstoneReason(existing)
  const wasPackRetired = existing.status === 'retired' && typeof tombstone === 'string' && tombstone.startsWith('pack_')
  const keepManualRetirement = existing.status === 'retired' && !wasPackRetired
  const existingSdRaw = wasPackRetired ? withoutPackTombstone(existing.structured_data) : existing.structured_data
  const existingHostSd = preserveHostPackSd(existingSdRaw, opts?.extraReservedKeys)
  const mergedSdObj = (existingHostSd || base.structured_data)
    ? { ...(existingHostSd ?? {}), ...(base.structured_data ?? {}) }
    : undefined
  const cleanedSd = wasPackRetired ? withoutPackTombstone(mergedSdObj) : mergedSdObj
  const wasRescoped = Boolean(existing.structured_data && (existing.structured_data as Record<string, unknown>)._rescoped)
  const finalScope = wasRescoped && !opts?.explicitScope ? existing.scope : nextScope

  const merged: Engram = {
    ...base,
    scope: finalScope,
    commitment: preservePromotedCommitment(base.commitment, existing.commitment),
    feedback_signals: existing.feedback_signals,
    activation: existing.activation,
    injection_count: existing.injection_count,
    ...(existing.usage !== undefined ? { usage: existing.usage } : {}),
    ...(cleanedSd !== undefined ? { structured_data: cleanedSd } : { structured_data: undefined }),
    status: keepManualRetirement ? 'retired' : 'active',
  }
  return { row: merged, reactivated: wasPackRetired }
}

function retireDepartedPackRows(
  nextRows: Engram[],
  packName: string,
  incomingIds: ReadonlySet<string>,
  nowIso: string,
  retireReason: string,
  packDir?: string,
): string[] {
  const removed: string[] = []
  for (let i = 0; i < nextRows.length; i++) {
    const r = nextRows[i]
    if (!matchesProjectedPackOwner(r, packName, packDir) || r.status === 'retired' || incomingIds.has(r.id)) continue
    nextRows[i] = withPackTombstone(r, nowIso, retireReason)
    removed.push(r.id)
  }
  return removed
}

function resolveIncomingPackId(
  inc: Engram,
  nextRows: readonly Engram[],
  indexById: ReadonlyMap<string, number>,
  packDir: string | undefined,
): Engram {
  if (!packDir) return inc
  const rawIdx = indexById.get(inc.id)
  if (rawIdx === undefined) return inc
  const existingDir = packDirOfProjectedRow(nextRows[rawIdx])
  if (!existingDir || existingDir === packDir) return inc
  const tag = createHash('sha256').update(packDir).digest('hex').slice(0, 8)
  return { ...inc, id: `${inc.id}-dir-${tag}` }
}

/**
 * Project incoming guarded/namespaced pack engrams into a copy of `rows`.
 * Preserves accumulated feedback/activation/usage on surviving IDs and retires
 * departed IDs with a tombstone instead of deleting them.
 */
export function projectPackEngramsIntoRows(
  rows: readonly Engram[],
  packName: string,
  incoming: readonly Engram[],
  opts: {
    targetScope?: string
    nowIso: string
    retireReason?: string
    packDir?: string
    explicitScope?: boolean
    extraReservedKeys?: ReadonlySet<string>
  },
): { rows: Engram[]; diff: ProjectionDiff } {
  const nextRows = rows.map(r => ({ ...r }))
  const indexById = new Map(nextRows.map((r, i) => [r.id, i]))
  const incomingIds = new Set<string>()
  const added: string[] = []
  const modified: string[] = []
  const unchanged: string[] = []
  const flattened = opts.targetScope
    ? [...new Set(incoming.map(e => e.scope).filter(s => s !== opts.targetScope))].sort()
    : []
  const projOpts = { packDir: opts.packDir, explicitScope: opts.explicitScope, extraReservedKeys: opts.extraReservedKeys }

  for (const rawInc of incoming) {
    const inc = resolveIncomingPackId(rawInc, nextRows, indexById, opts.packDir)
    incomingIds.add(inc.id)
    const idx = indexById.get(inc.id)
    if (idx === undefined) {
      const { row } = buildProjectedEngram(inc, packName, opts.targetScope, undefined, projOpts)
      indexById.set(row.id, nextRows.length)
      nextRows.push(row)
      added.push(row.id)
      continue
    }
    const prev = nextRows[idx]
    const { row, reactivated } = buildProjectedEngram(inc, packName, opts.targetScope, prev, projOpts)
    nextRows[idx] = row
    if (reactivated) added.push(row.id)
    else if (contentSignature(prev) !== contentSignature(row)) modified.push(row.id)
    else unchanged.push(row.id)
  }

  const removed = retireDepartedPackRows(
    nextRows, packName, incomingIds, opts.nowIso, opts.retireReason ?? `pack_updated:${packName}`, opts.packDir,
  )
  const diff: ProjectionDiff = { pack: packName, added, removed, modified, unchanged, flattened_scopes: flattened }
  if (opts.targetScope) diff.target_scope = opts.targetScope
  return { rows: nextRows, diff }
}

/**
 * Retire all active projected engrams belonging to `packName` (scoped to `packDir` when provided) via tombstones.
 */
export function retirePackProjectionsInRows(
  rows: readonly Engram[],
  packName: string,
  nowIso: string,
  reason?: string,
  packDir?: string,
): { rows: Engram[]; retiredIds: string[] } {
  const retiredIds: string[] = []
  const retireReason = reason ?? `pack_uninstalled:${packName}`
  const nextRows = rows.map(r => {
    if (!matchesProjectedPackOwner(r, packName, packDir) || r.status === 'retired') return r
    retiredIds.push(r.id)
    return withPackTombstone(r, nowIso, retireReason)
  })
  return { rows: nextRows, retiredIds }
}

/**
 * Synchronously retire all active projected engrams for `packName` in `projPath`.
 */
export function retirePackProjectionsFileSync(
  projPath: string,
  packName: string,
  nowIso: string,
  packDir?: string,
): number {
  return withLock(projPath, () => {
    const rows = loadEngrams(projPath)
    const { rows: nextRows, retiredIds } = retirePackProjectionsInRows(rows, packName, nowIso, undefined, packDir)
    if (retiredIds.length === 0) return 0
    saveEngrams(projPath, nextRows, { allowShrink: false })
    return retiredIds.length
  })
}

export interface ProjectedPackMembership {
  ids: Set<string>
  packs: Set<string>
  dirs: Set<string>
}

/**
 * Track every pack and engram ID already projected into the projection store
 * (including retired rows so forgotten/uninstalled pack rows stay retired).
 * When `_pack_dir` is recorded on projected rows, ownership tracks by install dir
 * so parallel same-named packs never collide.
 */
export function projectedPackMembership(rows: readonly Engram[]): ProjectedPackMembership {
  const ids = new Set<string>()
  const packs = new Set<string>()
  const dirs = new Set<string>()
  for (const r of rows) {
    if (typeof r.pack === 'string' && r.pack.length > 0) {
      ids.add(r.id)
      const dir = packDirOfProjectedRow(r)
      if (dir) dirs.add(dir)
      else packs.add(r.pack)
    }
  }
  return { ids, packs, dirs }
}

export function isPackProjected(
  membership: ProjectedPackMembership | undefined,
  packName: string,
  packDir?: string,
): boolean {
  if (!membership) return false
  if (packDir && membership.dirs.has(packDir)) return true
  return membership.packs.has(packName)
}
