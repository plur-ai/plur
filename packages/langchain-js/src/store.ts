/**
 * PlurStore: a LangGraph store kept in PLUR, in the format of the Python
 * package (plur_langchain/store.py). An item is one memory whose text is
 *
 *   langgraph store item "<key>": {<value as JSON>} #<digest>
 *
 * The digest covers the scope, the key and the value. PLUR treats two
 * statements as the same memory when they differ only in case and punctuation,
 * and moves a statement saved in two scopes to global; the digest keeps two
 * different items from being taken for one. It is checked on every read, so a
 * row that was edited or moved to another scope is not returned as an item.
 * @module
 */
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import {
  BaseStore,
  type GetOperation, type Item, type ListNamespacesOperation, type Operation, type OperationResults, type PutOperation, type SearchOperation,
} from '@langchain/langgraph'
import { AsyncMutex, isLocalOnlyScope, type Engram, type Plur } from '@plur-ai/core'
import { configOf, learn, Memory, messageOf, recall } from './memory.js'

const DOMAIN = 'langgraph.store'
const PREFIX = 'langgraph store item '
const ITEM = /^langgraph store item ("[^"\\]*(?:\\.[^"\\]*)*"): (\{.*\}) #([0-9a-f]{16})$/s
const LABEL = /^[A-Za-z0-9_-]+$/
const BASE_SCOPE = /^project:[A-Za-z0-9_-]+([:/.][A-Za-z0-9_-]+)*$/

type Value = Record<string, any>
interface Row { id: string; scope: string; key: string; value: Value; at: Date }

/** PLUR could not save or delete the item. */
export class PlurStoreError extends Error {
  override name = 'PlurStoreError'
}

/**
 * LangGraph `BaseStore` on this machine's PLUR memory.
 * `new PlurStore('project:my-app')` keeps namespace `['memories', 'alice']` in
 * the scope `project:my-app:memories:alice`.
 *
 * - A namespace is exactly one scope: `search` does not descend into longer ones.
 * - Labels use letters, digits, `_` and `-`, so two namespaces cannot share a scope.
 * - The base is a `project:` scope: personal scopes are visible to every scoped recall.
 * - A put or delete that fails or that PLUR refuses throws `PlurStoreError`. A read
 *   that fails, or where memory is off, is empty and logs a warning.
 */
export class PlurStore extends BaseStore {
  private memory: Memory
  private writes = new AsyncMutex()

  constructor(readonly scope: string, options: { plurPath?: string } = {}) {
    super()
    if (!BASE_SCOPE.test(scope)) throw new Error(`PlurStore needs a scope such as "project:my-app", got ${JSON.stringify(scope)}`)
    this.memory = new Memory(options.plurPath)
  }

  async batch<Op extends Operation[]>(operations: Op): Promise<OperationResults<Op>> {
    const results: unknown[] = []
    for (const op of operations) results.push(await this.run(op))
    return results as OperationResults<Op>
  }

  private run(op: Operation): Promise<unknown> {
    if ('namespacePrefix' in op) return this.find(op)
    if ('value' in op) return this.write(op)
    if ('key' in op) return this.read(op)
    return this.namespaces(op as ListNamespacesOperation)
  }

  private async read({ namespace, key }: GetOperation): Promise<Item | null> {
    const scope = this.scopeOf(namespace)
    return this.memory.use<Item | null>('store get', null, async plur => {
      const row = itemsOf(await rowsIn(plur, scope), scope).find(r => r.key === key)
      return row ? toItem(namespace, row) : null
    })
  }

  private async write({ namespace, key, value }: PutOperation): Promise<void> {
    const scope = this.scopeOf(namespace)
    const text = value === null ? null : statementOf(scope, key, value)
    await this.writes.run(async () => {
      try {
        const plur = this.memory.open()
        if (!plur) throw new Error('PLUR memory is off in this folder (see: plur folders list)')
        await change(plur, scope, key, text)
      } catch (err) {
        throw new PlurStoreError(`${text === null ? 'delete' : 'put'} of ${JSON.stringify(key)} failed: ${messageOf(err)}`, { cause: err })
      }
    })
  }

  private async find({ namespacePrefix, query, filter = {}, limit = 10, offset = 0 }: SearchOperation): Promise<Item[]> {
    const scope = this.scopeOf(namespacePrefix)
    const matches = matcher(filter)
    return this.memory.use<Item[]>('store search', [], async plur => {
      let rows = itemsOf(await rowsIn(plur, scope), scope)
      if (rows.length && query?.trim()) {
        // Items are on this machine, so no server is asked. A limit of everything
        // the filters let through: rows of other scopes cannot push these out.
        const all = await plur.list({ scope, domain: DOMAIN })
        const byId = new Map(rows.map(r => [r.id, r]))
        const found = await recall(plur, query, { scope, domain: DOMAIN, limit: all.length, remote: false })
        rows = found.rows.flatMap(hit => byId.get(hit.id) ?? [])
      }
      return rows.filter(r => matches(r.value)).slice(offset, offset + limit).map(r => toItem(namespacePrefix, r))
    })
  }

  private async namespaces({ matchConditions = [], maxDepth, limit = 100, offset = 0 }: ListNamespacesOperation): Promise<string[][]> {
    return this.memory.use<string[][]>('store namespaces', [], async plur => {
      const start = `${this.scope}:`
      const names = (await rowsIn(plur, this.scope))
        .filter(r => r.scope.startsWith(start))
        .map(r => r.scope.slice(start.length).split(':'))
        .filter(name => matchConditions.every(({ matchType, path }) => {
          const part = matchType === 'prefix' ? name.slice(0, path.length) : name.slice(-path.length)
          return path.length <= name.length && path.every((want, i) => want === '*' || want === part[i])
        }))
        .map(name => name.slice(0, maxDepth).join(':'))
      return [...new Set(names)].sort().slice(offset, offset + limit).map(name => name.split(':'))
    })
  }

  private scopeOf(namespace: string[]): string {
    if (!namespace.length || !namespace.every(label => LABEL.test(label))) {
      throw new Error(
        `PlurStore namespaces need one or more labels of letters, digits, _ and -, got ${JSON.stringify(namespace)}`)
    }
    return [this.scope, ...namespace].join(':')
  }
}

/** Every item core lists for the scope, its sub-scopes included, oldest first. */
async function rowsIn(plur: Plur, scope: string): Promise<Row[]> {
  if (!isLocalOnlyScope(scope, configOf(plur).stores ?? [])) {
    throw new Error(`${scope} is kept on a team server, where PlurStore cannot look up an exact key. Use another base scope.`)
  }
  const rows = (await plur.list({ scope, domain: DOMAIN })).flatMap(e => parse(e) ?? [])
  return rows.sort((a, b) => age(a.id).localeCompare(age(b.id)))
}

/** The items of exactly this scope. Two processes writing at once can leave two rows for a key: the newest counts. */
const itemsOf = (rows: Row[], scope: string): Row[] =>
  [...new Map(rows.filter(r => r.scope === scope).map(r => [r.key, r])).values()]

const toItem = (namespace: string[], { key, value, at }: Row): Item => ({ namespace, key, value, createdAt: at, updatedAt: at })

/** Make `text` the only row of the key, or leave none when it is null. */
async function change(plur: Plur, scope: string, key: string, text: string | null): Promise<void> {
  const old = (await rowsIn(plur, scope)).filter(r => r.scope === scope && r.key === key)
  const last = old.at(-1)
  let keep: string | undefined
  if (text !== null) keep = last && statementOf(scope, key, last.value) === text ? last.id : await save(plur, scope, key, text)
  for (const { id } of old) {
    if (id === keep) continue
    try {
      await plur.forget(id, undefined, { force: true, scope: 'primary' })
    } catch (err) {
      // Another writer may have removed it first.
      if ((await rowsIn(plur, scope)).some(r => r.id === id)) throw err
    }
  }
}

async function save(plur: Plur, scope: string, key: string, text: string): Promise<string> {
  const tag = `langgraph-key:${sha(key)}`
  const saved = await learn(plur, text, { scope, domain: DOMAIN, tags: [tag], source: 'langchain:PlurStore' })
  const own = saved.statement === text && saved.delivery === 'local'
  if (own && saved.scope === scope) return saved.id
  // PLUR moves text that looks sensitive out of a project scope. The digest
  // makes the statement this item's own, so it can go.
  if (own) await plur.forget(saved.id, undefined, { force: true, scope: 'primary' })
  throw new Error(`PLUR did not keep this value as given in ${scope} (memory ${saved.id}, scope ${saved.scope}, ${saved.delivery})`)
}

const sha = (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 16)

/** JSON as Python's `json.dumps(value, sort_keys=sorted)` writes it, so both packages read each other's items. */
function dump(value: unknown, sorted = false): string {
  if (Array.isArray(value)) return `[${value.map(v => dump(v, sorted)).join(', ')}]`
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  const keys = sorted ? Object.keys(value).sort() : Object.keys(value)
  return `{${keys.map(k => `${JSON.stringify(k)}: ${dump((value as Value)[k], sorted)}`).join(', ')}}`
}

const digest = (scope: string, key: string, value: Value): string => sha(dump([scope, key, value], true))

function statementOf(scope: string, key: string, given: Value): string {
  const value: unknown = JSON.parse(JSON.stringify(given))
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('a PlurStore value is a plain object')
  // Line breaks to some readers, and not escaped by JSON.
  return `${PREFIX}${dump(key)}: ${dump(value)} #${digest(scope, key, value)}`
    .replace(/[\u0085\u2028\u2029]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)
}

/** The item in a memory, or null when the memory is not an intact item of its scope. */
function parse({ id, statement, scope, ...row }: Engram): Row | null {
  const parts = ITEM.exec(statement)
  if (!parts) return null
  try {
    const key: string = JSON.parse(parts[1])
    const value: Value = JSON.parse(parts[2])
    if (parts[3] !== digest(scope, key, value)) return null
    return { id, scope, key, value, at: new Date(row.created_at ?? row.temporal?.learned_at ?? 0) }
  } catch {
    return null
  }
}

/** Sort key for ids such as ENG-2026-12-06-001: the day, then the number within it. */
function age(id: string): string {
  const [, year, month, day, n] = /(\d{4})-?(\d\d)-?(\d\d)-(\d+)/.exec(id) ?? []
  return n ? `${year}${month}${day}${n.padStart(9, '0')}` : ''
}

const COMPARE: Record<string, (actual: any, wanted: any) => boolean> = {
  $eq: isDeepStrictEqual,
  $ne: (a, b) => !isDeepStrictEqual(a, b),
  $gt: (a, b) => typeof a === typeof b && a > b,
  $gte: (a, b) => typeof a === typeof b && a >= b,
  $lt: (a, b) => typeof a === typeof b && a < b,
  $lte: (a, b) => typeof a === typeof b && a <= b,
  $in: (a, b) => b.some((v: unknown) => isDeepStrictEqual(a, v)),
  $nin: (a, b) => !b.some((v: unknown) => isDeepStrictEqual(a, v)),
}

function matcher(filter: Value): (value: Value) => boolean {
  const tests = Object.entries(filter).flatMap(([name, wanted]) => {
    const operators = wanted && typeof wanted === 'object' && Object.keys(wanted).some(k => k.startsWith('$')) ? wanted : { $eq: wanted }
    return Object.entries(operators).map(([op, operand]) => {
      if (!Object.hasOwn(COMPARE, op)) throw new Error(`unsupported filter operator: ${op}`)
      return (value: Value) => COMPARE[op](value[name], operand)
    })
  })
  return value => tests.every(test => test(value))
}
