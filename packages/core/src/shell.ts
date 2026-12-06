/**
 * The one place PLUR turns a value into a shell argument, a list of arguments
 * into a `plur …` command line, and untrusted text into something that can be
 * named in a sentence. Every command PLUR prints for a person or an agent to
 * run is built here, so the folder question, the trust command, the repair
 * command and the hook launcher share one rule.
 *
 * The rule is "exact or nothing": a value either gets a form that reaches the
 * program byte for byte in every shell it may be pasted into, or it gets
 * null and the caller says in words what to do by hand.
 *
 * This file imports Node built-ins only. It is published as the subpath
 * `@plur-ai/core/shell`, so a hook can use it without loading the engine.
 */
import { homedir } from 'os'
import { join, resolve } from 'path'

/**
 * Characters that can end or rewrite a line: C0 controls (NUL, tab, newline,
 * carriage return, ...), DEL, C1 controls (NEL is U+0085), and the Unicode
 * line and paragraph separators. A command is one line, so a value holding
 * one has no form.
 */
const LINE_UNSAFE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/

/**
 * Bidi controls and zero-width characters (U+200B-U+200F, U+202A-U+202E,
 * U+2066-U+2069, U+FEFF). They cannot break a line, but a command holding one
 * can display as something other than what it runs.
 */
const INVISIBLE = /[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/

/**
 * Windows arguments are double-quoted. Inside double quotes bash (Git Bash,
 * which Claude Code uses there) and PowerShell still run `$(...)` and
 * backticks, cmd expands `%VAR%` (and `!VAR!` with delayed expansion), and a
 * `"` ends the argument. PowerShell also ends a double-quoted string at the
 * curly double quotes U+201C, U+201D and U+201E. The curly single quotes are
 * inert inside double quotes.
 */
const WIN32_SHELL_UNSAFE = /[$`%!"\u201c\u201d\u201e]/

/**
 * POSIX arguments are single-quoted. sh, bash and zsh end a single-quoted
 * string only at `'`; PowerShell, which a macOS or Linux user may run as the
 * agent's shell, also ends it at the curly single quotes U+2018-U+201B, and
 * reads the sh idiom `'\''` as something else. So no one form of a value
 * holding any of them is exact in all four.
 */
const POSIX_QUOTE = /['\u2018-\u201b]/

/**
 * Characters no supported shell (sh, bash, zsh, cmd, PowerShell) reads
 * specially anywhere in a word. Left out on purpose: `~` (home expansion, and
 * a zsh glob operator), `,` (a PowerShell array), `@` (PowerShell splatting),
 * `=` (bash expands `a=~`), `+`, the backslash and every character outside
 * ASCII.
 */
const BARE = /^[A-Za-z0-9_./:-]+$/

/**
 * The same for the Windows shells (cmd, PowerShell, Git Bash), which read `~`
 * specially only at the start of a word: an 8.3 short name
 * (`C:/Users/JOHNW~1/.plur`) is bare there.
 */
const BARE_WIN32 = /^[A-Za-z0-9_./:-][A-Za-z0-9_./:~-]*$/

/**
 * A scope as PLUR writes it: `global`, or `<kind>:<name>` with a bounded name
 * of letters, digits and `. _ @ / : -`. No space, quote, `$` or control
 * character fits, so a scope that passes cannot carry shell syntax.
 */
export const SCOPE_GRAMMAR = /^(?:global|[a-z][a-z0-9-]*:[A-Za-z0-9][A-Za-z0-9._@/:-]{0,199})$/

/** Why a value has no safe form as a shell argument. */
export type ShellArgProblem =
  /** The empty string: some shells drop an empty argument. */
  | 'empty'
  /** A control or line-break character. */
  | 'line'
  /** An invisible or text-direction character. */
  | 'invisible'
  /** Windows: `$`, backtick, `%`, `!`, `"` or a curly double quote. */
  | 'shell'
  /** Windows: a trailing backslash, which escapes the closing quote. */
  | 'backslash'
  /** Windows: two backslashes in a row (a network path), which Git Bash reads as one. */
  | 'double-backslash'
  /** POSIX, shell unknown: a straight or curly single quote. */
  | 'quote'

export interface ShellOptions {
  /**
   * `'sh'`: the command is run by a POSIX sh-family shell and nothing else
   * (a hook command an editor hands to `/bin/sh`). A single quote is then
   * written with the sh idiom. Left out, the command may be pasted into any
   * shell the platform has, PowerShell included. Ignored on Windows.
   */
  shell?: 'sh'
}

/**
 * Why `value` cannot be one exact shell argument on `platform`, or null when
 * it can. {@link shellArg} returns null for exactly these values.
 */
export function shellArgProblem(
  value: string, platform: NodeJS.Platform = process.platform, opts: ShellOptions = {},
): ShellArgProblem | null {
  if (value === '') return 'empty'
  if (LINE_UNSAFE.test(value)) return 'line'
  if (INVISIBLE.test(value)) return 'invisible'
  if (platform === 'win32') {
    if (WIN32_SHELL_UNSAFE.test(value)) return 'shell'
    // `"C:\"`: under the Windows argv rules the trailing backslash escapes the
    // closing quote, so the value reaches the program wrong.
    if (value.endsWith('\\')) return 'backslash'
    // `"\\server\share"`: inside double quotes bash turns `\\` into `\`, so in
    // Git Bash the program would get another path (`\server\share`).
    if (value.includes('\\\\')) return 'double-backslash'
    return null
  }
  if (opts.shell !== 'sh' && POSIX_QUOTE.test(value)) return 'quote'
  return null
}

/**
 * True when `text` holds no line-breaking, control, bidi or zero-width
 * character: shown raw, it reads as what it is and stays on its line. Text
 * that fails goes through {@link escapedText} before a model or a person
 * sees it.
 */
export function isDisplaySafeText(text: string): boolean {
  return !LINE_UNSAFE.test(text) && !INVISIBLE.test(text)
}

/** True when `value` needs no quoting in any shell `platform` has. */
export function isBareShellWord(value: string, platform: NodeJS.Platform = process.platform): boolean {
  return (platform === 'win32' ? BARE_WIN32 : BARE).test(value)
}

/**
 * `value` as one shell argument, or null when no form is exact (see
 * {@link shellArgProblem}); never a best-effort string.
 * - Bare, when every character is in the safe set.
 * - POSIX: single quotes, in which sh, bash, zsh and PowerShell expand
 *   nothing. Double quotes would still run `$(...)` and backticks.
 * - Windows (cmd, PowerShell, Git Bash): double quotes, so Git Bash does not
 *   eat the backslashes of a path.
 */
export function shellArg(value: string, platform: NodeJS.Platform = process.platform, opts: ShellOptions = {}): string | null {
  if (shellArgProblem(value, platform, opts) !== null) return null
  if (isBareShellWord(value, platform)) return value
  if (platform === 'win32') return `"${value}"`
  // Only a known sh gets here with a quote in the value.
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/**
 * A scope as one shell argument, or null when it does not fit
 * {@link SCOPE_GRAMMAR} (or, in theory, has no exact form). A scope printed
 * in a command goes through here, whatever file or server it was read from.
 */
export function scopeArg(scope: string, platform: NodeJS.Platform = process.platform, opts: ShellOptions = {}): string | null {
  return SCOPE_GRAMMAR.test(scope) ? shellArg(scope, platform, opts) : null
}

/** One argument of {@link plurCommand}. */
export type PlurCommandArg =
  /** A value, quoted with {@link shellArg}. */
  | string
  /** A scope: it must fit {@link SCOPE_GRAMMAR}, and is then quoted like a value. */
  | { scope: string }
  /** A `<name>` the reader fills in, printed as written. */
  | { placeholder: string }

export interface PlurCommandOptions extends ShellOptions {
  platform?: NodeJS.Platform
  /**
   * The store the command must act on. When it is not `~/.plur` the command
   * names it with `--path`: the shell that runs the command usually has no
   * PLUR_PATH, so a bare command would write a store nobody reads.
   */
  store?: string
}

const PLACEHOLDER = /^<[a-z][a-z-]*>$/

/**
 * The command line `plur [--path <store>] <args…>`, or null when any part of
 * it cannot be quoted exactly; never a line with a part left out or guessed.
 */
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

/**
 * Untrusted text (a folder path, a file name, a value from a repository) as
 * quoted data: JSON string syntax, with DEL, the C1 controls, U+2028/U+2029
 * and the invisible characters escaped as well (JSON.stringify leaves those
 * raw). `$`, backtick, `'` and the curly quotes U+2018-U+201E are escaped
 * too, so a line holding the quoted text runs no command if an agent pastes
 * it into bash or PowerShell, and the text never starts a line of its own.
 * Every mention of such text outside a command uses this form. With `max`,
 * longer text is cut there and ends in an ellipsis.
 */
export function escapedText(text: string, opts: { max?: number } = {}): string {
  const shown = opts.max !== undefined && text.length > opts.max ? text.slice(0, opts.max) + '…' : text
  return JSON.stringify(shown).replace(
    /[$`'\u007f-\u009f\u2018-\u201e\u2028\u2029\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g,
    c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
  )
}
