/**
 * What a forget by content keeps out of the store (#2021).
 *
 * A suppression holds fingerprints, not text: a keyed hash of what was
 * forgotten. The key is in its own file, so the list alone does not let
 * anyone try out guesses. Whoever can read both files can test a guess, as
 * they can read the forgotten rows of the store itself.
 *
 * Text is compared as a run of letters and digits: case, accents' spelling,
 * spaces and punctuation do not count, and a digit said as a word is the
 * digit. So "555-0123", "555 0123" and "five five five, oh one two three" are
 * one value. Matching starts and ends at word borders: 4417 is not in 44170.
 */
import { createHmac, randomBytes } from 'crypto'
import { existsSync, readFileSync } from 'fs'
import yaml from 'js-yaml'
import { dirname, join } from 'path'
import { z } from 'zod'
import { atomicWrite } from './atomic-write.js'
import { userStructuredData } from './content-fields.js'
import { ftsTokenize } from './fts.js'
import { escapedText } from './shell.js'

/**
 * `value`: the text named by the owner, wherever it appears. `statement`: a
 * forgotten memory, word for word. Both refuse a save. `number` (a long number
 * inside the value) and `words` (a forgotten statement's words in another
 * order) only flag one.
 */
const MarkSchema = z.object({
  kind: z.enum(['value', 'statement', 'number', 'words']),
  /** Characters in the text the fingerprint is of, and a 12-bit checksum of it: most texts are ruled out without hashing them. */
  length: z.number().int().positive(),
  check: z.number().int(),
  fingerprint: z.string(),
})
export type SuppressionMark = z.infer<typeof MarkSchema>

export const SuppressionSchema = z.object({
  id: z.string(),
  created_at: z.string(),
  status: z.enum(['active', 'lifted']),
  lifted_at: z.string().optional(),
  /** Memories this forget retired. */
  forgotten: z.array(z.string()),
  /** Memories that carry the value and that the owner chose to keep. */
  kept: z.array(z.string()),
  /** Memories that carry the value and that whoever asked may not see: left as they are. Not shown. */
  unseen: z.array(z.string()).optional(),
  /** Emptied when the suppression is lifted. */
  marks: z.array(MarkSchema),
})
export type Suppression = z.infer<typeof SuppressionSchema>

/** The shortest value that can be forgotten by content, in letters and digits. */
export const MIN_VALUE_LENGTH = 4
/** How long a number inside the value must be to be recognised on its own. */
const MIN_NUMBER_LENGTH = 5
const MIN_WORDS = 3

const DIGIT_WORDS = new Map(['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'].map((w, i) => [w, String(i)]).concat([['oh', '0']]) as Array<[string, string]>)

/** The words of a text, as they are compared. */
export function comparableWords(text: string): string[] {
  return (text.normalize('NFKC').toLowerCase().match(/[\p{L}\p{M}]+|\p{N}+/gu) ?? []).map(w => DIGIT_WORDS.get(w) ?? w)
}

/** The numbers of a text, neighbouring digit groups joined: "555-0123" is one number. */
function numbers(words: readonly string[]): string[] {
  const out: string[] = []
  let run = ''
  for (const w of [...words, '']) {
    if (/^\p{N}+$/u.test(w)) run += w
    else { if (run) out.push(run); run = '' }
  }
  return out
}

/** Is `run` in `words`, starting and ending at word borders? */
function carriesRun(words: readonly string[], run: string): boolean {
  for (let i = 0; i < words.length; i++) {
    let rest = run
    for (let j = i; j < words.length && rest.startsWith(words[j]); j++) {
      rest = rest.slice(words[j].length)
      if (rest === '') return true
    }
  }
  return false
}

/**
 * Does a value point at one thing? A number of five or more digits, or two
 * different words of three or more letters, common words such as "with" and
 * "the" not counted. Anything else is part of too many memories to be
 * forgotten on an agent's word.
 */
export function isSpecificValue(value: string): boolean {
  const words = comparableWords(value)
  return numbers(words).some(n => n.length >= MIN_NUMBER_LENGTH)
    || new Set(words.filter(w => /^[\p{L}\p{M}]{3,}$/u.test(w) && ftsTokenize(w).length > 0)).size >= 2
}

/** How a text relates to a value, while the value is in hand. Null: not at all, as far as words tell. */
export function matchValue(value: string, text: string): 'exact' | 'near' | null {
  const wanted = comparableWords(value)
  const words = comparableWords(text)
  if (wanted.length === 0) return null
  if (carriesRun(words, wanted.join(''))) return 'exact'
  // The numbers decide first: the same name with another number is another fact.
  const nums = numbers(wanted)
  if (!nums.every(n => carriesRun(words, n))) return null
  if (nums.some(n => n.length >= MIN_NUMBER_LENGTH)) return 'near'
  const have = new Set(words)
  const distinct = [...new Set(wanted)].filter(w => w.length > 2)
  return distinct.length >= MIN_WORDS && distinct.filter(w => have.has(w)).length / distinct.length >= 0.75 ? 'near' : null
}

/** Could a text found by meaning be about this value? Not when the value's numbers are missing from it. */
export function sameNumbers(value: string, text: string): boolean {
  const words = comparableWords(text)
  return numbers(comparableWords(value)).every(n => carriesRun(words, n))
}

/** Marks of one form are compared with each other: a run of text inside another, a whole statement, a set of words. */
const FORM = { value: 'run', number: 'run', statement: 'statement', words: 'words' } as const
type Form = typeof FORM[SuppressionMark['kind']]

const fingerprint = (key: string, form: Form, text: string): string => createHmac('sha256', key).update(`${form}\n${text}`).digest('hex')
/** FNV-1a, started from the key. */
function checksum(key: string, text: string): number {
  let h = Number.parseInt(key.slice(0, 8), 16) >>> 0
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193)
  return (h ^ (h >>> 12) ^ (h >>> 24)) & 0xfff
}
const wordSet = (words: readonly string[]): string[] => [...new Set(words)].sort()

/** The fingerprints to keep for a value and the statements forgotten with it. */
export function marksFor(key: string, value: string, statements: readonly string[]): SuppressionMark[] {
  const marks: SuppressionMark[] = []
  const add = (kind: SuppressionMark['kind'], text: string): void => {
    const mark = { kind, length: text.length, check: checksum(key, text), fingerprint: fingerprint(key, FORM[kind], text) }
    if (text && !marks.some(m => FORM[m.kind] === FORM[kind] && m.fingerprint === mark.fingerprint)) marks.push(mark)
  }
  const words = comparableWords(value)
  add('value', words.join(''))
  for (const n of numbers(words)) if (n.length >= MIN_NUMBER_LENGTH) add('number', n)
  for (const s of statements) {
    const w = comparableWords(s)
    add('statement', w.join(''))
    if (wordSet(w).length >= MIN_WORDS) add('words', wordSet(w).join(' '))
  }
  return marks
}

export interface SuppressionHit {
  id: string
  match: 'exact' | 'near'
  /** The command that lifts it, for this store. */
  lift?: string
}

type Known = SuppressionMark & { suppression: string }

/** Looks texts up in a list of suppressions. Built once, used for many texts. */
export class SuppressionMatcher {
  /** By form, then by length and checksum. */
  private readonly known: Record<Form, Map<string, Known[]>> = { run: new Map(), statement: new Map(), words: new Map() }
  private readonly runLengths = new Set<number>()
  private readonly kept = new Map<string, Set<string>>()

  constructor(private readonly key: string, active: readonly Suppression[]) {
    for (const s of active) {
      for (const id of [...s.kept, ...(s.unseen ?? [])]) this.kept.set(id, (this.kept.get(id) ?? new Set()).add(s.id))
      for (const m of s.marks) {
        const form = this.known[FORM[m.kind]]
        const at = `${m.length}:${m.check}`
        form.set(at, [...(form.get(at) ?? []), { ...m, suppression: s.id }])
        if (FORM[m.kind] === 'run') this.runLengths.add(m.length)
      }
    }
  }

  private lookup(form: Form, text: string): Known[] {
    const maybe = this.known[form].get(`${text.length}:${checksum(this.key, text)}`)
    if (!maybe) return []
    const print = fingerprint(this.key, form, text)
    return maybe.filter(m => m.fingerprint === print)
  }

  private runsIn(words: readonly string[]): Known[] {
    const found: Known[] = []
    const longest = Math.max(0, ...this.runLengths)
    for (let i = 0; i < words.length; i++) {
      let run = ''
      for (let j = i; j < words.length && run.length < longest; j++) {
        run += words[j]
        if (this.runLengths.has(run.length)) found.push(...this.lookup('run', run))
      }
    }
    return found
  }

  /** What a text about to be saved matches: a refusal first, else something close. */
  find(statement: string | undefined, others: readonly string[]): SuppressionHit | null {
    const words = statement === undefined ? [] : comparableWords(statement)
    const found = [words, ...others.map(comparableWords)].flatMap(w => this.runsIn(w))
    if (words.length > 0) found.push(...this.lookup('statement', words.join('')), ...this.lookup('words', wordSet(words).join(' ')))
    const exact = found.find(m => m.kind === 'value' || m.kind === 'statement')
    const hit = exact ?? found[0]
    return hit ? { id: hit.suppression, match: exact ? 'exact' : 'near' } : null
  }

  /** May a stored memory not be given, because it carries something forgotten? One the owner chose to keep may. */
  hides(id: string, statement: string, others: readonly string[]): boolean {
    const refuses = (m: Known): boolean => (m.kind === 'value' || m.kind === 'statement') && !this.kept.get(id)?.has(m.suppression)
    const words = comparableWords(statement)
    return this.lookup('statement', words.join('')).some(refuses) || this.runsIn(words).some(refuses)
      || others.some(text => this.runsIn(comparableWords(text)).some(refuses))
  }
}

/** The fields of a memory, a save or a timeline entry that hold what somebody wrote. Ids, dates and counters are not text. */
const TEXT_FIELDS = [
  'summary', 'context', 'rationale', 'source', 'domain', 'tags', 'contraindications', 'abstract', 'locked_reason', 'applies_when',
  'dual_coding', 'knowledge_anchors', 'entities', 'measured_under', 'verticals', 'epistemic', 'reconsider_when', 'structured_data',
] as const

function textsIn(value: unknown, into: string[], depth = 0): string[] {
  if (typeof value === 'string') into.push(value)
  else if (typeof value === 'number') into.push(String(value))
  else if (value !== null && typeof value === 'object' && depth < 64) for (const v of Object.values(value)) textsIn(v, into, depth + 1)
  return into
}

/** Everything written on a record besides its statement. */
export function carriedTexts(record: object | undefined): string[] {
  const out: string[] = []
  if (record) for (const field of TEXT_FIELDS) {
    const value = (record as Record<string, unknown>)[field]
    if (value != null) textsIn(field === 'structured_data' ? userStructuredData(value) : value, out)
  }
  return out
}

const keyPath = (path: string): string => join(dirname(path), 'suppressions.key')

/** The key of this store's fingerprints; made on first use when `create`. */
export function suppressionKey(path: string, create = false): string {
  const file = keyPath(path)
  const kept = existsSync(file) ? readFileSync(file, 'utf8').trim() : ''
  // An emptied or cut-off key would match nothing.
  if (/^[0-9a-f]{64}$/.test(kept)) return kept
  if (!create) throw new Error(`${file} is missing or damaged, so ${path}, the list of what was forgotten by content, cannot be used. Nothing is saved or given until it is back. Restore it from a backup, or delete suppressions.yaml to give up the list.`)
  const key = randomBytes(32).toString('hex')
  atomicWrite(file, `${key}\n`, { mode: 0o600 })
  return key
}

/** Read the list. A file that cannot be read throws: read as empty, it would let everything back in. */
export function loadSuppressions(path: string): Suppression[] {
  if (!existsSync(path)) return []
  try {
    return z.array(SuppressionSchema).parse(yaml.load(readFileSync(path, 'utf8')))
  } catch (err) {
    throw new Error(`${path}, the list of what was forgotten by content, cannot be read (${err instanceof z.ZodError ? 'its contents are not such a list' : (err as Error).message.split('\n')[0]}). Nothing is saved or given until it is back. Restore it from a backup, or delete it to give up the list.`)
  }
}

export function saveSuppressions(path: string, list: readonly Suppression[]): void {
  atomicWrite(path, yaml.dump(list, { lineWidth: 120, noRefs: true }), { mode: 0o600 })
}

export function suppressionMatcher(path: string): SuppressionMatcher | null {
  const list = loadSuppressions(path).filter(s => s.status === 'active')
  return list.length > 0 ? new SuppressionMatcher(suppressionKey(path), list) : null
}

/** Why this store's memory is off because of the list, with the repair, in one line. Null: the list is fine, or there is none. */
export function suppressionProblem(root: string): string | null {
  const path = join(root, 'suppressions.yaml')
  let file = path
  try {
    loadSuppressions(path)
    file = keyPath(path)
    suppressionMatcher(path)
    return null
  } catch {
    return `PLUR memory is off: the list of forgotten values cannot be read. Repair: put ${escapedText(file)} back from a backup, ` +
      `or delete ${escapedText(path)} to give up the list; what was forgotten can then be saved again.`
  }
}
