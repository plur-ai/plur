import { ProtocolError, ProtocolErrorCode, type Server } from '@modelcontextprotocol/server'
import type { Plur } from '@plur-ai/core'
import { CURSOR_CORE_TOOL_NAMES, getToolDefinitions, type ToolProfile } from './tools.js'
import { GUIDE_RESOURCE } from './instructions.js'
import { VERSION } from './version.js'

/** Register MCP `resources/list` and `resources/read` handlers on a server instance. */
export function registerResourceHandlers(
  server: Server,
  instance: Plur,
  profile: ToolProfile | undefined,
): void {
  server.setRequestHandler('resources/list', async () => ({
    resources: [
      {
        uri: 'plur://guide',
        name: 'PLUR Agent Guide',
        description: 'Complete reference for all PLUR tools, when to use them, scoping, and storage',
        mimeType: 'text/markdown',
      },
      {
        uri: 'plur://status',
        name: 'PLUR Status',
        description: 'Live system health — engram count, episode count, pack count, storage path',
        mimeType: 'application/json',
      },
    ],
  }))

  server.setRequestHandler('resources/read', async (request) => {
    const uri = request.params.uri

    if (uri === 'plur://guide') {
      const cursorNote = (profile === 'cursor' || profile === 'lean' || profile == null)
        ? '\n\n## Lean tool profile (default)\n\nMost tools above are NOT directly callable in this session — only ' +
          `${[...CURSOR_CORE_TOOL_NAMES].join(', ')} are top-level tools here. ` +
          'Everything else in this guide is reachable through **plur_admin**: call it with ' +
          '`{ action: "<tool name above>", args: {...} }`. ' +
          `Set \`PLUR_TOOL_PROFILE=full\` to expose all ${getToolDefinitions('full').length} tools directly.`
        : ''
      return {
        contents: [{
          uri: 'plur://guide',
          mimeType: 'text/markdown',
          text: GUIDE_RESOURCE + cursorNote,
        }],
      }
    }

    if (uri === 'plur://status') {
      const status = await instance.status()
      return {
        contents: [{
          uri: 'plur://status',
          mimeType: 'application/json',
          text: JSON.stringify({
            engram_count: status.engram_count,
            episode_count: status.episode_count,
            pack_count: status.pack_count,
            storage_root: status.storage_root,
            version: VERSION,
          }, null, 2),
        }],
      }
    }

    throw new ProtocolError(ProtocolErrorCode.InvalidRequest, `Unknown resource: ${uri}`)
  })
}
