/**
 * PLUR memory for Mastra.
 *
 * - `plurProcessor`: adds memories to the system prompt of an agent, and with `capture` saves what it learned.
 * - `plurTools`: recall, learn and feedback as Mastra tools.
 * @module
 */
import type { ProcessInputArgs, ProcessInputResultWithSystemMessages, Processor, ProcessOutputResultArgs } from '@mastra/core/processors'
import { createTool, type Tool } from '@mastra/core/tools'
import { AppMemory, type LoadOptions, type MemoryOptions } from './shared/app.js'
import { toolSpecs } from './shared/tools.js'

export type PlurProcessorOptions = LoadOptions

export interface PlurToolsOptions extends MemoryOptions {
  /** How many memories a recall returns at most. Default 5. */
  limit?: number
}

/**
 * Give it to an agent in `inputProcessors`; with `capture`, in `outputProcessors`
 * too. The memories go into the system prompt of the run, not into the thread.
 */
export function plurProcessor(options: PlurProcessorOptions = {}) {
  const memory = new AppMemory('mastra', options)
  return {
    id: 'plur-memory' as const,
    async processInput({ messages, systemMessages }: ProcessInputArgs): Promise<ProcessInputResultWithSystemMessages> {
      const text = messages.findLast(m => m.role === 'user')?.content.parts
        .map(part => part.type === 'text' ? part.text : '').join('\n').trim()
      const block = text ? await memory.promptFor(text) : ''
      return { messages, systemMessages: block ? [...systemMessages, { role: 'system', content: block }] : systemMessages }
    },
    async processOutputResult({ messages, result }: ProcessOutputResultArgs) {
      await memory.capture(result.text)
      return messages
    },
  } satisfies Processor
}

/** The tools `plur_recall`, `plur_learn` and `plur_feedback`. The model cannot choose a scope: no tool has that argument. */
export function plurTools({ limit, ...options }: PlurToolsOptions = {}): Record<'plur_recall' | 'plur_learn' | 'plur_feedback', Tool<any, any>> {
  const { open } = new AppMemory('mastra', options)
  return Object.fromEntries(toolSpecs({ host: 'mastra', open, limit }).map(({ name, description, parameters, run }) =>
    [name, createTool({ id: name, description, inputSchema: parameters, execute: run })])) as ReturnType<typeof plurTools>
}
