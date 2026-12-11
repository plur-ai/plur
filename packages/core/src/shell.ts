/**
 * Safe shell-argument quoting, `plur` command formatting, and untrusted-text escaping.
 * Rule: exact byte-for-byte form across target shells, or null. Node built-ins only (`@plur-ai/core/shell`).
 */
import { homedir } from 'os'
import { join, resolve } from 'path'

/** C0/C1 controls, DEL, and Unicode line/paragraph separators. */
const LINE_UNSAFE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/

/** Bidi controls and zero-width characters that can disguise displayed text. */
const INVISIBLE = /[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/

/** Chars active inside double quotes in cmd, PowerShell, or Git Bash (incl. curly double quotes). */
const WIN32_SHELL_UNSAFE = /[$`%!"\u201c\u201d\u201e]/

/** Straight and curly single quotes (PowerShell ends single-quoted strings on curly ones too). */
const POSIX_QUOTE = /['\u2018-\u201b]/

/** Characters safe unquoted across sh, bash, zsh, cmd, and PowerShell. */
const BARE = /^[A-Za-z0-9_./:-]+$/

/** Same as BARE for Windows shells, allowing non-leading `~` (8.3 short paths). */
const BARE_WIN32 = /^[A-Za-z0-9_./:-][A-Za-z0-9_./:~-]*$/

/** Valid scope syntax (`global` or `<kind>:<name>` with shell-inert characters). */
export const SCOPE_GRAMMAR = /^(?:global|[a-z][a-z0-9-]*:[A-Za-z0-9][A-Za-z0-9._@/:-]{0,199})$/

/** Why a value has no safe form as a shell argument. */
export type ShellArgProblem =
  | 'empty'
  | 'line'
  | 'invisible'
  | 'shell'
  | 'backslash'
  | 'double-backslash'
  | 'quote'

export interface ShellOptions {
  /** `'sh'` permits POSIX `'\''` quoting for `/bin/sh` callers (ignored on Windows). */
  shell?: 'sh'
}

/** Reason `value` cannot be quoted as an exact shell argument on `platform`, or null ({@link shellArg} returns null for exactly these). */
export function shellArgProblem(
  value: string, platform: NodeJS.Platform = process.platform, opts: ShellOptions = {},
): ShellArgProblem | null {
  if (value === '') return 'empty'
  if (LINE_UNSAFE.test(value)) return 'line'
  if (INVISIBLE.test(value)) return 'invisible'
  if (platform === 'win32') {
    if (WIN32_SHELL_UNSAFE.test(value)) return 'shell'
    if (value.endsWith('\\')) return 'backslash'
    if (value.includes('\\\\')) return 'double-backslash'
    return null
  }
  if (opts.shell !== 'sh' && POSIX_QUOTE.test(value)) return 'quote'
  return null
}

/** True when `text` has no line-breaking, control, or invisible characters. */
export function isDisplaySafeText(text: string): boolean {
  return !LINE_UNSAFE.test(text) && !INVISIBLE.test(text)
}

/** True when `value` needs no quoting in any shell `platform` has. */
export function isBareShellWord(value: string, platform: NodeJS.Platform = process.platform): boolean {
  return (platform === 'win32' ? BARE_WIN32 : BARE).test(value)
}

/** Quote `value` as one exact shell argument (bare, POSIX `'...'`, or Windows `"..."`), or null; never a best-effort string. */
export function shellArg(value: string, platform: NodeJS.Platform = process.platform, opts: ShellOptions = {}): string | null {
  if (shellArgProblem(value, platform, opts) !== null) return null
  if (isBareShellWord(value, platform)) return value
  if (platform === 'win32') return `"${value}"`
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/** Quote a scope matching {@link SCOPE_GRAMMAR}, or null. */
export function scopeArg(scope: string, platform: NodeJS.Platform = process.platform, opts: ShellOptions = {}): string | null {
  return SCOPE_GRAMMAR.test(scope) ? shellArg(scope, platform, opts) : null
}

/** One argument of {@link plurCommand}. */
export type PlurCommandArg =
  | string
  | { scope: string }
  | { placeholder: string }

export interface PlurCommandOptions extends ShellOptions {
  platform?: NodeJS.Platform
  /** Target store; adds `--path` when not `~/.plur`. */
  store?: string
}

const PLACEHOLDER = /^<[a-z][a-z-]*>$/

/** Format `plur [--path <store>] <args…>`, or null when any part lacks an exact form (never partial or guessed). */
export function plurCommand(args: readonly PlurCommandArg[], opts: PlurCommandOptions = {}): string | null {
  if (args.length === 0) return null
  const platform = opts.platform ?? process.platform
  const words = ['plur']
  if (opts.store !== undefined && !isDefaultStore(opts.store)) {
    const store = shellArg(resolve(opts.store), platform, opts)
    if (store === null) return null
    words.push('--path', store)
  }
  for (const arg of args) {
    let word: string | null
    if (typeof arg === 'string') word = shellArg(arg, platform, opts)
    else if ('placeholder' in arg) word = PLACEHOLDER.test(arg.placeholder) ? arg.placeholder : null
    else word = scopeArg(arg.scope, platform, opts)
    if (word === null) return null
    words.push(word)
  }
  return words.join(' ')
}

/** True when `store` is the store a bare `plur` command acts on, `~/.plur`. */
export function isDefaultStore(store: string): boolean {
  return resolve(store) === resolve(join(homedir(), '.plur'))
}

/** JSON-quote untrusted text and escape line/invisible/shell-active chars so it is never printed raw or starts a new line. */
export function escapedText(text: string, opts: { max?: number } = {}): string {
  const shown = opts.max !== undefined && text.length > opts.max ? text.slice(0, opts.max) + '…' : text
  return JSON.stringify(shown).replace(
    /[$`'\u007f-\u009f\u2018-\u201e\u2028\u2029\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g,
    c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
  )
}
