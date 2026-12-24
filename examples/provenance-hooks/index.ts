import { createHash } from 'node:crypto'
import type { AfterWriteEvent, ExtensionRecords, HookContext, PlurExtension } from '@plur-ai/core'

export interface ProvenanceChainEntry {
  seq: number
  operation: AfterWriteEvent['operation']
  engram_id?: string
  scope?: string
  actor?: string
  prev_hash: string
  hash: string
}

function digest(payload: Omit<ProvenanceChainEntry, 'hash'>): string {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex')
}

async function appendProvenance(event: AfterWriteEvent, ctx: HookContext): Promise<void> {
  await ctx.records.append('provenance-chain', last => {
    const prev = last?.data as ProvenanceChainEntry | undefined
    const body: Omit<ProvenanceChainEntry, 'hash'> = {
      seq: (prev?.seq ?? 0) + 1,
      operation: event.operation,
      engram_id: event.engram?.id,
      scope: event.engram?.scope,
      actor: ctx.actor,
      prev_hash: prev?.hash ?? 'GENESIS',
    }
    return { ...body, hash: digest(body) }
  })
}

async function verifyChain(ctx: { records: ExtensionRecords }): Promise<{ ok: boolean; entries: number; broken_at?: number }> {
  const rows = await ctx.records.list('provenance-chain')
  let expectedPrev = 'GENESIS'
  for (let i = 0; i < rows.length; i++) {
    const entry = rows[i].data as ProvenanceChainEntry
    const { hash, ...body } = entry
    if (entry.prev_hash !== expectedPrev || digest(body) !== hash) {
      return { ok: false, entries: rows.length, broken_at: i }
    }
    expectedPrev = hash
  }
  return { ok: true, entries: rows.length }
}

/** Reference PLUR extension (#1962): hash-chained afterWrite provenance audit trail. */
export const provenanceHooksExample: PlurExtension = {
  apiVersion: 1,
  name: 'example-provenance-hooks',
  // Equal to "version" in your package.json: PLUR refuses to load an extension whose code and package versions differ.
  version: '0.26.0',
  hooks: {
    afterWrite: appendProvenance,
  },
  operations: {
    verify: {
      description: 'Verify the hash chain of recorded afterWrite provenance entries',
      run: (_args, ctx) => verifyChain(ctx),
    },
  },
  checks: [
    {
      name: 'provenance-chain',
      async run(ctx) {
        const res = await verifyChain(ctx)
        return {
          status: res.ok ? 'ok' : 'fail',
          detail: res.ok ? `${res.entries} chained write receipt(s) intact` : `chain broken at entry ${res.broken_at}`,
        }
      },
    },
  ],
}

export default provenanceHooksExample
