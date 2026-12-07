/**
 * The plan and proposal files PLUR wrote (`plur rescope --plan`, `enrich`,
 * `consolidate`, `pin audit`). They quote memories and lie where the user
 * asked for them, so their paths are kept, on this machine, for one purpose:
 * when a memory is forgotten, the entries about it are taken out of them. A
 * plan printed to the terminal, or moved or copied afterwards, is not known here.
 */
import { makeStoreDir } from './store-access.js'
import { lstatSync, mkdirSync, readFileSync } from 'fs'
import { dirname, join, resolve } from 'path'
import { atomicWrite } from './atomic-write.js'
import { withLock } from './file-lock.js'
import { logger } from './logger.js'

const MAX_FILES = 500
const listPath = (root: string) => join(root, 'cache', 'plan-files.json')

function readList(root: string): string[] {
  try {
    const list = JSON.parse(readFileSync(listPath(root), 'utf8')) as unknown
    return Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string') : []
  } catch { return [] }
}

/** Remember that PLUR wrote a plan to `path`. */
export function notePlanFile(root: string, path: string): void {
  const file = resolve(path)
  if (readList(root).includes(file)) return
  makeStoreDir(dirname(listPath(root)))
  withLock(listPath(root), () => {
    atomicWrite(listPath(root), JSON.stringify([...readList(root).filter(f => f !== file), file].slice(-MAX_FILES)), { mode: 0o600 })
  })
}

/** A plan PLUR wrote, still a plain file, or null. */
function readPlanFile(file: string): Record<string, unknown> | null {
  try {
    if (!lstatSync(file).isFile()) return null
    const plan = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown> | null
    return plan && typeof plan.kind === 'string' && plan.kind.startsWith('plur.') ? plan : null
  } catch { return null }
}

/**
 * Take every entry that names one of `ids`, or quotes one of `texts`, out of
 * the known plan files. Returns the files that still hold such an entry
 * because they could not be written.
 */
export function redactPlanFiles(root: string, ids: readonly string[], texts: readonly string[]): string[] {
  const files = readList(root)
  if (files.length === 0 || ids.length === 0) return []
  // As they stand inside JSON text.
  const marks = [...ids.map(id => JSON.stringify(id)), ...texts.filter(t => t.trim() !== '').map(t => JSON.stringify(t).slice(1, -1))]
  const names = (v: unknown) => { const s = JSON.stringify(v) ?? ''; return marks.some(m => s.includes(m)) }
  const failed: string[] = []
  for (const file of files) {
    const plan = readPlanFile(file)
    if (!plan || !names(plan)) continue
    const clean = (v: unknown, depth: number): unknown => {
      if (!names(v)) return v
      if (Array.isArray(v)) return v.filter(x => !names(x))
      if (v && typeof v === 'object' && depth < 4) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clean(x, depth + 1)]))
      return '(forgotten)'
    }
    try { atomicWrite(file, JSON.stringify(clean(plan, 0), null, 2) + '\n', { mode: 0o600 }) } catch (err) {
      logger.warning(`[plur] the plan file ${file} still quotes a forgotten memory: ${(err as Error).message}`)
      failed.push(file)
    }
  }
  return failed
}
