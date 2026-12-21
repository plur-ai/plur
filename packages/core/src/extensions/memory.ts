/**
 * What an extension may do with memories through PLUR.
 *
 * Reading: the searches the caller could make, without counting as use.
 * Writing, for jobs and operations: a new memory, which waits for the owner's
 * review as a draft; tags, domain, related links and the firmness of an
 * existing one; the extension's own slot; and a note that two memories
 * contradict each other.
 *
 * There is nothing here that forgets, retires, rewords, moves, releases,
 * pins, locks or shares a memory, or changes who may see it. The fields an
 * update accepts are a list of what is allowed, not of what is refused.
 */
import type { Requester } from '../serve-rule.js'
import type { Plur } from '../index.js'
import type { ExtensionPermission } from './package-tree.js'
import { withExtensionSlot } from './slots.js'
import type { ExtensionLearnContext, ExtensionMemory, ExtensionMemoryReads, SavedMemory } from './types.js'
import type { Engram } from '../schemas/engram.js'
import type { LearnContext } from '../types.js'
import { PlurError } from '../errors.js'

/** The most JSON an extension may keep in its slot on one memory. */
export const SLOT_MAX_BYTES = 8 * 1024

/** Who is asking for memory, and what its approval or registration lets it do. */
export interface MemoryCaller {
  /** Who the call is for: an extension reads what that reader may. */
  requester?: Requester
  name: string
  version: string
  /** Undefined: passed in code, where the caller chose the extension. */
  permissions?: readonly ExtensionPermission[]
  /** The scopes of the call or command it works for. Undefined: any. */
  scopes?: readonly string[]
  /** Run `fn` so that the extension's own hooks stay out of it. */
  within<T>(fn: () => T): T
}

/** An extension asked for something its approval does not cover, or that no extension may do. */
export class ExtensionNotAllowedError extends PlurError {
  override readonly code = 'extension_not_allowed' as const
  constructor(readonly extension: string, what: string) {
    super('extension_not_allowed', `extension "${extension}" may not ${what}`)
    this.name = 'ExtensionNotAllowedError'
  }
}

/** Refuse unless the extension declared this permission and was approved with it. */
export function requirePermission(caller: Pick<MemoryCaller, 'name' | 'permissions'>, permission: ExtensionPermission, what: string): void {
  if (caller.permissions && !caller.permissions.includes(permission)) {
    throw new ExtensionNotAllowedError(caller.name, `${what}: its package does not declare the permission "${permission}"`)
  }
}

const LEARN_FIELDS = ['type', 'scope', 'domain', 'tags', 'rationale', 'source', 'visibility', 'supersedes', 'related', 'derived_from', 'valid_from', 'valid_until'] as const satisfies ReadonlyArray<keyof ExtensionLearnContext>
const FIRMNESS: readonly unknown[] = ['exploring', 'leaning', 'decided']
const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every(x => typeof x === 'string')
const copy = <T>(v: T): T => structuredClone(v)

/** A memory as an extension reads it: its own copy, without loader marks and other extensions' slots. */
function shown(plur: Plur, name: string, row: Engram): Engram {
  const own = (row.structured_data as Record<string, unknown> | undefined)?.[name]
  const clean = plur._withoutExtensionSlots(row)
  const out = Object.fromEntries(Object.entries(clean).filter(([k]) => !k.startsWith('_'))) as unknown as Engram
  return copy(own === undefined ? out : withExtensionSlot(out, name, own))
}

export function memoryReads(plur: Plur, caller: MemoryCaller): ExtensionMemoryReads {
  const { name } = caller
  const scopes = caller.scopes ? [...caller.scopes] : undefined
  const asker = caller.requester ? { requester: caller.requester } : {}
  const may = (): void => requirePermission(caller, 'memory-text', 'read memories')
  const permitted = (e: Engram): boolean => scopes === undefined || scopes.includes(e.scope)
  /** What the other extensions and the serving rule let this extension's caller see. */
  const visible = async (rows: Engram[]): Promise<Engram[]> => (await plur.withoutWithheld(rows.filter(permitted))).map(e => shown(plur, name, e))
  return {
    recall: (query, { limit, scope, domain } = {}) => caller.within(async () => {
      may()
      const rows = await plur.recallHybrid(query, { limit, scope, domain, remote: false, track: false, ...asker, ...(scopes ? { scopes } : {}) })
      return rows.map(e => shown(plur, name, e))
    }),
    list: ({ scope, domain, limit } = {}) => caller.within(async () => {
      may()
      // Exact: `scope` names one scope, not the family a search from it sees.
      const within = scope === undefined ? scopes : [scope].filter(s => !scopes || scopes.includes(s))
      const rows = await visible(await plur.list({ domain, ...asker, ...(within ? { scopes: within } : {}) }))
      return limit === undefined ? rows : rows.slice(0, Math.max(0, limit))
    }),
    getById: id => caller.within(async () => {
      may()
      return (await visible(await plur.getByIds([id], asker)))[0] ?? null
    }),
    similarity: ids => caller.within(async () => {
      may()
      const rows = (await visible(await plur.getByIds([...new Set(ids)].slice(0, 200), asker)))
      return await plur._pairwiseSimilarity(rows)
    }),
    coInjections: async ({ since, limit = 1000 } = {}) => {
      may()
      return plur._coInjections(since).slice(-Math.max(0, limit))
    },
    now: () => plur._now(),
  }
}

export function memoryAccess(plur: Plur, caller: MemoryCaller): ExtensionMemory {
  const { name, version } = caller
  const may = (): void => requirePermission(caller, 'write-memories', 'save or change memories')
  const refuse = (what: string): never => { throw new ExtensionNotAllowedError(name, what) }
  /** Is this memory there for the extension and the person it acts for? */
  const there = async (row: Engram): Promise<boolean> => (!caller.scopes || caller.scopes.includes(row.scope))
    && plur.mayRead(row, caller.requester ? { requester: caller.requester } : {})
    && (await caller.within(() => plur.withoutWithheld([row]))).length > 0
  const elsewhere = (row: Engram): boolean => { const m = row as { _pack?: unknown; _storeScope?: unknown; pack?: unknown }; return Boolean(m._pack || m.pack || m._storeScope) }
  /** The memory, or only its id and what the extension itself said, when it may not read it. */
  const answer = async (row: Engram, said: SavedMemory | undefined): Promise<SavedMemory> =>
    (!caller.permissions || caller.permissions.includes('memory-text')) && await there(row) ? shown(plur, name, row) : { ...said, id: row.id }
  /** Run a write as this extension: its hooks stay out of it, history names it, the receipt counts it. */
  const write = async <T>(what: 'saved' | 'changed', fn: () => Promise<T>): Promise<T> => {
    const done = await caller.within(() => plur._asExtensionWriter(name, fn))
    plur._countExtensionWork(name, what)
    return done
  }

  return {
    ...memoryReads(plur, caller),

    async learn(statement, context = {}) {
      may()
      const given = context as Record<string, unknown>
      const other = Object.keys(given).find(k => k !== 'slot' && !(LEARN_FIELDS as readonly string[]).includes(k))
      if (other !== undefined) refuse(`set "${other}" on a memory it saves`)
      if (caller.scopes && (typeof given.scope !== 'string' || !caller.scopes.includes(given.scope))) refuse('save outside the scopes it was started with')
      const ctx: LearnContext = {
        ...Object.fromEntries(LEARN_FIELDS.flatMap(k => given[k] === undefined ? [] : [[k, copy(given[k])]])),
        // Not a person's statement, and not in use before the owner releases it.
        commitment: 'draft',
        claim_class: 'inferred',
        actor: 'agent',
        attribution: { tool: { name: `extension:${name}`, version } },
      }
      const slot = slotValue(name, context.slot)
      // An exact copy is already there: left as it is. Saving it again would
      // count as someone repeating it, which can widen its scope.
      const existing = await caller.within(() => plur.wouldDeduplicate(statement, ctx))
      const row = existing === null ? null : await plur.rowForChange(existing)
      const said = { id: '', statement }
      if (row) return await answer(row, said)
      return await answer(await write('saved', async () => {
        const saved = await plur.learn(statement, ctx)
        return slot === undefined ? saved : await plur.updateEngramAsync(withExtensionSlot(saved, name, slot)) ?? saved
      }), said)
    },

    async update(id, change) {
      may()
      const row = await plur.rowForChange(id)
      if (!row || row.status !== 'active' || !(await there(row))) return refuse(`change ${id}: there is no such memory for it`)
      if (elsewhere(row)) refuse(`change ${id}: it belongs to a pack or another store`)
      const asked = { ...change } as Record<string, unknown>
      let next: Engram = row
      let meaning = false
      const take = (key: string): unknown => { const v = asked[key]; delete asked[key]; return v }
      if ('structured_data' in asked) {
        // Its own slot, written as the field it is stored in.
        const data = take('structured_data')
        const keys = data !== null && typeof data === 'object' ? Object.keys(data) : []
        if (keys.length !== 1 || keys[0] !== name) refuse('write structured_data other than its own slot')
        asked.slot = (data as Record<string, unknown>)[name]
      }
      if ('slot' in asked) {
        const value = take('slot')
        next = withExtensionSlot(next, name, value === null ? undefined : slotValue(name, value))
      }
      if ('tags' in asked) {
        const tags = take('tags')
        if (!strings(tags)) return refuse('set tags that are not a list of texts')
        next = { ...next, tags: [...tags] }; meaning = true
      }
      if ('domain' in asked) {
        const domain = take('domain')
        if (typeof domain !== 'string' || !domain) return refuse('set a domain that is not a text')
        next = { ...next, domain }; meaning = true
      }
      if ('related' in asked) {
        const related = take('related')
        if (!strings(related)) return refuse('set related links that are not a list of ids')
        next = { ...next, relations: { broader: [], narrower: [], conflicts: [], supersedes: [], superseded_by: [], ...next.relations, related: [...related] } } as Engram; meaning = true
      }
      if ('commitment' in asked) {
        const commitment = take('commitment')
        if (!FIRMNESS.includes(commitment)) refuse(`set the commitment to ${JSON.stringify(commitment)}`)
        if (row.commitment === 'draft') refuse(`release ${id}: the owner reviews a draft`)
        next = { ...next, commitment: commitment as Engram['commitment'] }; meaning = true
      }
      const rest = Object.keys(asked)[0]
      if (rest !== undefined) refuse(`change "${rest}" on a memory`)
      if (meaning && row.commitment === 'locked') refuse(`change ${id}: it is locked`)
      if (next === row) return await answer(row, undefined)
      return await answer(await write('changed', async () => {
        const written = await plur.updateEngramAsync(next)
        if (!written) throw new Error(`${id} is gone`)
        return written
      }), undefined)
    },

    async canNoteContradiction(id) {
      may()
      const row = await plur.rowForChange(id)
      return Boolean(row && row.status === 'active' && !elsewhere(row) && await there(row))
    },

    async noteContradiction(a, b, reason) {
      may()
      const rows = await Promise.all([a, b].map(id => plur.rowForChange(id)))
      const [one, two] = rows
      if (!one || !two || one.id === two.id || [one, two].some(e => e.status !== 'active' || elsewhere(e)) || !(await there(one)) || !(await there(two))) return refuse('note a contradiction between memories that are not both there')
      await write('changed', () => plur.recordTensions([{
        id_a: one.id, id_b: two.id, statement_a: one.statement, statement_b: two.statement, confidence: 1,
        reason: `extension ${name}: ${String(reason).replace(/\s+/g, ' ').slice(0, 300)}`,
      }]))
    },
  }
}

/** A slot value as it is stored: a JSON copy within the size limit. */
function slotValue(name: string, value: unknown): unknown {
  if (value === undefined) return undefined
  const json = JSON.stringify(value)
  if (json === undefined || Buffer.byteLength(json) > SLOT_MAX_BYTES) throw new ExtensionNotAllowedError(name, `keep more than ${SLOT_MAX_BYTES} bytes of JSON on a memory, or something that is not JSON`)
  return JSON.parse(json)
}

