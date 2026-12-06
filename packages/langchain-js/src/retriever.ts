import { Document } from '@langchain/core/documents'
import { BaseRetriever, type BaseRetrieverInput } from '@langchain/core/retrievers'
import { serveMarkFields } from '@plur-ai/core'
import { Memory, recall } from './memory.js'

export interface PlurRetrieverOptions extends BaseRetrieverInput {
  scope?: string
  domain?: string
  /** How many memories at most. Default 5. */
  k?: number
  /** PLUR storage directory. Default: `PLUR_PATH`, then `~/.plur`. */
  plurPath?: string
}

/**
 * Returns memories as documents, best match first. `scope` works as in
 * `plur recall --scope`: that scope and the scopes under it, your personal
 * memories, and the stores you have configured.
 */
export class PlurRetriever extends BaseRetriever {
  lc_namespace = ['plur', 'retrievers']
  private memory: Memory

  static lc_name() {
    return 'PlurRetriever'
  }

  constructor(private options: PlurRetrieverOptions = {}) {
    super(options)
    this.memory = new Memory(options.plurPath)
  }

  override async _getRelevantDocuments(query: string): Promise<Document[]> {
    if (!query.trim()) return []
    const { scope, domain, k = 5 } = this.options
    return this.memory.use<Document[]>('recall', [], async plur => {
      const { rows, injectionId } = await recall(plur, query, { scope, domain, limit: k })
      return rows.map(row => new Document({
        id: row.id,
        pageContent: row.statement,
        metadata: {
          id: row.id, scope: row.scope, type: row.type, domain: row.domain ?? null, strength: row.activation.retrieval_strength,
          ...serveMarkFields(row),
          ...(injectionId ? { injection_id: injectionId } : {}),
        },
      }))
    })
  }
}
