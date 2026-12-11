import { pathToFileURL } from 'url'
import { resolveMcpEntrypoint } from '../lib/entrypoints.js'
import { parseFlags, type FlagSpec } from '../lib/parse-flags.js'

export const FLAG_SPEC = {} as const satisfies FlagSpec

/**
 * plur mcp — start the MCP server, the same as `plur-mcp`. One argument form
 * for launchers that run a package's main command: `npx @plur-ai/plur mcp`.
 */
export async function run(args: string[]): Promise<void> {
  const parsed = parseFlags(args, FLAG_SPEC)
  const entry = resolveMcpEntrypoint()
  if (!entry) throw new Error('the MCP server is not part of this install; reinstall with: npm install -g @plur-ai/plur')
  // The server reads its own arguments (none: serve over stdio).
  process.argv = [process.argv[0], entry, ...parsed.positionals]
  await import(pathToFileURL(entry).href)
}
