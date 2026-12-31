/**
 * PLUR memory for Cline: `cline plugin install npm:@plur-ai/cline`.
 *
 * Adds the memories that fit the user's message to each model request,
 * registers `plur_recall`, `plur_learn` and `plur_feedback`, and saves the
 * user's corrections and what the agent reports as learned. The session's
 * folder decides whether memory is on, and in which scope.
 * @module
 */
import { randomUUID } from 'node:crypto'
import type { AgentPlugin } from '@cline/sdk'
import { DEADLINE_MISSED, withDeadline } from '@plur-ai/core'
import { toolSpecs } from '../../ai-sdk/src/shared/tools.js'
import { SessionMemory } from '../../pi/src/session.js'

type Hooks = NonNullable<AgentPlugin['hooks']>
type Messages = Parameters<NonNullable<Hooks['beforeModel']>>[0]['request']['messages']

/**
 * Cline gives a hook 3 seconds and turns a plugin off after five misses in a
 * row. `beforeRun` and `beforeModel` each wait this long for the same load, and
 * memories that come later still reach the next request of the run.
 */
const HOOK_WAIT_MS = 2_500
const DEADLINE_MS = 10_000

// Cline runs a plugin in a worker of its own for every session, so one session is all this holds.
let memory: SessionMemory | undefined
let turn: { id: string; block: Promise<string> } | undefined

/** The memories for the last user message, loaded once per message. */
function load(messages: Messages, onNew?: (memory: SessionMemory, text: string) => void): Promise<string | typeof DEADLINE_MISSED> | undefined {
  const user = messages.findLast(m => m.role === 'user')
  if (!memory || !user) return undefined
  if (turn?.id !== user.id) {
    const text = user.content.map(part => part.type === 'text' ? part.text : '').join('\n').replace(/<\/?user_input\b[^>]*>/g, '').trim()
    if (!text) return undefined
    turn = { id: user.id, block: memory.promptFor(text) }
    onNew?.(memory, text)
  }
  return withDeadline(turn.block, HOOK_WAIT_MS)
}

const plugin: AgentPlugin = {
  name: 'plur',
  manifest: { capabilities: ['tools', 'hooks'] },
  setup(api, ctx) {
    // Cline also calls setup outside a session, to look at the plugin: nothing is read or written here.
    const session = memory = new SessionMemory({
      host: 'cline', folder: ctx.cwd ?? process.cwd(), sessionId: ctx.session?.sessionId ?? randomUUID(), deadline: DEADLINE_MS,
      warn: message => ctx.logger?.log(`[plur] ${message}`, { severity: 'warn' }),
    })
    ctx.onDispose?.(() => session.close())
    for (const { name, description, parameters, run } of toolSpecs({ host: 'cline', open: session.open })) {
      api.registerTool({ name, description, inputSchema: parameters, execute: run })
    }
  },
  hooks: {
    async beforeRun({ snapshot }) {
      await load(snapshot.messages, (session, text) => {
        // The prompt of a subagent is written by a model, not by the user.
        if (!snapshot.parentAgentId) session.learnFromUser(text)
      })
      return undefined
    },
    async beforeModel({ request }) {
      const block = await load(request.messages)
      if (!block || block === DEADLINE_MISSED) return undefined
      // Only this request: Cline keeps the messages it had.
      const at = request.messages.findLastIndex(m => m.role === 'user')
      const user = request.messages[at]
      return { messages: request.messages.with(at, { ...user, content: [...user.content, { type: 'text', text: block }] }) }
    },
    afterRun({ result }) {
      if (result.status === 'completed') memory?.learnFromReply(result.outputText)
    },
  },
}

export default plugin
