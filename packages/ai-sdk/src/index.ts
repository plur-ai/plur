/**
 * PLUR memory for the Vercel AI SDK. For Mastra, see `@plur-ai/ai-sdk/mastra`.
 *
 * - `plurMiddleware`: adds memories to the system prompt of each model call.
 * - `plurTools`: recall, learn and feedback as tools.
 * @module
 */
import { jsonSchema, tool, type LanguageModelMiddleware, type Tool } from 'ai'
import { AppMemory, type LoadOptions, type MemoryOptions } from './shared/app.js'
import { toolSpecs } from './shared/tools.js'

export type PlurMiddlewareOptions = LoadOptions

export interface PlurToolsOptions extends MemoryOptions {
  /** How many memories a recall returns at most. Default 5. */
  limit?: number
}

type Prompt = Parameters<NonNullable<LanguageModelMiddleware['transformParams']>>[0]['params']['prompt']

/** Turns that may be open at once before the oldest is loaded again. */
const OPEN_TURNS = 100

/**
 * Loads the memories that fit the last user message and adds them to the
 * system prompt of the request, not to your messages. Where memory is off, or
 * when PLUR fails, the call goes on without memories.
 */
export function plurMiddleware(options: PlurMiddlewareOptions = {}): LanguageModelMiddleware {
  const memory = new AppMemory('ai-sdk', options)
  // One load per user message: the model is called again after each tool result.
  const turns = new Map<string, Promise<string>>()

  function blockFor(prompt: Prompt): Promise<string> | undefined {
    const text = userText(prompt)
    if (!text) return undefined
    // A request that ends with the user's message starts a turn, so the same
    // message asked again gets fresh memories.
    let block = prompt.at(-1)?.role === 'user' ? undefined : turns.get(text)
    if (!block) {
      turns.delete(text)
      turns.set(text, block = memory.promptFor(text))
      if (turns.size > OPEN_TURNS) turns.delete(turns.keys().next().value!)
    }
    return block
  }

  return {
    specificationVersion: 'v4',
    async transformParams({ params }) {
      const block = await blockFor(params.prompt)
      return block ? { ...params, prompt: append(params.prompt, block) } : params
    },
    ...(options.capture ? {
      async wrapGenerate({ doGenerate }) {
        const result = await doGenerate()
        await memory.capture(result.content.map(part => part.type === 'text' ? part.text : '').join(''))
        return result
      },
      async wrapStream({ doStream }) {
        const result = await doStream()
        let reply = ''
        return { ...result, stream: result.stream.pipeThrough(new TransformStream({
          transform(part, controller) {
            if (part.type === 'text-delta') reply += part.delta
            controller.enqueue(part)
          },
          flush: () => memory.capture(reply),
        })) }
      },
    } satisfies Partial<LanguageModelMiddleware> : {}),
  }
}

/** The tools `plur_recall`, `plur_learn` and `plur_feedback`. The model cannot choose a scope: no tool has that argument. */
export function plurTools({ limit, ...options }: PlurToolsOptions = {}): Record<'plur_recall' | 'plur_learn' | 'plur_feedback', Tool<unknown, string>> {
  const { open } = new AppMemory('ai-sdk', options)
  return Object.fromEntries(toolSpecs({ host: 'ai-sdk', open, limit }).map(({ name, description, parameters, run }) =>
    [name, tool({ description, inputSchema: jsonSchema<unknown>(parameters), execute: run })])) as ReturnType<typeof plurTools>
}

function userText(prompt: Prompt): string {
  const user = prompt.findLast(m => m.role === 'user')
  return user ? user.content.map(part => part.type === 'text' ? part.text : '').join('\n').trim() : ''
}

/**
 * The block goes last in the system prompt, so a cached prefix before it stays
 * valid. A message with provider options, such as a cache mark, is left alone.
 */
function append(prompt: Prompt, block: string): Prompt {
  const start = prompt.findIndex(m => m.role !== 'system')
  const last = prompt[start - 1]
  if (last?.role !== 'system' || last.providerOptions) return prompt.toSpliced(Math.max(start, 0), 0, { role: 'system', content: block })
  return prompt.with(start - 1, { ...last, content: `${last.content}\n\n${block}` })
}
