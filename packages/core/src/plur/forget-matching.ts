/**
 * Forget by content (#2021): every memory that carries a value, after a dry
 * run, and the value is not stored again until the owner lifts that.
 */
import { randomBytes } from 'crypto'
import { activeEmbedderIsRemote, semanticModelState } from '../embeddings.js'
import type { Plur } from '../index.js'
import { isOwnerLocked, lockedForgetError, type OwnerConfirmedOption } from '../locked.js'
import { logger } from '../logger.js'
import { isRemoteOnlyQueued } from '../remote-only-rows.js'
import { plurCommand } from '../shell.js'
import type { Engram } from '../schemas/engram.js'
import {
  carriedTexts, comparableWords, isSpecificValue, loadSuppressions, marksFor, matchValue, MIN_VALUE_LENGTH, sameNumbers, saveSuppressions,
  suppressionKey, SuppressionMatcher, suppressionMatcher, type Suppression,
} from '../suppression-store.js'
import { withLock } from '../file-lock.js'
import type { RecallOptions } from '../types.js'
import { OWN_READ } from './serve-pass.js'
import { cachedFile } from './serving.js'

/** The most memories a forget by content may touch without the owner's confirmation. */
export const MAX_WITHOUT_OWNER = 10

/** A forget by content that only the owner may confirm. Nothing was changed. */
export class ForgetNeedsOwnerError extends Error {
  readonly code = 'owner-needed'
  constructor(
    /** Why, as it reads after "because". */
    readonly because: string,
    /** What the forget would do, in plain words. */
    readonly effect: string,
  ) {
    super(`Only the owner can confirm this, because ${because}. ${effect} Nothing was changed. The owner runs this in a terminal: plur forget --matching <value>`)
    this.name = 'ForgetNeedsOwnerError'
  }
}

/** Recognised by code, so an error thrown by another copy of core counts too. */
export function isForgetNeedsOwnerError(err: unknown): err is ForgetNeedsOwnerError {
  return err instanceof Error && (err as { code?: unknown }).code === 'owner-needed'
}

/** The command that lifts a suppression of this store. */
export const liftCommand = (id: string, store: string): string => plurCommand(['forget', '--lift', id], { store }) ?? `plur forget --lift ${id}`

const memories = (n: number): string => n === 1 ? '1 memory' : `${n} memories`

/** How close in meaning a memory must be to be listed on that alone. */
const NEAR_MEANING = 0.8

export interface ForgetMatch {
  id: string
  statement: string
  scope: string
  /** `exact`: it carries the value. `near`: it says something close, and may be another fact. */
  match: 'exact' | 'near'
  /** Only the owner can forget it. */
  locked?: true
}

export interface ForgetMatchingResult {
  /** What carries the value now (dry run), or carried it before this call. */
  matches: ForgetMatch[]
  /** Ids retired by this call; empty for a dry run. */
  forgotten: string[]
  /** Confirmed ids that could not be retired where they are stored, and why. They are no longer given here. */
  failed: Array<{ id: string; error: string }>
  /** Both effects in plain words: what is forgotten, and that later saves are refused. */
  effect: string
  /** The id to lift this with. Absent for a dry run. */
  suppression?: string
}

/** A suppression as it is shown: what it did, without its fingerprints. */
export type SuppressionInfo = Omit<Suppression, 'marks' | 'unseen'>

export interface ForgetMatchingMethods {
  /**
   * Find every memory that carries `value`. Without `ids` this is a dry run
   * and changes nothing. With `ids` it retires those of the matches (none, for
   * an empty list) and refuses the value from then on, wherever it appears in
   * a save. Only a fingerprint of it is kept. Without `ownerConfirmed`, a value
   * that is not specific (`isSpecificValue`) or that would touch more than
   * {@link MAX_WITHOUT_OWNER} memories of the store, seen by the asker or not,
   * is refused, and memories the asker may not see are left alone.
   */
  forgetMatching(value: string, options?: OwnerConfirmedOption & { ids?: readonly string[] }): Promise<ForgetMatchingResult>

  /** What was forgotten by content, newest last, lifted ones included. */
  suppressions(): SuppressionInfo[]

  /** Allow a value forgotten by content to be saved again. What was retired stays retired. Offered at a terminal only. */
  liftSuppression(id: string): SuppressionInfo

  /** Null when nothing is suppressed. Throws when the list cannot be read. */
  /** @internal */ _suppressionMatcher(): SuppressionMatcher | null

  /** The read side: true for a row that carries something suppressed. Undefined when nothing is. */
  /** @internal */ _suppressedRow(): ((e: object) => boolean) | undefined
}

const matcherAt = cachedFile(suppressionMatcher)
/** Answers per row, for as long as the same list is in force. */
const answers = new WeakMap<SuppressionMatcher, WeakMap<object, boolean>>()

export const forgetMatchingMethods: ForgetMatchingMethods & ThisType<Plur> = {
  async forgetMatching(value: string, options?: OwnerConfirmedOption & { ids?: readonly string[] }): Promise<ForgetMatchingResult> {
    this._remoteOnlyRefuseLocalStore('Forgetting by content')
    const run = comparableWords(value).join('')
    if (run.length < MIN_VALUE_LENGTH) {
      throw new Error(`plur.forgetMatching: name a value of at least ${MIN_VALUE_LENGTH} letters or digits; a shorter one is part of too many other memories`)
    }
    // A pack's row is not mine to retire, and one that is not for whoever is asking is not shown.
    const readable = this._readable()
    const everything = [...await this._loadAllEngrams(), ...(await this._basePrimaryStore.loadCached()).filter(isRemoteOnlyQueued)].filter(e => e.status !== 'retired')
    const rows = everything.filter(e => (e as { _pack?: unknown })._pack === undefined && !isRemoteOnlyQueued(e) && readable(e))
    const close = new Set<string>()
    if (!(await activeEmbedderIsRemote()) && await semanticModelState() !== 'missing') {
      for (const hit of await this.similaritySearch(value, { limit: 20, include_replaced: true, [OWN_READ]: true } as RecallOptions)) if (hit.score >= NEAR_MEANING) close.add(hit.engram.id)
    }
    const found: Array<{ row: Engram; match: 'exact' | 'near' }> = []
    for (const row of rows) {
      const texts = [row.statement, ...carriedTexts(row)]
      const by = texts.map(t => matchValue(value, t))
      const match = by.includes('exact') ? 'exact' : by.includes('near') || (close.has(row.id) && sameNumbers(value, texts.join('\n'))) ? 'near' : null
      if (match) found.push({ row, match })
    }
    found.sort((a, b) => a.match.localeCompare(b.match))
    const matches = found.map(({ row, match }): ForgetMatch => ({
      id: row.id, statement: row.statement, scope: row.scope, match, ...(isOwnerLocked(row) ? { locked: true } : {}),
    }))
    const exact = matches.filter(m => m.match === 'exact').length
    const would = (n: number): string => `This would forget ${memories(n)} and later saves that contain the value would be refused on this machine, until the owner lifts that.`
    if (options?.ids === undefined) return { matches, forgotten: [], failed: [], effect: would(exact) }

    this._assertWritable()
    const ids = [...new Set(options.ids)]
    const unknown = ids.filter(id => !matches.some(m => m.id === id))
    if (unknown.length > 0) throw new Error(`plur.forgetMatching: ${unknown.join(', ')} not among the matches. Nothing was changed; run it without ids to see them.`)
    const chosen = found.filter(f => ids.includes(f.row.id)).map(f => f.row.statement)
    // What the new suppression would hide anywhere in the store, whoever may see it.
    const trial = randomBytes(32).toString('hex')
    const hiding = new SuppressionMatcher(trial, [{ id: 'trial', created_at: '', status: 'active', forgotten: [], kept: [], marks: marksFor(trial, value, chosen) }])
    const hidden = everything.filter(e => hiding.hides(e.id, e.statement, carriedTexts(e)))
    if (options.ownerConfirmed !== true) {
      // All of them count, so neither a forget in portions nor not seeing them is a way around the limit.
      if (!isSpecificValue(value)) throw new ForgetNeedsOwnerError('the value is a common or short one that many other memories can contain', would(ids.length))
      if (new Set([...ids, ...hidden.map(e => e.id)]).size > MAX_WITHOUT_OWNER) throw new ForgetNeedsOwnerError('it would touch more than you may forget at once', would(ids.length))
    }
    const locked = matches.find(m => m.locked && ids.includes(m.id))
    if (locked && options.ownerConfirmed !== true) throw lockedForgetError(locked.id, 'forgetting it', this.paths.root)

    const now = this._now().toISOString()
    const id = `SUP-${now.slice(0, 10)}-${randomBytes(3).toString('hex')}`
    // First the list, so nothing can save the value again while its memories are being retired.
    withLock(this.paths.suppressions, () => {
      const list = loadSuppressions(this.paths.suppressions)
      saveSuppressions(this.paths.suppressions, [...list, {
        id, created_at: now, status: 'active', forgotten: ids,
        kept: matches.filter(m => !ids.includes(m.id)).map(m => m.id),
        // Without the owner, what the asker may not see stays as it is for those who may.
        ...(options.ownerConfirmed !== true ? { unseen: hidden.filter(e => !readable(e)).map(e => e.id) } : {}),
        marks: marksFor(suppressionKey(this.paths.suppressions, list.length === 0), value, chosen),
      }])
    })
    const forgotten: string[] = []
    const failed: ForgetMatchingResult['failed'] = []
    for (const each of ids) {
      try {
        await this.forget(each, `forgotten by content (${id})`, { force: true, ownerConfirmed: options.ownerConfirmed })
        forgotten.push(each)
      } catch (err) { failed.push({ id: each, error: (err as Error).message }) }
    }
    return {
      matches, forgotten, failed, suppression: id,
      effect: `${memories(forgotten.length)} forgotten, and later saves that contain the value are refused on this machine. The owner can lift that in a terminal: ${liftCommand(id, this.paths.root)}`,
    }
  },

  suppressions(): SuppressionInfo[] {
    return loadSuppressions(this.paths.suppressions).map(({ marks: _marks, unseen: _unseen, ...info }) => info)
  },

  liftSuppression(id: string): SuppressionInfo {
    this._assertWritable()
    return withLock(this.paths.suppressions, () => {
      const list = loadSuppressions(this.paths.suppressions)
      const found = list.find(s => s.id === id && s.status === 'active')
      if (!found) throw new Error(`No active suppression ${id}`)
      Object.assign(found, { status: 'lifted', lifted_at: this._now().toISOString(), marks: [] })
      saveSuppressions(this.paths.suppressions, list)
      const { marks: _marks, unseen: _unseen, ...info } = found
      return info
    })
  },

  _suppressionMatcher(): SuppressionMatcher | null {
    return matcherAt(this.paths.suppressions)
  },

  _suppressedRow(): ((e: object) => boolean) | undefined {
    let matcher: SuppressionMatcher | null
    try { matcher = this._suppressionMatcher() } catch (err) {
      logger.warning(`[plur] what was forgotten by content is not filtered out of this read: ${(err as Error).message}`)
      return undefined
    }
    if (!matcher) return undefined
    const list = matcher
    const known = answers.get(list) ?? new WeakMap<object, boolean>()
    answers.set(list, known)
    return e => {
      let hidden = known.get(e)
      if (hidden === undefined) {
        const row = e as { id?: string; statement?: string }
        hidden = list.hides(row.id ?? '', row.statement ?? '', carriedTexts(e))
        known.set(e, hidden)
      }
      return hidden
    }
  },
}
