import { ProtocolError, ProtocolErrorCode, type Server } from '@modelcontextprotocol/server'
import type { Plur } from '@plur-ai/core'

/** Register MCP `prompts/list` and `prompts/get` handlers on a server instance. */
export function registerPromptHandlers(server: Server, instance: Plur): void {
  server.setRequestHandler('prompts/list', async () => ({
    prompts: [
      {
        name: 'plur-getting-started',
        description: 'Step-by-step guide to set up and start using PLUR memory',
      },
      {
        name: 'plur-session-start',
        description: 'Load relevant context for a task — call at the start of each session',
        arguments: [
          { name: 'task', description: 'Brief description of the task or goal', required: true },
          { name: 'scope', description: 'Project scope (e.g. project:my-app)', required: false },
        ],
      },
    ],
  }))

  server.setRequestHandler('prompts/get', async (request) => {
    const name = request.params.name

    if (name === 'plur-getting-started') {
      const status = await instance.status()
      return {
        description: 'Get started with PLUR memory',
        messages: [{
          role: 'user',
          content: {
            type: 'text',
            text: `I just set up PLUR. Here's my current status:

- Engrams stored: ${status.engram_count}
- Episodes recorded: ${status.episode_count}
- Packs installed: ${status.pack_count}
- Storage: ${status.storage_root}

${status.engram_count === 0
  ? `I have no memories yet. Help me get started by:
1. Teaching me a coding preference or convention (I'll use plur_learn)
2. Then recalling it to verify it works (I'll use plur_recall)
3. Rating the recall quality (I'll use plur_feedback)`
  : `I have ${status.engram_count} engrams stored. Try asking me something related to your project — I'll check my memory first.`}`,
          },
        }],
      }
    }

    if (name === 'plur-session-start') {
      const task = request.params.arguments?.task ?? 'general work'
      const scope = request.params.arguments?.scope
      return {
        description: 'Load relevant context for this session',
        messages: [{
          role: 'user',
          content: {
            type: 'text',
            text: `Starting a new session. Task: ${task}${scope ? ` (scope: ${scope})` : ''}

Please:
1. Call plur_recall with query "${task}"${scope ? ` and scope "${scope}"` : ''} to load relevant memories
2. Review the recalled engrams and apply any relevant conventions or preferences
3. If any recalled engrams are helpful, call plur_feedback with "positive"
4. If any are irrelevant, call plur_feedback with "negative"`,
          },
        }],
      }
    }

    throw new ProtocolError(ProtocolErrorCode.InvalidRequest, `Unknown prompt: ${name}`)
  })
}
