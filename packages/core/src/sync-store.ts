/**
 * The merge of a sync, on records in memory. Three versions go in: `base`, what
 * this machine and the remote last had in common; `live`, the files here, with
 * everything that never leaves this machine; `theirs`, the remote's. Two come
 * out: what the files here become, and what the repository becomes.
 *
 * On a shared remote the repository is the remote's rows plus this user's
 * shareable changes. A row leaves it through a forget, or when its author
 * withdraws it; anything else in it, whatever its scope or marks, is left
 * alone. What comes from it is read through {@link asReceived}.
 */
import { ENGRAM_ID_TOKEN, freshDuplicateId, renameEngramIdRefs, sameEngramContent, type IdRename } from './engrams.js'
import { mergeRecordLists, mergeReview, mergeValue, onePerReviewPair, renameSiblingClashes, same } from './sync-merge.js'
import { idOf, isMovedAway, isOther, withUniqueIds } from './sync-loss.js'
import { asReceived, withLinksInside } from './sync-shared.js'

export interface Versions { base: unknown[]; live: unknown[]; theirs: unknown[] }

export interface StoreRules {
  shared: boolean
  /** Does this remote receive the row? */
  keep(row: unknown): boolean
  /** Did this user write it? */
  mine(row: unknown): boolean
  /** Was it saved on this machine? */
  savedHere(row: unknown): boolean
  /** Is it on record that this machine removed it, and how? */
  removedHere(row: unknown): 'forgotten' | 'moved' | null
  /** Is it waiting in this machine's queue for a team server? It has left engrams.yaml, and is not gone. */
  waiting(row: unknown): boolean
  /** The row without what extensions keep on it (a shared remote). */
  bare(row: unknown): unknown
}

export interface StoreMerge {
  live: unknown[]
  repo: unknown[]
  /** Memories of this machine given a fresh id, because the remote has another under theirs. */
  renames: IdRename[]
  /** Second memories under one id in one file, given a fresh id. */
  split: IdRename[]
  /** Memories the files here lose, and memories the repository loses with no record. */
  goneHere: unknown[]
  goneThere: unknown[]
  /** Ids the repository loses on purpose. */
  removed: Set<string>
  /** Ids of the remote's and the base's rows that are used here. */
  acceptedTheirs: Set<string>
  acceptedBase: Set<string>
  /** Ids that wait in the queue for a team server; the repository keeps them. */
  waiting: Set<string>
  /** Texts changed on both sides, where one was taken. */
  conflicts: Array<{ id: string; field: string; kept: unknown; other: string }>
}

type Row = Record<string, unknown>
/** What decides whether a waiting memory may still be sent. */
const DELIVERY = ['status', 'scope', 'visibility', 'readers']

const byId = (rows: readonly unknown[]): Map<string, unknown> => new Map(rows.flatMap(r => { const id = idOf(r); return id === undefined ? [] : [[id, r] as const] }))

/** Two rows under an id neither side had before: one memory when the words are the same and the time does not speak against it. */
function sameMemory(a: unknown, b: unknown): boolean {
  if (sameEngramContent(a, b)) return true
  const [x, y] = [a, b] as Array<{ statement?: unknown; created_at?: unknown }>
  return typeof x?.statement === 'string' && x.statement === y?.statement && (x.created_at ?? y.created_at) === (y.created_at ?? x.created_at)
}

export function mergeStore(v: Versions, rules: StoreRules): StoreMerge {
  const { shared, keep, mine } = rules
  const [base, theirs, unique] = [v.base, v.theirs, v.live].map(withUniqueIds)
  const T = byId(theirs.rows)
  const fresh = new Map<string, string[]>()
  for (const id of T.keys()) {
    const old = /^(.+)-D[0-9a-f]{8}(?:-\d+)?$/.exec(id)?.[1]
    if (old !== undefined) fresh.set(old, [...(fresh.get(old) ?? []), id])
  }
  const underFreshId = (id: string, row: unknown, has: ReadonlyMap<string, unknown>) => (fresh.get(id) ?? []).find(x => !has.has(x) && sameMemory({ ...(T.get(x) as object), id }, row))
  // An older PLUR can give a memory both sides had a fresh id, and its own id to another: it is followed.
  const map = new Map<string, string>()
  const had = byId(base.rows)
  for (const [id, row] of had) {
    const to = T.has(id) && isOther(row, T.get(id)) ? underFreshId(id, row, had) : undefined
    if (to !== undefined) map.set(id, to)
  }
  const follow = (rows: readonly unknown[]) => map.size > 0 ? rows.map(r => renameEngramIdRefs(r, map)) : rows
  const B = byId(follow(base.rows))
  const ours = unique.rows.map(r => map.has(String(idOf(r))) && !isOther(r, had.get(String(idOf(r)))) ? renameEngramIdRefs(r, map) : r)
  // A row without an id is kept as it is, on the side or sides that have it.
  const odd = (rows: readonly unknown[]) => rows.filter(r => idOf(r) === undefined)

  const received = (rows: ReadonlyMap<string, unknown>, prior: ReadonlyMap<string, unknown>): Map<string, unknown> => {
    if (!shared) return new Map(rows)
    const ids = new Set([...rows].filter(([id, r]) => asReceived(r, prior.get(id), new Set()) !== undefined).map(([id]) => id))
    return new Map([...ids].map(id => [id, asReceived(rows.get(id), prior.get(id), ids)] as const))
  }
  const b_ = received(B, new Map())
  const t_ = received(T, b_)

  // Fresh ids for memories of this machine whose id is another memory there.
  const taken = new Set([...B.keys(), ...T.keys(), ...ours.map(r => String(idOf(r)))])
  const clashes = new Set<string>()
  for (const row of ours) {
    const id = idOf(row)
    if (id === undefined) continue
    // The same memory as before, kept here only, while the id went to another one there.
    const apart = b_.has(id) && t_.has(id) && !keep(row) && (row as { status?: unknown }).status !== 'retired' && isOther(row, t_.get(id)) && (!shared || mine(row))
    const clash = B.has(id) ? (b_.has(id) ? apart || isOther(b_.get(id), row) : T.has(id) && keep(row) && isOther(B.get(id), row))
      : T.has(id) && (t_.has(id) || keep(row)) && !sameMemory(t_.get(id) ?? T.get(id), row) && !rules.savedHere(T.get(id))
    if (!clash) continue
    // A sync that was stopped after its push has given it one already.
    const to = underFreshId(id, row, B) ?? freshDuplicateId(id, row, taken)
    taken.add(to)
    map.set(id, to)
    if (!apart) clashes.add(id)
  }
  // References follow, but not one that came with the row: it means the other memory.
  const L = byId(clashes.size === 0 ? follow(ours) : ours.map(row => {
    const id = String(idOf(row))
    const came = `${JSON.stringify(B.get(id)) ?? ''} ${clashes.has(id) ? '' : JSON.stringify(T.get(id)) ?? ''}`.match(ENGRAM_ID_TOKEN) as string[] | null ?? []
    return renameEngramIdRefs(row, new Map([...map].filter(([x]) => x === id || !clashes.has(x) || !came.includes(x))))
  }))

  const inside = new Set([...t_.keys(), ...[...L].filter(([, r]) => keep(r)).map(([id]) => id)])
  const project = (row: unknown): unknown => shared ? withLinksInside(rules.bare(row), inside) : row
  const out: StoreMerge = {
    live: [], repo: [], split: [...unique.renames, ...theirs.renames], goneHere: [], goneThere: [], removed: new Set(),
    renames: [...map].map(([from, to]) => ({ from, to })), acceptedTheirs: new Set(t_.keys()), acceptedBase: new Set(b_.keys()), waiting: new Set(), conflicts: [],
  }
  const here = (row: unknown) => { if (row !== undefined) out.live.push(row) }
  const there = (row: unknown) => { out.repo.push(row) }

  for (const id of new Set([...T.keys(), ...L.keys()])) {
    const l = L.get(id), b = b_.get(id), raw = T.get(id), t = t_.get(id)
    if (l === undefined) {
      const removed = b === undefined ? null : rules.removedHere(b)
      // Also when the id went to another memory: what was removed here is the one before it.
      if (b === undefined || t === undefined || isOther(b, t)) { here(t); there(raw) }
      else if (rules.waiting(b)) {
        there(raw)
        out.waiting.add(id)
        // Forgotten or marked on another machine: the queue reads that from the row here, and does not send it.
        if (DELIVERY.some(k => !same((b as Row)[k], (t as Row)[k]))) here(t)
      } else if (removed === 'moved' && (b as Row).statement !== (t as Row).statement) { here(t); there(raw) }
      // Somebody else's memory that was moved from here: away here, and still the team's.
      else if (removed === 'moved' && shared && !mine(b)) there(raw)
      else if (removed !== null) out.removed.add(id)
      else if (shared) { here(t); there(raw) }
      else out.goneThere.push(b)
      continue
    }
    if (raw === undefined) {
      const was = B.has(id)
      if (!keep(l)) {
        // Someone else's memory, marked here, that is no longer there.
        if (shared && was && (l as { status?: unknown }).status !== 'retired' && !mine(b ?? l)) out.goneHere.push(l)
        else here(l)
      } else if (was) out.goneHere.push(l)
      else { here(l); there(project(l)) }
      continue
    }
    if (!keep(l)) {
      const retired = (l as { status?: unknown }).status === 'retired'
      if (t === undefined) { here(l); there(raw) }
      else if (isOther(l, t)) { out.goneHere.push(l); here(t); there(raw) }
      else if (!shared || (retired && !isMovedAway(l) ? (raw as { status?: unknown }).status !== 'retired' : mine(raw))) { here(l); out.removed.add(id) }
      else { here(retired ? l : mergeValue(b ?? t, l, t)); there(raw) }
      continue
    }
    const p = project(l), seen = t ?? raw
    const lost: StoreMerge['conflicts'] = []
    const m = mergeValue(b, p, seen, undefined, false, b === undefined ? undefined : (field, kept, other) => lost.push({ id, field, kept: kept ?? null, other }))
    // The text of a forgotten memory is not kept.
    if ((m as Row).status !== 'retired') out.conflicts.push(...lost)
    if (isOther(l, m)) out.goneHere.push(l)
    here(shared ? mergeValue(p, l, m) : m)
    there(!shared ? m : same(m, seen) && (same(seen, raw) || !mine(raw)) ? raw : mine(raw) ? m : mergeValue(seen, m, raw))
  }
  out.live.push(...mergeRecordLists(odd(base.rows), odd(unique.rows), odd(theirs.rows)))
  out.repo.push(...(shared ? odd(theirs.rows) : mergeRecordLists(odd(base.rows), odd(unique.rows), odd(theirs.rows))))
  return out
}

/**
 * Keep-predicate for side records: push a record only when EVERY engram id anywhere in its serialization
 * is in the push set (shape-agnostic, covers free text). Personal/private or unknown ids fail — strip-on-doubt,
 * since a false keep is a leak. Records with no engram references are kept.
 */
function namesOnly(ids: ReadonlySet<string>): (record: unknown) => boolean {
  return record => ((JSON.stringify(record) ?? '').match(ENGRAM_ID_TOKEN) ?? []).every(id => ids.has(id))
}

/** The same for a side file (episodes, candidates, tensions). `pushed`: ids of the live memories this remote receives. */
export function mergeSide(file: string, v: Versions, m: StoreMerge, pushed: ReadonlySet<string>, shared: boolean): { live: unknown[]; repo: unknown[] } {
  const key = (r: unknown) => idOf(r) ?? JSON.stringify(r)
  const tensions = file === 'tensions.yaml'
  // A contradiction from a shared remote counts when both memories came from there too.
  const received = (rows: unknown[], ids: ReadonlySet<string>) => shared && tensions ? rows.filter(namesOnly(ids)) : rows
  const b = received(v.base, m.acceptedBase), t = received(v.theirs, m.acceptedTheirs)
  // References here follow a memory to its fresh id; a record that is the remote's own does not.
  const map = new Map(m.renames.map(r => [r.from, r.to] as const))
  const known = new Set(map.size > 0 ? [...v.theirs, ...v.base].map(r => JSON.stringify(r)) : [])
  const renamed = map.size > 0 ? v.live.map(r => known.has(JSON.stringify(r)) ? r : renameEngramIdRefs(r, map)) : v.live
  const mayGo = namesOnly(pushed)
  const there = new Set(t.map(r => JSON.stringify(r)))
  const stays = (r: unknown) => !mayGo(r) && !(shared && there.has(JSON.stringify(r)))
  // A contradiction that was received, and no longer is, goes.
  const was = new Set(shared && tensions ? b.map(key) : []), is = new Set(t.map(key))
  const private_ = renamed.filter(r => stays(r) && !(was.has(key(r)) && !is.has(key(r))))
  const held = new Set(private_.map(key))
  const go = (rows: unknown[]) => rows.filter(r => !held.has(key(r)))
  const ours = renameSiblingClashes(file, go(b), renamed.filter(r => !stays(r)), go(t))
  const merged = tensions ? onePerReviewPair(mergeRecordLists(go(b), ours, go(t), mergeReview), go(b), go(t)) : mergeRecordLists(go(b), ours, go(t))
  const live = [...merged, ...private_]
  if (!shared) return { live, repo: merged }
  const now = new Map(merged.map(r => [key(r), r] as const))
  const theirs = new Set(v.theirs.map(key))
  const gone = (r: unknown) => ((JSON.stringify(r) ?? '').match(ENGRAM_ID_TOKEN) ?? []).some(id => m.removed.has(id))
  return { live, repo: [...v.theirs.map(r => now.get(key(r)) ?? r), ...merged.filter(r => !theirs.has(key(r)) && mayGo(r))].filter(r => !gone(r)) }
}
