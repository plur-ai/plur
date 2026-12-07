/**
 * A memory's extension slots, `structured_data.<extension name>`, and keeping
 * them on this machine (promise EXT-10).
 *
 * A slot is told from any other `structured_data` key in two ways, and either
 * is enough: the memory lists it under {@link EXTENSION_SLOT_KEY}, which
 * travels with the memory to the owner's other machines; or this PLUR home has
 * known an extension of that name.
 */
import { lstatSync, mkdirSync, readdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { atomicWrite } from '../atomic-write.js'
import { withLock } from '../file-lock.js'
import { extensionNameProblem } from './names.js'
import { extensionsDir } from './records.js'

/** The `structured_data` key that lists a memory's extension slots. */
export const EXTENSION_SLOT_KEY = '_extension_slots'

const NONE: ReadonlySet<string> = new Set()
type Row = { structured_data?: unknown }
type Data = Record<string, unknown>

const dataOf = (row: unknown): Data | null => {
  const sd = (row as Row | null | undefined)?.structured_data
  return sd !== null && typeof sd === 'object' && !Array.isArray(sd) ? sd as Data : null
}

/** The `structured_data` keys of `row` that belong to extensions, the list itself included. */
function slotKeys(row: unknown, known: ReadonlySet<string>): string[] {
  const sd = dataOf(row)
  if (!sd) return []
  const listed = Array.isArray(sd[EXTENSION_SLOT_KEY]) ? sd[EXTENSION_SLOT_KEY] as unknown[] : []
  return Object.keys(sd).filter(k => k === EXTENSION_SLOT_KEY || (extensionNameProblem(k) === null && (known.has(k) || listed.includes(k))))
}

/** `row` without its extension slots. The same object when it has none. */
export function withoutExtensionSlots<T>(row: T, known: ReadonlySet<string> = NONE): T {
  const keys = slotKeys(row, known)
  if (keys.length === 0) return row
  const rest = Object.fromEntries(Object.entries(dataOf(row)!).filter(([k]) => !keys.includes(k)))
  const out = { ...row } as T & Row
  if (Object.keys(rest).length > 0) out.structured_data = rest
  else delete out.structured_data
  return out
}

/** The extension slots of each row that has any, by id: what a shared sync sets aside during a pull. */
export function extensionSlotsById(rows: readonly unknown[], known: ReadonlySet<string>): Record<string, Data> {
  const out: Record<string, Data> = {}
  for (const row of rows) {
    const id = (row as { id?: unknown } | null)?.id
    const keys = slotKeys(row, known)
    if (typeof id === 'string' && keys.length > 0) out[id] = Object.fromEntries(keys.map(k => [k, dataOf(row)![k]]))
  }
  return out
}

/** Put slots set aside by {@link extensionSlotsById} back on their rows. `renames` maps old ids to new ones. */
export function reattachExtensionSlots(rows: readonly unknown[], slots: Record<string, Data>, renames: ReadonlyMap<string, string> = new Map()): unknown[] {
  const byId = new Map(Object.entries(slots).map(([id, data]) => [renames.get(id) ?? id, data]))
  return rows.map(row => {
    const data = byId.get((row as { id?: string } | null)?.id ?? '')
    return data ? { ...(row as object), structured_data: { ...dataOf(row), ...data } } : row
  })
}

/** Set (or, with `undefined`, remove) an extension's slot on a memory, keeping the list of slots. Returns a new row. */
export function withExtensionSlot<T>(row: T, name: string, value: unknown): T {
  const sd = { ...dataOf(row) }
  const listed = new Set((Array.isArray(sd[EXTENSION_SLOT_KEY]) ? sd[EXTENSION_SLOT_KEY] as unknown[] : []).filter((n): n is string => typeof n === 'string'))
  if (value === undefined) { delete sd[name]; listed.delete(name) } else { sd[name] = value; listed.add(name) }
  if (listed.size > 0) sd[EXTENSION_SLOT_KEY] = [...listed].sort()
  else delete sd[EXTENSION_SLOT_KEY]
  const out = { ...row } as T & Row
  if (Object.keys(sd).length > 0) out.structured_data = sd
  else delete out.structured_data
  return out
}

/** Does the memory carry this extension's slot? */
export function hasExtensionSlot(row: unknown, name: string): boolean {
  return Object.hasOwn(dataOf(row) ?? {}, name)
}

// ── The extensions this PLUR home has known ───────────────────────────────

/** For each extension this home has known: the version that last ran, which is where `migrate` starts from. */
export type KnownExtensions = Record<string, { version?: string }>

export function knownExtensionsPath(root: string): string {
  return join(extensionsDir(root), '.known.json')
}

export function readKnownExtensions(root: string): KnownExtensions {
  try {
    const doc = JSON.parse(readFileSync(knownExtensionsPath(root), 'utf8')) as unknown
    if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) return {}
    return Object.fromEntries(Object.entries(doc).filter(([name, v]) => extensionNameProblem(name) === null && v !== null && typeof v === 'object')) as KnownExtensions
  } catch {
    return {}
  }
}

/** Remember an extension, and the version that ran when one is given. A name stays known after a purge. */
export function rememberExtension(root: string, name: string, version?: string): void {
  const settled = (known: KnownExtensions): boolean => known[name] !== undefined && (version === undefined || known[name].version === version)
  if (settled(readKnownExtensions(root))) return
  mkdirSync(extensionsDir(root), { recursive: true, mode: 0o700 })
  withLock(`${knownExtensionsPath(root)}.write`, () => {
    const known = readKnownExtensions(root)
    if (settled(known)) return
    atomicWrite(knownExtensionsPath(root), JSON.stringify({ ...known, [name]: version === undefined ? {} : { version } }) + '\n', { mode: 0o600 })
  })
}

/** Every extension name this home has known: remembered, installed, or with records. Empty without an extensions folder. */
export function knownExtensionNames(root: string): ReadonlySet<string> {
  const base = extensionsDir(root)
  if (!lstatSync(base, { throwIfNoEntry: false })) return NONE
  const names = new Set(Object.keys(readKnownExtensions(root)))
  for (const dir of [base, join(base, '.packages')]) {
    try {
      for (const e of readdirSync(dir, { withFileTypes: true })) if (e.isDirectory() && extensionNameProblem(e.name) === null) names.add(e.name)
    } catch { /* no such folder */ }
  }
  return names
}
