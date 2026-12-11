/**
 * Zero-dependency declarative CLI flag parser.
 *
 * Supports `--` end-of-flags separator universally, `--flag=value`, boolean,
 * string, number, and repeatable string flags, aliases, and missing-value
 * reporting. `deriveFlags` builds the `FLAGS` / `FLAGS_WITH_VALUES` arrays that
 * `known-flags.ts` validates against, keeping one source of truth per command.
 */

export type FlagKind = 'boolean' | 'string' | 'number' | 'strings'

export interface FlagDef {
  /** Primary flag token, e.g. `'--scope'`. */
  flag: string
  /** Optional alias tokens, e.g. `['-h']`. */
  aliases?: readonly string[]
  /** Value type. */
  kind: FlagKind
  /** Accept values beginning with `-` (e.g. `--token -`, secrets, negative numbers). */
  allowDashValue?: boolean
}

export type FlagSpec = Record<string, FlagDef>

export type FlagValues<S extends FlagSpec> = {
  [K in keyof S]:
    S[K]['kind'] extends 'boolean' ? boolean :
    S[K]['kind'] extends 'number' ? number | undefined :
    S[K]['kind'] extends 'strings' ? string[] :
    string | undefined
}

export interface ParsedFlags<S extends FlagSpec> {
  values: FlagValues<S>
  /** Positional arguments, including every token after a bare `--` verbatim. */
  positionals: string[]
  /** Unrecognised flag-shaped tokens encountered before `--`. */
  unknown: string[]
  /** First parse error (missing value or invalid number), if any. */
  error?: string
  /** Flag token that caused `error`. */
  errorFlag?: string
  /** Next/raw token that caused `error` (or undefined at end of argv). */
  errorRaw?: string
}

/** Global flags accepted by every command and stripped before dispatch. */
export const GLOBAL_FLAGS = ['--json', '--quiet', '--fast', '--path', '--help', '--version'] as const

/** Shared LLM bridge flag definitions used by commands that call an LLM. */
export const LLM_FLAG_SPEC = {
  llmCmd: { flag: '--llm-cmd', kind: 'string' },
  llmBaseUrl: { flag: '--llm-base-url', kind: 'string' },
  llmApiKey: { flag: '--llm-api-key', kind: 'string', allowDashValue: true },
  llmApiKeyEnv: { flag: '--llm-api-key-env', kind: 'string' },
  model: { flag: '--model', kind: 'string' },
} as const satisfies FlagSpec

/**
 * Split `--flag=value` into `--flag` and `value`. Only the first `=` splits;
 * positional arguments and everything after `--` pass through unchanged.
 */
export function expandEqualsFlags(argv: readonly string[]): string[] {
  const out: string[] = []
  let seenSeparator = false
  for (const arg of argv) {
    if (arg === '--') { seenSeparator = true; out.push(arg); continue }
    const m = seenSeparator ? null : /^(--[A-Za-z][A-Za-z0-9-]*)=([\s\S]*)$/.exec(arg)
    if (m) out.push(m[1], m[2])
    else out.push(arg)
  }
  return out
}

/** Levenshtein edit distance, used for mistyped-flag suggestions. */
export function editDistance(a: string, b: string): number {
  const rows = Array.from({ length: a.length + 1 }, (_, i) =>
    Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)))
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      rows[i][j] = a[i - 1] === b[j - 1]
        ? rows[i - 1][j - 1]
        : 1 + Math.min(rows[i - 1][j], rows[i][j - 1], rows[i - 1][j - 1])
    }
  }
  return rows[a.length][b.length]
}

/** Derive `FLAGS` and `FLAGS_WITH_VALUES` for `known-flags.ts` from a declarative spec. */
export function deriveFlags(spec: FlagSpec): { FLAGS: string[]; FLAGS_WITH_VALUES: string[] } {
  const flags: string[] = []
  const withValues: string[] = []
  for (const def of Object.values(spec)) {
    const names = [def.flag, ...(def.aliases ?? [])]
    for (const name of names) {
      if ((GLOBAL_FLAGS as readonly string[]).includes(name) || name === '-h') continue
      flags.push(name)
      if (def.kind !== 'boolean') withValues.push(name)
    }
  }
  return { FLAGS: flags, FLAGS_WITH_VALUES: withValues }
}

/**
 * Parse `rawArgv` according to `spec`.
 * Never throws; missing values and invalid numbers are returned on `error`.
 */
export function parseFlags<S extends FlagSpec>(
  rawArgv: readonly string[],
  spec: S,
  opts?: {
    /** Reject a value that begins with `--<letter>` (default true). */
    rejectFlagAsValue?: boolean
    /**
     * When set to the command name, a value starting with `-` after `--` is
     * refused rather than read as a flag or positional (preserves `--` safety
     * for commands whose positional values cannot begin with `-`).
     */
    rejectDashAfterSeparator?: string
    /** Invoked for each parsed value flag (useful for duplicate/conflict checks). */
    onValue?: (key: keyof S, flag: string, raw: string) => string | void
  },
): ParsedFlags<S> {
  const argv = expandEqualsFlags(rawArgv)
  const byToken = new Map<string, { key: keyof S; def: FlagDef }>()
  const values = {} as Record<string, unknown>

  for (const [key, def] of Object.entries(spec)) {
    values[key] = def.kind === 'boolean' ? false : def.kind === 'strings' ? [] : undefined
    byToken.set(def.flag, { key, def })
    for (const alias of def.aliases ?? []) byToken.set(alias, { key, def })
  }

  const positionals: string[] = []
  const unknown: string[] = []
  const rejectFlagAsValue = opts?.rejectFlagAsValue !== false

  const fail = (flag: string, raw: string | undefined, message: string): ParsedFlags<S> => ({
    values: values as FlagValues<S>, positionals, unknown, error: message, errorFlag: flag, errorRaw: raw,
  })

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]
    if (token === '--') {
      const rest = argv.slice(i + 1)
      if (opts?.rejectDashAfterSeparator) {
        // After `--`, a value starting with `-` is refused rather than read as a flag.
        const dashed = rest.find(v => v.startsWith('-'))
        if (dashed !== undefined) {
          return fail('--', dashed, `plur ${opts.rejectDashAfterSeparator} cannot take a value that begins with "-" (got ${JSON.stringify(dashed)}), even after \`--\`.`)
        }
      }
      positionals.push(...rest)
      break
    }
    const entry = byToken.get(token)
    if (!entry) {
      if (/^-{1,2}[A-Za-z]/.test(token)) unknown.push(token)
      else positionals.push(token)
      continue
    }
    const { key, def } = entry
    if (def.kind === 'boolean') {
      values[key as string] = true
      continue
    }
    const next = argv[i + 1]
    const looksLikeFlag = next !== undefined && (def.allowDashValue ? /^--[A-Za-z]/ : /^-{1,2}[A-Za-z]/).test(next)
    if (next === undefined || (rejectFlagAsValue && looksLikeFlag)) {
      return fail(token, next, `${token} needs a value, but the next argument was ${next ?? '(nothing)'}.`)
    }
    i++
    const hookErr = opts?.onValue?.(key, token, next)
    if (hookErr) return fail(token, next, hookErr)
    if (def.kind === 'string') {
      values[key as string] = next
    } else if (def.kind === 'strings') {
      (values[key as string] as string[]).push(next)
    } else if (def.kind === 'number') {
      const n = Number(next)
      if (next.trim() === '' || Number.isNaN(n)) {
        return fail(token, next, `${token} must be a number, got: ${next}`)
      }
      values[key as string] = n
    }
  }

  return { values: values as FlagValues<S>, positionals, unknown }
}
