import { basename } from 'node:path'
import type { ExtensionLearnContext, JobContext, PlurExtension } from '@plur-ai/core'
import type { FieldMapping, ImportRecord } from './types.js'
import { getImportSource, listImportSources } from './registry.js'
import { VERSION } from './version.js'

const MAX_EXTENSION_RECORDS = 500
const MAX_EXTENSION_CONTENT_BYTES = 2 * 1024 * 1024

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')

function validateInlineContent(from: string, raw: unknown): string {
  if (from === 'gp-engram') {
    throw new Error('importers: "gp-engram" reads a local SQLite database and is only available via the CLI ("plur import --from gp-engram --file <path>")')
  }
  if (typeof raw !== 'string') {
    throw new Error('importers: extension operations require inline "content" (arbitrary local "file" paths are refused; use "plur import --from <source> --file <path>" from the CLI)')
  }
  const bytes = Buffer.byteLength(raw, 'utf8')
  if (bytes > MAX_EXTENSION_CONTENT_BYTES) {
    throw new Error(`importers: inline "content" is ${bytes} bytes; limit is ${MAX_EXTENSION_CONTENT_BYTES} bytes`)
  }
  return raw
}

function parseImportArgs(args: Record<string, unknown>): {
  from: string
  file: string
  content: string
  scope?: string
  mapping?: FieldMapping
} {
  const from = str(args.from)
  if (!from) throw new Error('importers: "from" is required (generic | mem0 | gp-engram)')
  const content = validateInlineContent(from, args.content)
  const file = str(args.file)
  const scope = str(args.scope) || undefined
  const mapping = args.mapping && typeof args.mapping === 'object' ? args.mapping as FieldMapping : undefined
  const defaultFile = from === 'mem0' ? 'inline.json' : 'inline.jsonl'
  return { from, file: file ? basename(file) : defaultFile, content, scope, mapping }
}

function toExtensionLearnContext(
  record: ImportRecord,
  scope: string | undefined,
  defaultSource: string,
): ExtensionLearnContext {
  const ctx: ExtensionLearnContext = { source: record.source ?? defaultSource }
  const resolvedScope = scope ?? record.scope
  const pairs: Array<[keyof ExtensionLearnContext, unknown]> = [
    ['type', record.type],
    ['scope', resolvedScope],
    ['domain', record.domain],
    ['tags', record.tags?.length ? record.tags : undefined],
    ['valid_from', record.valid_from?.slice(0, 10)],
    ['valid_until', record.valid_until?.slice(0, 10)],
    ['visibility', record.visibility === 'private' ? 'private' : undefined],
  ]
  for (const [k, v] of pairs) {
    if (v !== undefined) (ctx as Record<string, unknown>)[k] = v
  }
  return ctx
}

async function importViaExtension(args: Record<string, unknown>, ctx: JobContext): Promise<unknown> {
  const parsed = parseImportArgs(args)
  const records = getImportSource(parsed.from).parse({
    path: parsed.file,
    content: parsed.content,
    mapping: parsed.mapping,
  })
  const capped = records.slice(0, MAX_EXTENSION_RECORDS)
  const defaultSource = `import:${parsed.from}:${basename(parsed.file)}`
  let saved = 0
  let errors = 0
  const ids: string[] = []
  for (const record of capped) {
    if (!record.statement?.trim()) { errors++; continue }
    try {
      const mem = await ctx.memory.learn(
        record.statement,
        toExtensionLearnContext(record, parsed.scope, defaultSource),
      )
      saved++
      ids.push(mem.id)
    } catch {
      errors++
    }
  }
  return { from: parsed.from, total: records.length, processed: capped.length, saved, errors, ids }
}

export const plurImportersExtension: PlurExtension = {
  apiVersion: 1,
  name: 'plur-importers',
  version: VERSION,
  operations: {
    sources: {
      description: 'List supported import formats (generic, mem0, gp-engram)',
      run: () => ({
        sources: listImportSources().map(s => ({
          name: s.name,
          description: s.description,
          implemented: s.implemented,
        })),
      }),
    },
    preview: {
      description: 'Parse an external export file and summarize records without writing',
      run: (args) => {
        const parsed = parseImportArgs(args)
        const records = getImportSource(parsed.from).parse({
          path: parsed.file,
          content: parsed.content,
          mapping: parsed.mapping,
        })
        return {
          from: parsed.from,
          total: records.length,
          sample: records.slice(0, 5).map(r => ({ statement: r.statement, domain: r.domain, scope: parsed.scope ?? r.scope })),
        }
      },
    },
    import: {
      description: 'Import memories from generic JSON/JSONL/CSV, Mem0, or gp-engram as reviewable drafts',
      timeout_ms: 60_000,
      run: importViaExtension,
    },
  },
}

export default plurImportersExtension
