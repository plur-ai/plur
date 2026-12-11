/**
 * Outbox per-entry push claims (`O_EXCL` lock/takeover/release protocol) and
 * local->server id-map persistence (`cache/outbox-id-map.json`).
 *
 * Per-entry claims are the single duplicate-push guard across processes and
 * concurrent flushes / background pushes. Every ownership decision is made by
 * exclusive link/create, never read-compare-rename.
 */
import { randomUUID } from 'crypto'
import * as fs from 'fs'
import { hostname } from 'os'
import { basename, dirname, join } from 'path'
import { logger } from './logger.js'
import {
  OUTBOX_CLAIM_LEASE_MS,
  OUTBOX_CLAIM_MAX_AGE_MS,
  OUTBOX_ID_MAP_MAX,
  OUTBOX_TAKEOVER_MAX_DEPTH,
  outboxClaimTag,
  pidAlive,
} from './plur/helpers.js'
import { makeStoreDir, newFileMode } from './store-access.js'

export interface OutboxIdMapEntry {
  server_id: string
  url: string
  at: number
  shared?: true
}

export type OutboxIdMap = Record<string, OutboxIdMapEntry>

export function outboxClaimPath(claimsDir: string, id: string): string {
  return join(claimsDir, `${id.replace(/[^\w.-]/g, '_')}.json`)
}

/**
 * True while a claim is still held by a live writer:
 * - Same host: held while its process is alive, up to OUTBOX_CLAIM_MAX_AGE_MS.
 * - Another host: held while `until` is in the future (bounded against clock skew).
 */
export function isOutboxClaimHeld(
  held: { pid?: number; host?: string; until?: number; at?: number },
  now: number,
): boolean {
  if (held.host === hostname()) {
    if (typeof held.pid !== 'number' || !pidAlive(held.pid)) return false
    const at = typeof held.at === 'number'
      ? held.at
      : typeof held.until === 'number' ? held.until - OUTBOX_CLAIM_LEASE_MS : undefined
    if (at === undefined) return false
    const age = now - at
    return age >= -OUTBOX_CLAIM_LEASE_MS && age < OUTBOX_CLAIM_MAX_AGE_MS
  }
  return typeof held.until === 'number' && held.until > now
    && held.until - now <= 2 * OUTBOX_CLAIM_LEASE_MS
}

/** ISO expiry timestamp of the live claim on `id`, or undefined when free/lapsed. */
export function outboxClaimUntil(claimsDir: string, id: string, now: number): string | undefined {
  try {
    const held = JSON.parse(fs.readFileSync(outboxClaimPath(claimsDir, id), 'utf8')) as {
      pid?: number; host?: string; until?: number; at?: number
    }
    if (!isOutboxClaimHeld(held, now) || typeof held.until !== 'number') return undefined
    return new Date(held.until).toISOString()
  } catch {
    return undefined
  }
}

/**
 * Take the exclusive push claim on an outbox entry.
 * Fails closed and never throws: an unrecordable claim returns `busy` with the
 * error rather than risking a duplicate push.
 */
export function claimOutboxEntry(
  claimsDir: string,
  claimTokens: Map<string, string>,
  id: string,
  keyFor: () => string,
): { status: 'busy'; error?: string } | { status: 'claimed'; key: string } {
  const path = outboxClaimPath(claimsDir, id)
  const readRaw = (at: string): string | undefined => {
    try { return fs.readFileSync(at, 'utf8') } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw err
    }
  }
  const removeQuietly = (at: string): void => {
    try { fs.rmSync(at, { force: true }) } catch (err) {
      logger.warning(`[plur:outbox] could not remove ${at}: ${(err as Error).message}`)
    }
  }
  const heldBy = (raw: string, file: string): boolean => {
    let held: { pid?: number; host?: string; until?: number; at?: number }
    try { held = JSON.parse(raw) } catch {
      // Unreadable / half-written claim: live while younger than lease, lapsed after.
      try { return Date.now() - fs.statSync(file).mtimeMs < OUTBOX_CLAIM_LEASE_MS } catch { return false }
    }
    return isOutboxClaimHeld(held ?? {}, Date.now())
  }
  const publishExclusive = (target: string, body: string): boolean => {
    const tmp = `${target}.${process.pid}.${randomUUID()}.tmp`
    try {
      fs.writeFileSync(tmp, body, { mode: newFileMode(tmp) })
      fs.linkSync(tmp, target)
      return true
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'EEXIST') return false
      if (code === 'EPERM' || code === 'ENOTSUP' || code === 'ENOSYS') {
        try { fs.writeFileSync(target, body, { flag: 'wx', mode: newFileMode(target) }); return true } catch (e) {
          if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false
          throw e
        }
      }
      throw err
    } finally {
      removeQuietly(tmp)
    }
  }

  try {
    makeStoreDir(claimsDir)
    const stale = readRaw(path)
    if (stale !== undefined && heldBy(stale, path)) return { status: 'busy' }
    const key = keyFor()
    const token = randomUUID()
    const at = Date.now()
    const owner = { token, pid: process.pid, host: hostname(), at, until: at + OUTBOX_CLAIM_LEASE_MS }
    const body = JSON.stringify({ key, ...owner })
    if (stale === undefined) {
      if (!publishExclusive(path, body)) return { status: 'busy' }
      claimTokens.set(id, token)
      return { status: 'claimed', key }
    }

    // Takeover: win the O_EXCL marker for this exact stale claim.
    const passed: string[] = []
    let marker = `${path}.takeover-${outboxClaimTag(stale)}`
    let won = false
    for (let depth = 0; depth < OUTBOX_TAKEOVER_MAX_DEPTH; depth++) {
      if (publishExclusive(marker, JSON.stringify(owner))) { won = true; break }
      const m = readRaw(marker)
      if (m === undefined || heldBy(m, marker)) return { status: 'busy' }
      passed.push(marker)
      marker = `${marker}-${outboxClaimTag(m)}`
    }
    if (!won) return { status: 'busy' }

    let changedHands = false
    try {
      if (readRaw(path) !== stale) { changedHands = true; return { status: 'busy' } }
      const tmp = `${path}.${process.pid}.${token}.tmp`
      try {
        fs.writeFileSync(tmp, body, { mode: newFileMode(tmp) })
        fs.renameSync(tmp, path)
      } catch (err) {
        removeQuietly(tmp)
        throw err
      }
      changedHands = true
      claimTokens.set(id, token)
      return { status: 'claimed', key }
    } finally {
      removeQuietly(marker)
      if (changedHands) for (const p of passed) removeQuietly(p)
    }
  } catch (err) {
    const error = (err as Error).message
    logger.warning(`[plur:outbox] could not record a push claim for ${id}: ${error}. Not pushed now; it stays queued for the next flush.`)
    return { status: 'busy', error }
  }
}

/**
 * Release a claim owned by this instance's token and reap stale takeover
 * markers whose guarded claim is no longer current. Never throws.
 */
export function releaseOutboxClaim(
  claimsDir: string,
  claimTokens: Map<string, string>,
  id: string,
): void {
  const path = outboxClaimPath(claimsDir, id)
  const token = claimTokens.get(id)
  claimTokens.delete(id)
  try {
    const held = JSON.parse(fs.readFileSync(path, 'utf8')) as { pid?: number; host?: string; token?: string }
    if (token !== undefined && held.token === token && held.pid === process.pid && held.host === hostname()) {
      fs.rmSync(path, { force: true })
    }
  } catch { /* already gone */ }
  try {
    let current: string | undefined
    try { current = outboxClaimTag(fs.readFileSync(path, 'utf8')) } catch { /* no claim now */ }
    const prefix = `${basename(path)}.takeover-`
    for (const f of fs.readdirSync(claimsDir)) {
      if (!f.startsWith(prefix) || f.endsWith('.tmp')) continue
      if (f.slice(prefix.length).split('-')[0] !== current) fs.rmSync(join(claimsDir, f), { force: true })
    }
  } catch { /* best effort */ }
}

/** Diagnostic check for doctor: ensures claimsDir exists and is writable. */
export function outboxClaimsProblem(claimsDir: string): string | undefined {
  try {
    makeStoreDir(claimsDir)
    fs.accessSync(claimsDir, fs.constants.W_OK)
    return undefined
  } catch (err) {
    return (err as Error).message
  }
}

/** Read the persisted local->server id map. Never throws; `{}` on any error. */
export function readOutboxIdMap(mapPath: string): OutboxIdMap {
  try {
    const raw = JSON.parse(fs.readFileSync(mapPath, 'utf8')) as unknown
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      return raw as OutboxIdMap
    }
  } catch { /* absent or corrupt — cache miss */ }
  return {}
}

/** Persist local->server id mappings, bounded at OUTBOX_ID_MAP_MAX. Never throws. */
export function writeOutboxIdMap(mapPath: string, entries: OutboxIdMap): void {
  try {
    const ids = Object.keys(entries)
    if (ids.length > OUTBOX_ID_MAP_MAX) {
      const keep = ids
        .sort((a, b) => (entries[b].at ?? 0) - (entries[a].at ?? 0))
        .slice(0, OUTBOX_ID_MAP_MAX)
      const trimmed: OutboxIdMap = {}
      for (const id of keep) trimmed[id] = entries[id]
      entries = trimmed
    }
    makeStoreDir(dirname(mapPath))
    fs.writeFileSync(mapPath, JSON.stringify(entries), { encoding: 'utf8', mode: newFileMode(mapPath) })
  } catch { /* derived state — never fail a flush */ }
}
