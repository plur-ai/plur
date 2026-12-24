import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type ExtensionOperationDefinition,
  type JobContext,
  type PlurExtension,
} from '@plur-ai/core'
import { buildGraph, renderGraph, type GraphEngram } from './graph.js'
import { VERSION } from './version.js'

const SAFE_HTML_FILENAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,100}\.html$/

function optString(args: Record<string, unknown>, key: string): string | undefined {
  const v = args[key]
  return typeof v === 'string' && v.trim() ? v.trim() : undefined
}

async function buildFromContext(args: Record<string, unknown>, ctx: JobContext) {
  const scope = optString(args, 'scope')
  const domain = optString(args, 'domain')
  const where = optString(args, 'where') ?? ''
  const anonymise = args.anonymise === true || args.anonymize === true
  const engrams = await ctx.memory.list({ scope, domain, limit: 2000 })
  return buildGraph({
    engrams: engrams as unknown as GraphEngram[],
    now: ctx.memory.now(),
    where,
    anonymise,
  })
}

const statsOp: ExtensionOperationDefinition = {
  description: 'Return graph metrics (nodes, associations, date span) for the store',
  async run(args, ctx) {
    const data = await buildFromContext(args, ctx)
    return {
      engrams: data.nodes.length,
      associations: data.links.length,
      outside: data.outside,
      first: data.first,
      today: data.today,
      anonymised: data.anonymised,
    }
  },
}

const renderOp: ExtensionOperationDefinition = {
  description: 'Render the store as a standalone offline HTML graph file in an isolated temp directory',
  async run(args, ctx) {
    if (ctx.remoteOnly) {
      throw new Error('plur-graph: rendering to local disk is disabled in remote-only folders')
    }
    if (args.out !== undefined) {
      throw new Error('plur-graph: arbitrary "out" paths are not allowed via extension operations; use "plur graph --out <path>" from the CLI, or omit "out" to write into an isolated temp directory')
    }
    const requestedName = optString(args, 'filename') ?? 'plur-graph.html'
    if (!SAFE_HTML_FILENAME.test(requestedName) || requestedName.includes('..')) {
      throw new Error(`plur-graph: invalid filename "${requestedName}" (expected a plain *.html basename)`)
    }
    const data = await buildFromContext(args, ctx)
    const html = renderGraph(data)
    const dir = mkdtempSync(join(tmpdir(), 'plur-graph-'))
    const file = join(dir, requestedName)
    writeFileSync(file, html, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    return {
      file,
      bytes: Buffer.byteLength(html, 'utf8'),
      engrams: data.nodes.length,
      associations: data.links.length,
      outside: data.outside,
      anonymised: data.anonymised,
    }
  },
}

/** First-party PLUR extension for animated offline knowledge-graph export. */
export const plurGraphExtension: PlurExtension = {
  apiVersion: 1,
  name: 'plur-graph',
  version: VERSION,
  operations: {
    stats: statsOp,
    render: renderOp,
  },
  checks: [
    {
      name: 'graph-readiness',
      async run(ctx) {
        const engrams = await ctx.memory.list({ limit: 5 })
        return {
          status: 'ok',
          detail: engrams.length > 0 ? 'graph export ready' : 'store has no active memories yet',
        }
      },
    },
  ],
}

export default plurGraphExtension
