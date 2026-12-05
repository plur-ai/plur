import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * Mount the tool executor a real 0.2.x composition has.
 *
 * dsh 0.2.x split tool dispatch out of `dsh-tools`: assembling the prompt asks
 * the selected executor for the tool schemas, and with none loaded it throws
 * `ToolExecutorUnavailableError`. The base bundle mounts
 * `@deepseek-ai/dsh-tool-executor-native`; 0.1.x has no such package and needs
 * nothing. Loaded from DSH_HOST (see vitest.config.ts) so it shares that
 * installation's Cordis.
 *
 * @param ctx - the Cordis context the real `dsh-tools` service is mounted on.
 */
export async function withToolExecutor(ctx: { plugin: (plugin: never) => unknown }): Promise<void> {
  const host = process.env.DSH_HOST
  if (!host) return
  const entry = join(host, 'node_modules/@deepseek-ai/dsh-tool-executor-native/lib/index.js')
  if (!existsSync(entry)) return
  ctx.plugin(await import(pathToFileURL(entry).href) as never)
  await new Promise(r => setTimeout(r, 50))
}
