/**
 * Model calls an extension makes through `ctx.llm`. The model is
 * the host's: a function given to the engine. Core makes no network call.
 */
import { mkdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { atomicWrite } from '../atomic-write.js'
import { withLock } from '../file-lock.js'
import { extensionsDir } from './records.js'
import { PlurError } from '../errors.js'

export const LLM_PROMPT_MAX_CHARS = 200_000
export const LLM_REPLY_MAX_CHARS = 200_000

/** `ctx.llm` could not be used. `code` says why. */
export class ExtensionLlmError extends PlurError {
  override readonly code: 'no_model' | 'budget' | 'too_large'
  constructor(code: 'no_model' | 'budget' | 'too_large', readonly extension: string, why: string) {
    super(code, `extension "${extension}" cannot call a model: ${why}`)
    this.code = code
    this.name = 'ExtensionLlmError'
  }
}

/**
 * Count one model call against the extension's daily budget. False when it is
 * used up. The count is kept outside the extension's own records, per UTC day.
 */
export function takeLlmCall(root: string, extension: string, perDay: number, now: Date): boolean {
  const path = join(extensionsDir(root), '.model-calls.json')
  const day = now.toISOString().slice(0, 10)
  mkdirSync(extensionsDir(root), { recursive: true, mode: 0o700 })
  return withLock(path, () => {
    let calls: Record<string, number> = {}
    try {
      const doc = JSON.parse(readFileSync(path, 'utf8')) as { day?: unknown; calls?: Record<string, number> }
      if (doc.day === day && doc.calls && typeof doc.calls === 'object') calls = doc.calls
    } catch { /* none yet today */ }
    const used = Number.isSafeInteger(calls[extension]) ? calls[extension] : 0
    if (used >= perDay) return false
    atomicWrite(path, JSON.stringify({ day, calls: { ...calls, [extension]: used + 1 } }) + '\n', { mode: 0o600 })
    return true
  })
}
