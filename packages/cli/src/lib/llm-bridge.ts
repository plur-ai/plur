/**
 * The CLI's ONE model bridge: how a command that needs judgement gets an
 * `LlmFunction`. Core never calls a model itself (no external calls in core);
 * it takes this function. Used by `plur consolidate`, `plur enrich`,
 * `plur pin audit` and `plur tensions --scan`.
 *
 * Precedence:
 *  1. A host model command — `--llm-cmd "<shell command>"`, else the
 *     `PLUR_LLM_CMD` environment variable. The prompt is written to its stdin
 *     and its stdout is the reply (e.g. `claude -p --model opus`), so the host
 *     lends PLUR its own model and login without PLUR holding an API key.
 *     Per-call limit: `PLUR_LLM_TIMEOUT_MS`, default 10 minutes.
 *  2. An explicit OpenAI-compatible endpoint — `--llm-base-url` +
 *     `--llm-api-key-env <VAR>` (the key read from that environment variable;
 *     `--llm-api-key <key>` still works and warns: argv lands in shell
 *     history and the process list) (+ `--model`). The base URL must be
 *     https, or plain http to a loopback address only (S13). Same time limit,
 *     and the same 4 MB cap on a reply.
 *  3. ONLY for callers that opt in with `allowEnvKeys` (`plur tensions`, whose
 *     existing users rely on it): `OPENROUTER_API_KEY`, else `OPENAI_API_KEY`.
 *     The newer commands never pick up an API key from the environment on
 *     their own; with no explicit bridge they refuse ({@link missingLlmMessage}).
 */
import type { LlmFunction } from '@plur-ai/core'
import { DEFAULT_LLM_TIMEOUT_MS, LLM_CMD_ENV, LLM_MODEL_ENV, LLM_TIMEOUT_ENV, llmTimeoutMs, makeCommandLlm, makeHttpLlm, MAX_LLM_OUTPUT_BYTES, UNSPECIFIED_MODEL } from '@plur-ai/gateway/harness'

export { makeCommandLlm, llmTimeoutMs, LLM_CMD_ENV, LLM_MODEL_ENV, LLM_TIMEOUT_ENV, DEFAULT_LLM_TIMEOUT_MS, UNSPECIFIED_MODEL, MAX_LLM_OUTPUT_BYTES }

/** An OpenAI-compatible chat-completions endpoint: the one client cli and mcp share. */
export { makeHttpLlm }

export interface LlmBridgeOptions {
  /** `--llm-cmd`. */
  llmCmd?: string
  /** `--llm-base-url`. */
  baseUrl?: string
  /** `--llm-api-key` (warned: visible in shell history and the process list). */
  apiKey?: string
  /** `--llm-api-key-env`: the NAME of the environment variable holding the key. */
  apiKeyEnv?: string
  /** `--model`: the endpoint's model, or the name recorded for a command bridge. */
  model?: string
  /**
   * Fall back to OPENROUTER_API_KEY / OPENAI_API_KEY. Only `plur tensions`
   * sets this (existing behaviour); the newer commands must not.
   */
  allowEnvKeys?: boolean
}

const LLM_FLAG_OPTION = new Map<string, 'llmCmd' | 'baseUrl' | 'apiKey' | 'apiKeyEnv' | 'model'>([
  ['--llm-cmd', 'llmCmd'], ['--llm-base-url', 'baseUrl'], ['--llm-api-key', 'apiKey'], ['--llm-api-key-env', 'apiKeyEnv'], ['--model', 'model'],
])

/** Store a model flag's value (read through `value`) into `into`; false when `flag` is not a model flag. */
export function takeLlmFlag(flag: string, value: () => string | undefined, into: LlmBridgeOptions): boolean {
  const key = LLM_FLAG_OPTION.get(flag)
  if (!key) return false
  into[key] = value()
  return true
}

export interface ResolvedLlm {
  llm: LlmFunction
  /** Model name to record on what it produced. */
  model: string
  /** Which bridge was chosen, for the user (never a secret). */
  via: '--llm-cmd' | 'PLUR_LLM_CMD' | '--llm-base-url' | 'OPENROUTER_API_KEY' | 'OPENAI_API_KEY'
  /** The shell command, for a command bridge. */
  command?: string
}

/**
 * S13: why `url` may not carry an API key, or null when it may. https is
 * required; plain http only to a loopback host (localhost, 127.0.0.0/8, ::1),
 * where the key never leaves the machine.
 */
export function checkLlmBaseUrl(url: string): string | null {
  let u: URL
  try { u = new URL(url) } catch { return `--llm-base-url is not a valid URL: ${url}` }
  if (u.protocol === 'https:') return null
  if (u.protocol === 'http:') {
    const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase()
    if (host === 'localhost' || host === '::1' || /^127(?:\.\d{1,3}){3}$/.test(host)) return null
    return `--llm-base-url must use https (plain http is allowed only to localhost / 127.0.0.1 / ::1): the API key would be sent in clear text to ${u.host}`
  }
  return `--llm-base-url must be an https URL, got ${u.protocol}`
}

/**
 * Pick the model bridge by the precedence above. Undefined when none applies.
 * Throws (message safe to print, never a key) on an unusable endpoint: a
 * base URL that is not https or loopback http, a named key variable that is
 * unset, or both key options at once.
 */
export function resolveLlm(
  opts: LlmBridgeOptions = {},
  env: NodeJS.ProcessEnv = process.env,
  io: { warn?: (line: string) => void } = {},
): ResolvedLlm | undefined {
  const flagCmd = opts.llmCmd?.trim()
  const envCmd = env[LLM_CMD_ENV]?.trim()
  const command = flagCmd || envCmd
  if (command) {
    return {
      llm: makeCommandLlm(command, { timeoutMs: llmTimeoutMs(env) }),
      model: opts.model ?? (env[LLM_MODEL_ENV]?.trim() || UNSPECIFIED_MODEL),
      via: flagCmd ? '--llm-cmd' : 'PLUR_LLM_CMD',
      command,
    }
  }
  if (opts.baseUrl) {
    const bad = checkLlmBaseUrl(opts.baseUrl)
    if (bad) throw new Error(bad)
    if (opts.apiKey !== undefined && opts.apiKeyEnv !== undefined) throw new Error('Give either --llm-api-key or --llm-api-key-env, not both.')
    let apiKey = opts.apiKey ?? ''
    if (opts.apiKeyEnv !== undefined) {
      const v = env[opts.apiKeyEnv]
      if (!v) throw new Error(`--llm-api-key-env ${opts.apiKeyEnv}: that environment variable is not set (or empty).`)
      apiKey = v
    } else if (opts.apiKey) {
      (io.warn ?? (l => process.stderr.write(l + '\n')))(
        'Warning: --llm-api-key puts the key in your shell history and the process list. Use --llm-api-key-env <VAR> instead.')
    }
    const model = opts.model ?? 'gpt-4o-mini'
    return { llm: makeHttpLlm(opts.baseUrl, apiKey, model, { timeoutMs: llmTimeoutMs(env) }), model, via: '--llm-base-url' }
  }
  if (opts.allowEnvKeys) {
    // The tension scan's long-standing env-key bridge, model defaults as before.
    if (env.OPENROUTER_API_KEY) {
      const model = 'openai/gpt-4o-mini'
      return { llm: makeHttpLlm('https://openrouter.ai/api/v1', env.OPENROUTER_API_KEY, model, { timeoutMs: llmTimeoutMs(env) }), model, via: 'OPENROUTER_API_KEY' }
    }
    if (env.OPENAI_API_KEY) {
      const model = 'gpt-4o-mini'
      return { llm: makeHttpLlm('https://api.openai.com/v1', env.OPENAI_API_KEY, model, { timeoutMs: llmTimeoutMs(env) }), model, via: 'OPENAI_API_KEY' }
    }
  }
  return undefined
}

/** The refusal printed when a command needs a model and none was given. */
export function missingLlmMessage(command: string, opts: { allowEnvKeys?: boolean; extra?: string } = {}): string {
  const lines = [
    `${command} needs a model. Give it one of:`,
    `  --llm-cmd "<command>"  or  ${LLM_CMD_ENV}="<command>"   the prompt goes to its stdin, its stdout is the answer`,
    `                                                     (for example ${LLM_CMD_ENV}="claude -p --model opus")`,
    '  --llm-base-url <https-url> --llm-api-key-env <VAR> [--model <name>]   an OpenAI-compatible endpoint, key read from $VAR',
  ]
  if (opts.allowEnvKeys) lines.push('  or set OPENROUTER_API_KEY / OPENAI_API_KEY')
  else lines.push('An API key in the environment (OPENROUTER_API_KEY / OPENAI_API_KEY) is not used on its own; name it with --llm-base-url and --llm-api-key-env.')
  if (opts.extra) lines.push(opts.extra)
  return lines.join('\n')
}

/** resolveLlm for a command: an unusable endpoint exits 1 with the reason. */
export function resolveLlmOrExit(opts: LlmBridgeOptions, env: NodeJS.ProcessEnv = process.env): ResolvedLlm | undefined {
  try {
    return resolveLlm(opts, env)
  } catch (err) {
    process.stderr.write(`${(err as Error).message}\n`)
    process.exit(1)
  }
}
