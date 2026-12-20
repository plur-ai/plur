import { existsSync, readFileSync } from 'node:fs'
import { basename } from 'node:path'
import type { ImportInput, ImportSource } from './types.js'
import { parseGenericContent } from './generic.js'
import { parseMem0Content } from './mem0.js'
import { parseGpEngramDb } from './gp-engram.js'
import { zepSource, lettaSource } from './stubs.js'

function readText(input: ImportInput): string {
  if (input.content !== undefined) return input.content
  if (!existsSync(input.path)) throw new Error(`Input file not found: ${input.path}`)
  return readFileSync(input.path, 'utf-8')
}

export const IMPORT_SOURCES: ImportSource[] = [
  {
    name: 'generic',
    description: 'Generic JSON / JSONL / CSV export with optional --mapping field-mapping config',
    implemented: true,
    parse: (input) => parseGenericContent(readText(input), { filename: basename(input.path), mapping: input.mapping }),
  },
  {
    name: 'gp-engram',
    description: 'Gentleman-Programming/engram SQLite database (~/.engram/engram.db)',
    implemented: true,
    parse: (input) => {
      if (!existsSync(input.path)) throw new Error(`Input file not found: ${input.path}`)
      return parseGpEngramDb(input.path)
    },
  },
  {
    name: 'mem0',
    description: 'mem0 JSON export (Memory.get_all() {"results": [...]} shape)',
    implemented: true,
    parse: (input) => parseMem0Content(readText(input), { filename: basename(input.path) }),
  },
  zepSource,
  lettaSource,
]

export function listImportSources(): ImportSource[] {
  return IMPORT_SOURCES
}

export function getImportSource(name: string): ImportSource {
  const source = IMPORT_SOURCES.find(s => s.name === name)
  if (!source) {
    const implemented = IMPORT_SOURCES.filter(s => s.implemented).map(s => s.name).join(', ')
    const stubbed = IMPORT_SOURCES.filter(s => !s.implemented).map(s => s.name).join(', ')
    throw new Error(`Unknown import source "${name}". Available: ${implemented} (stubbed: ${stubbed}).`)
  }
  return source
}
