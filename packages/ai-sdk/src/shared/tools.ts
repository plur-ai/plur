import { serveMarkText, type Engram } from '@plur-ai/core'
import { learn, memoryBlock, messageOf, recall, type Open, type Opened } from './memory.js'

const SIGNALS = ['positive', 'negative', 'neutral'] as const

const object = <P extends Record<string, object>>(properties: P, required: Array<keyof P & string>) =>
  ({ type: 'object' as const, properties, required, additionalProperties: false as const })

/** A tool as every host needs it: a JSON Schema, and a run that answers with text, errors too. */
export interface ToolSpec {
  name: string
  label: string
  description: string
  parameters: ReturnType<typeof object>
  run(input: unknown): Promise<string>
}

/**
 * `plur_recall`, `plur_learn` and `plur_feedback`. None has a scope argument:
 * the scope comes from the developer or the folder, never from the model.
 * An error is an answer to the model, and the agent goes on.
 */
export function toolSpecs({ host, open, limit = 5 }: { host: string; open: Open; limit?: number }): ToolSpec[] {
  const run = answering(open)
  return [
    {
      name: 'plur_recall',
      label: 'Recall memories',
      description: 'Search saved memories: corrections, preferences and facts from earlier sessions.',
      parameters: object({ query: { type: 'string', description: 'What to look for' } }, ['query']),
      run: run(async (opened, input) => {
        const { rows, injectionId } = await recall(opened, text(input, 'query'), limit)
        return rows.length ? memoryBlock(rows.map(line).join('\n'), injectionId) : 'No matching memories.'
      }),
    },
    {
      name: 'plur_learn',
      label: 'Save a memory',
      description: 'Save one lasting correction, preference or fact, as a full sentence.',
      parameters: object({ statement: { type: 'string', description: 'The memory, understandable on its own' } }, ['statement']),
      run: run(async (opened, input) => {
        const saved = await learn(opened, text(input, 'statement'), { source: `${host}:plur_learn` })
        return `Saved as ${saved.id} (scope: ${saved.scope}).`
      }),
    },
    {
      name: 'plur_feedback',
      label: 'Rate a memory',
      description: 'Rate a memory that helped (positive) or was wrong (negative).',
      parameters: object({
        engram_id: { type: 'string', description: 'The id in brackets, such as ENG-2026-01-31-001' },
        signal: { type: 'string', enum: [...SIGNALS] },
        injection_id: { type: 'string', description: 'The injection id the memories came with, if any' },
      }, ['engram_id', 'signal']),
      run: run(async ({ plur }, input) => {
        const id = text(input, 'engram_id')
        const signal = SIGNALS.find(s => s === input.signal)
        if (!signal) throw new Error(`"signal" must be one of ${SIGNALS.join(', ')}.`)
        // A core without injection ids ignores the option.
        const about: object | undefined = input.injection_id ? { injectionId: text(input, 'injection_id') } : undefined
        await plur.feedback(id, signal, undefined, about)
        return `Recorded: ${signal} for ${id}.`
      }),
    },
  ]
}

/** What a tool does, as an answer the model can read: also when memory is off, and when it fails. */
const answering = (open: Open) => (work: (opened: Opened, input: Record<string, unknown>) => Promise<string>) => async (input: unknown) => {
  try {
    const opened = open()
    if (!opened) return 'PLUR memory is off here: nothing was read or saved. Carry on without it.'
    return await work(opened, (input ?? {}) as Record<string, unknown>)
  } catch (err) {
    return `PLUR error: ${messageOf(err)}`
  }
}

/** Not every host checks the arguments against the schema. */
function text(input: Record<string, unknown>, key: string): string {
  const value = input[key]
  if (typeof value !== 'string' || !value.trim()) throw new Error(`"${key}" must be a text that is not empty.`)
  return value.trim()
}

const line = (row: Engram): string =>
  `[${row.id}] ${row.statement.split(/\s+/).join(' ').trim()}${serveMarkText(row)}\n  Scope: ${row.scope}`
