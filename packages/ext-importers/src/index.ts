/**
 * Migration importers: `plur import --from <source> --file <file>` and the
 * `plur-importers` first-party PLUR extension.
 */
import { basename } from 'node:path'
import type { FieldMapping, MigrationReport } from './types.js'
import { runImport, type ImportTarget } from './engine.js'
import { getImportSource } from './registry.js'

export type {
  ImportEngramType, ImportRecord, ImportInput, ImportSource,
  FieldMapping, MappableField, ImportRecordResult, MigrationReport,
} from './types.js'
export type { ImportTarget, RunImportOptions } from './engine.js'
export { runImport } from './engine.js'
export { parseGenericContent, parseCsv } from './generic.js'
export { parseMem0Content } from './mem0.js'
export { parseGpEngramDb } from './gp-engram.js'
export { normalizeImportType, normalizeTimestamp, normalizeConfidence, normalizeTags } from './normalize.js'
export { IMPORT_SOURCES, listImportSources, getImportSource } from './registry.js'
export { plurImportersExtension, default } from './extension.js'

export interface ImportFromOptions {
  from: string
  path: string
  mapping?: FieldMapping
  dryRun?: boolean
  scope?: string
  /** Who is importing: pinned records follow `pinning.agents` unless `owner`. */
  actor?: 'owner' | 'agent'
}

/** File -> parse -> dedup-gated learn, in one call. Used by the CLI command. */
export async function importFrom(plur: ImportTarget, opts: ImportFromOptions): Promise<MigrationReport> {
  const source = getImportSource(opts.from)
  const records = source.parse({ path: opts.path, mapping: opts.mapping })
  return await runImport(plur, records, {
    from: opts.from,
    path: opts.path,
    dryRun: opts.dryRun,
    scope: opts.scope,
    defaultSource: `import:${opts.from}:${basename(opts.path)}`,
    ...(opts.actor ? { actor: opts.actor } : {}),
  })
}
