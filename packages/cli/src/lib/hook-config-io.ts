import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { dirname } from 'path'

/**
 * Shared JSON config I/O and nested `{ matcher?, hooks: Spec[] }` hook-map
 * CRUD used by Claude Code (`commands/init.ts`), Codex (`codex-hooks.ts`),
 * Cursor (`cursor-hooks.ts`), and Antigravity (`antigravity-hooks.ts`).
 */

export interface NestedHookEntry<S> {
  matcher?: string
  hooks: S[]
}

export interface JsonObjectWriteRead {
  data: Record<string, unknown>
  /** false when the file exists but is unreadable or is not a JSON object. */
  ok: boolean
  raw: string | null
  unreadable?: string
}

/** Read-only best-effort JSON object reader. Returns `{}` if missing or invalid. */
export function readJsonObject(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {}
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {}
  } catch {
    return {}
  }
}

/**
 * Write-intent JSON object reader: a missing file is a fresh install
 * (`ok: true`, empty object); an existing file that cannot be read or does not
 * parse to a JSON object returns `ok: false` so callers refuse rather than
 * clobbering user data.
 */
export function readJsonObjectForWrite(path: string): JsonObjectWriteRead {
  if (!existsSync(path)) return { data: {}, ok: true, raw: null }
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (err) {
    return {
      data: {}, ok: false, raw: null,
      unreadable: (err as NodeJS.ErrnoException).code ?? (err as Error).message,
    }
  }
  try {
    const parsed: unknown = JSON.parse(text)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { data: parsed as Record<string, unknown>, ok: true, raw: text }
    }
  } catch { /* fall through to refusal */ }
  return { data: {}, ok: false, raw: text }
}

/** Write a JSON config file with 2-space indent + trailing newline, creating parent dirs. */
export function writeJsonConfig(path: string, data: unknown): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(data, null, 2) + '\n')
}

/** True when any nested `{ matcher?, hooks: [] }` event entry carries a PLUR hook spec. */
export function hasPlurNestedHooks<S>(
  hooksMap: Record<string, NestedHookEntry<S>[]> | undefined,
  isOwnSpec: (spec: S) => boolean,
): boolean {
  return Object.values(hooksMap ?? {}).some(
    entries => (entries ?? []).some(e => (e?.hooks ?? []).some(isOwnSpec)),
  )
}

/**
 * Remove PLUR's own hook specs from a nested `{ matcher?, hooks: [] }` map,
 * hook by hook. Never deletes a user's hook that shares an entry with one;
 * only an entry left with no hooks is dropped, and empty events are omitted.
 */
export function stripPlurNestedHooks<S, E extends NestedHookEntry<S>>(
  hooksMap: Record<string, E[]> | undefined,
  isOwnSpec: (spec: S) => boolean,
): Record<string, E[]> {
  const out: Record<string, E[]> = {}
  for (const [event, entries] of Object.entries(hooksMap ?? {})) {
    const kept: E[] = []
    for (const entry of entries ?? []) {
      const raw = entry?.hooks
      if (!Array.isArray(raw) || !raw.some(isOwnSpec)) {
        kept.push(entry)
        continue
      }
      const specs = raw.filter(s => !isOwnSpec(s))
      if (specs.length > 0) kept.push({ ...entry, hooks: specs })
    }
    if (kept.length > 0) out[event] = kept
  }
  return out
}

/** Idempotent nested hook merge: strip existing PLUR specs, then append `additions`. */
export function mergeNestedHooks<S, E extends NestedHookEntry<S>>(
  hooksMap: Record<string, E[]> | undefined,
  additions: Record<string, E[]>,
  isOwnSpec: (spec: S) => boolean,
): Record<string, E[]> {
  const hooks = stripPlurNestedHooks(hooksMap, isOwnSpec)
  for (const [event, entries] of Object.entries(additions)) {
    hooks[event] = [...(hooks[event] ?? []), ...entries]
  }
  return hooks
}
