import { exit } from '../output.js'

/**
 * `--hint key=value`, repeatable: what the caller tells extensions. Adds one
 * to `into`. A value that is JSON is passed as that (`--hint n=3`), any other
 * as text.
 */
export function takeHint(text: string | undefined, into: Record<string, unknown>): void {
  const at = text?.indexOf('=') ?? -1
  if (text === undefined || at < 1) exit(1, '--hint needs key=value')
  const value = text.slice(at + 1)
  let parsed: unknown = value
  try { parsed = JSON.parse(value) } catch { /* plain text */ }
  Object.defineProperty(into, text.slice(0, at), { value: parsed, enumerable: true, configurable: true, writable: true })
}

/** The hints as an option, or nothing when none was given. */
export const hintsOption = (hints: Record<string, unknown>): { hints?: Record<string, unknown> } => Object.keys(hints).length > 0 ? { hints } : {}
