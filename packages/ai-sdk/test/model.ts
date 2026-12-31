import { convertArrayToReadableStream, MockLanguageModelV4 } from 'ai/test'

type Reply = string | { tool: string; input: object }

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
}

/** A model that gives these replies in order, streaming or not. */
export function scripted(...replies: Reply[]) {
  const left = [...replies]
  const next = () => {
    const reply = left.shift()!
    return typeof reply === 'string'
      ? { content: { type: 'text' as const, text: reply }, finishReason: { unified: 'stop' as const, raw: undefined } }
      : {
          content: { type: 'tool-call' as const, toolCallId: `call-${left.length}`, toolName: reply.tool, input: JSON.stringify(reply.input) },
          finishReason: { unified: 'tool-calls' as const, raw: undefined },
        }
  }
  return new MockLanguageModelV4({
    doGenerate: async () => {
      const { content, finishReason } = next()
      return { content: [content], finishReason, usage, warnings: [] }
    },
    doStream: async () => {
      const { content, finishReason } = next()
      return { stream: convertArrayToReadableStream([
        ...(content.type === 'text' ? [
          { type: 'text-start' as const, id: 't' },
          ...content.text.match(/[\s\S]{1,7}/g)!.map(delta => ({ type: 'text-delta' as const, id: 't', delta })),
          { type: 'text-end' as const, id: 't' },
        ] : [content]),
        { type: 'finish' as const, finishReason, usage },
      ]) }
    },
  })
}

/** Every request the model got. A test uses one of the two ways to call it. */
export const calls = (model: MockLanguageModelV4) => [...model.doGenerateCalls, ...model.doStreamCalls]

/** The system text of each request. */
export const systems = (model: MockLanguageModelV4) =>
  calls(model).map(c => c.prompt.flatMap(m => m.role === 'system' ? [m.content] : []).join('|'))
