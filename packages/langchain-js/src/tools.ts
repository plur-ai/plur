import { tool } from '@langchain/core/tools'
import type { Plur } from '@plur-ai/core'
import { z } from 'zod'
import { learn, Memory, memoryBlock, memoryLine, messageOf, recall } from './memory.js'

export interface PlurToolsOptions {
  /** The scope for recall and learn. No tool has a scope argument, so the model cannot choose another one. */
  scope?: string
  /** How many memories a recall returns at most. Default 5. */
  limit?: number
  /** PLUR storage directory. Default: `PLUR_PATH`, then `~/.plur`. */
  plurPath?: string
}

/** The tools `plur_recall`, `plur_learn` and `plur_feedback`. */
export function createPlurTools({ scope, limit = 5, plurPath }: PlurToolsOptions = {}) {
  const memory = new Memory(plurPath)

  /** An error is an answer to the model, and the agent goes on. */
  const answer = async (work: (plur: Plur) => Promise<string>): Promise<string> => {
    try {
      const plur = memory.open()
      return plur ? await work(plur) : 'PLUR memory is off here: nothing was read or saved. Carry on without it.'
    } catch (err) {
      return `PLUR error: ${messageOf(err)}`
    }
  }

  return [
    tool(({ query }) => answer(async plur => {
      const { rows, injectionId } = await recall(plur, query, { scope, limit })
      return rows.length ? memoryBlock(rows.map(memoryLine).join('\n'), injectionId) : 'No matching memories.'
    }), {
      name: 'plur_recall',
      description: 'Search saved memories: corrections, preferences and facts from earlier sessions.',
      schema: z.object({ query: z.string().trim().min(1) }),
    }),
    tool(({ statement }) => answer(async plur => {
      const saved = await learn(plur, statement, { scope, source: 'langchain:plur_learn' })
      return `Saved as ${saved.id} (scope: ${saved.scope}).`
    }), {
      name: 'plur_learn',
      description: 'Save one lasting correction, preference or fact, as a full sentence.',
      schema: z.object({ statement: z.string().trim().min(1) }),
    }),
    tool(({ engram_id, signal, injection_id }) => answer(async plur => {
      // A core without injection ids ignores the option.
      const about: object | undefined = injection_id ? { injectionId: injection_id } : undefined
      await plur.feedback(engram_id, signal, undefined, about)
      return `Recorded: ${signal} for ${engram_id}.`
    }), {
      name: 'plur_feedback',
      description: 'Rate a memory that helped (positive) or was wrong (negative).',
      schema: z.object({
        engram_id: z.string().describe('The id in brackets, such as ENG-2026-01-31-001'),
        signal: z.enum(['positive', 'negative', 'neutral']),
        injection_id: z.string().optional().describe('The injection id the memories came with, if any'),
      }),
    }),
  ] satisfies [unknown, unknown, unknown]
}
