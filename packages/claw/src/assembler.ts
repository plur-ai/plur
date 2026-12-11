import type { AgentMessage, AssembleResult } from './types.js'
import type { InjectionResult } from '@plur-ai/core'
import { semanticSearchNotice, getCachedUpdateCheck, renderMemoryBlock } from '@plur-ai/core'

/**
 * Extract plain text from a message — handles string and array-of-blocks formats.
 */
export function extractMessageText(message: Pick<AgentMessage, 'content'> | undefined | null): string {
  const content = message?.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .filter((block): block is { type: string; text: string } =>
        typeof block === 'object' && block !== null && block.type === 'text' && typeof block.text === 'string',
      )
      .map(block => block.text)
      .join('\n')
  }
  return ''
}

/**
 * Assemble context with injected engrams.
 * Returns messages + systemPromptAddition containing relevant engrams.
 */
export function assembleContext(params: {
  messages: AgentMessage[]
  injection: InjectionResult | null
  tokenBudget?: number
  /** The conversation, for a notice that goes to one conversation per machine. */
  session?: string
}): AssembleResult {
  const { messages, injection } = params

  const messageTokens = messages.reduce(
    (sum, m) => sum + estimateTokens(extractMessageText(m)),
    0,
  )

  // Build system prompt addition: PLUR instructions + injected engrams
  const sections: string[] = [
    renderMemoryBlock({ injection, tokenBudget: params.tokenBudget, usedTokens: messageTokens }),
  ]

  // Append update notice if a newer version is cached (zero-cost read; it
  // starts no refresh once the process is offline)
  const updateCheck = getCachedUpdateCheck('@plur-ai/claw')
  if (updateCheck?.updateAvailable) {
    sections.push(`\n[PLUR update available: ${updateCheck.current} → ${updateCheck.latest}. Ask your user to run: npm update @plur-ai/claw]`)
  }

  const semantic = semanticSearchNotice(params.session ?? '')
  if (semantic) sections.push(`\n${semantic}`)

  const systemPromptAddition = sections.join('\n')

  const additionTokens = estimateTokens(systemPromptAddition)

  return {
    messages,
    estimatedTokens: messageTokens + additionTokens,
    systemPromptAddition: systemPromptAddition || undefined,
    injected_ids: injection?.injected_ids,
  }
}

/**
 * Estimate token count for a string (rough approximation).
 */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4)
}
