import type { BaseChatModel } from '@langchain/core/language_models/chat_models'
import { AIMessage, HumanMessage, SystemMessage, type BaseMessage } from '@langchain/core/messages'
import { extractSelfReportedLearnings, PLUR_MEMORY_INSTRUCTIONS } from '@plur-ai/core'
import { createMiddleware } from 'langchain'
import { configOf, inject, injectionId, learn, Memory, memoryBlock, routerTier } from './memory.js'

export interface PlurMiddlewareOptions {
  /** Where memories are read from and captured to. Personal memories are read as well. */
  scope?: string
  /** Token budget for the memories. Default: `injection_budget` in config.yaml. */
  budget?: number
  /**
   * Your model for each tier the `plur-router` extension may name. A tier that
   * is not here, or no advice, leaves the agent's model in place.
   */
  models?: Record<string, BaseChatModel>
  /** Ask the model to report what it learned, and save it, marked as inferred. Off by default. */
  capture?: boolean
  /** PLUR storage directory. Default: `PLUR_PATH`, then `~/.plur`. */
  plurPath?: string
}

interface Turn { block?: string; tier?: string }

/**
 * Loads the memories that fit the user's message and adds them to the system
 * message of each model call, not to the conversation. Where memory is off, or
 * when PLUR fails, the agent goes on without memories.
 */
export function plurMiddleware({ scope, budget, models = {}, capture = false, plurPath }: PlurMiddlewareOptions = {}) {
  const memory = new Memory(plurPath)
  const tiers = new Map(Object.entries(models))
  // One load per user message: the model is called again after each tool
  // result. Held here and not in the graph's state, which is checkpointed.
  const turns = new WeakMap<BaseMessage, Promise<Turn>>()

  const load = (task: string) => memory.use<Turn>('loading memories', {}, async plur => {
    const result = await inject(plur, task, scope, budget)
    // Constraints first, as on PLUR's other surfaces.
    const text = [result.constraints, result.directives, result.consider].filter(s => s?.trim()).join('\n')
    const parts = [
      ...(capture && configOf(plur).auto_learn !== false ? [PLUR_MEMORY_INSTRUCTIONS] : []),
      ...(text ? [memoryBlock(text, injectionId(result))] : []),
    ]
    return { block: parts.join('\n\n'), tier: routerTier(result) }
  })

  const save = (reply: AIMessage) => memory.use('capture', undefined, async plur => {
    if (configOf(plur).auto_learn === false) return
    for (const statement of extractSelfReportedLearnings({ role: 'assistant', content: reply.text })) {
      await learn(plur, statement, {
        scope,
        source: 'langchain:plurMiddleware',
        rationale: "Reported by a LangChain agent's model as learned",
        claim_class: 'inferred',
      })
    }
  })

  return createMiddleware({
    name: 'PlurMiddleware',
    wrapModelCall: async (request, handler) => {
      const human = request.messages.findLast(m => HumanMessage.isInstance(m))
      if (!human?.text.trim()) return handler(request)
      let turn = turns.get(human)
      if (!turn) turns.set(human, turn = load(human.text))
      const { block, tier } = await turn
      const reply = await handler({
        ...request,
        ...(block ? { systemMessage: append(request.systemMessage, block) } : {}),
        model: tiers.get(tier ?? '') ?? request.model,
      })
      if (AIMessage.isInstance(reply)) {
        // The turn is over: the same message asked again gets fresh memories.
        if (!reply.tool_calls?.length) turns.delete(human)
        if (capture) await save(reply)
      }
      return reply
    },
  })
}

/** The block goes last, so a cached prompt prefix before it stays valid. */
function append(system: SystemMessage, block: string): SystemMessage {
  if (typeof system.content === 'string') return new SystemMessage(system.content ? `${system.content}\n\n${block}` : block)
  return system.concat(new SystemMessage({ content: [{ type: 'text', text: system.content.length ? `\n\n${block}` : block }] }))
}
