/**
 * PLUR memory for the Pi coding agent: `pi install npm:@plur-ai/pi`.
 *
 * Adds the memories that fit each prompt to the system prompt of that run,
 * registers `plur_recall`, `plur_learn` and `plur_feedback`, and saves the
 * user's corrections and what the agent reports as learned. The folder Pi
 * works in decides whether memory is on, and in which scope.
 * @module
 */
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { toolSpecs } from '../../ai-sdk/src/shared/tools.js'
import { SessionMemory } from './session.js'

/** Room for the first load of the search model, as in the opencode plugin. */
const DEADLINE_MS = 10_000

export default function plur(pi: ExtensionAPI): void {
  // Pi loads the extension again for every session.
  let memory: SessionMemory | undefined
  const memoryOf = (ctx: ExtensionContext) => memory ??= new SessionMemory({
    host: 'pi', folder: ctx.cwd, sessionId: ctx.sessionManager.getSessionId(), deadline: DEADLINE_MS,
    // Pi draws its own screen, so nothing is written to the terminal.
    warn: message => { if (ctx.hasUI) ctx.ui.notify(`PLUR: ${message}`, 'warning') },
  })

  pi.on('before_agent_start', async (event, ctx) => {
    if (event.messageType !== 'user' || !event.prompt.trim()) return
    const block = await memoryOf(ctx).promptFor(event.prompt)
    memoryOf(ctx).learnFromUser(event.prompt)
    // The system prompt of this run only: a message would stay in the session.
    return block ? { systemPrompt: `${event.systemPrompt}\n\n${block}` } : undefined
  })

  pi.on('agent_end', ({ messages }, ctx) => {
    const replies = messages.filter(m => m.role === 'assistant')
    const last = replies.at(-1)
    if (!last || last.stopReason === 'error' || last.stopReason === 'aborted') return
    memoryOf(ctx).learnFromReply(replies.flatMap(m => m.content.map(part => part.type === 'text' ? part.text : '')).join('\n'))
  })

  pi.on('session_shutdown', async () => {
    const closing = memory
    memory = undefined
    await closing?.close()
  })

  let current: ExtensionContext
  const specs = toolSpecs({ host: 'pi', open: () => memoryOf(current).open() })
  for (const { name, label, description, parameters, run } of specs) {
    pi.registerTool({
      name, label, description, parameters, promptSnippet: description,
      async execute(_id, input, _signal, _update, ctx) {
        current = ctx
        return { content: [{ type: 'text', text: await run(input) }], details: undefined }
      },
    })
  }
}
