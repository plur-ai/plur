/**
 * `plur ext <name> <operation>`: ask an extension to do something it offers.
 * `plur ext` lists what the running extensions offer.
 */
import { createPlur, type GlobalFlags } from '../plur.js'
import { exit, outputJson, outputText, shouldOutputJson } from '../output.js'
import { hintsOption, takeHint } from '../lib/hints.js'
import { takeRequester } from '../lib/requester.js'
import { resolveLlmOrExit } from '../lib/llm-bridge.js'

export const FLAGS_WITH_VALUES = ['--args', '--hint', '--scope', '--as', '--roles']
export const FLAGS = FLAGS_WITH_VALUES

const USAGE = 'Usage: plur ext [<name> <operation> [--args <json object>] [--scope <scope>] [--hint key=value] [--as <person>] [--roles a,b]]'

export async function run(args: string[], flags: GlobalFlags): Promise<void> {
  const words: string[] = []
  const hints: Record<string, unknown> = {}
  let scope: string | undefined
  let given: unknown = {}
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--hint') takeHint(args[++i], hints)
    else if (args[i] === '--scope') scope = args[++i] ?? exit(1, USAGE)
    else if (args[i] === '--args') { try { given = JSON.parse(args[++i] ?? '') } catch { exit(1, `--args needs a JSON object\n${USAGE}`) } }
    else if (args[i] === '--as' || args[i] === '--roles') i++ // takeRequester
    else words.push(args[i])
  }
  const [name, operation, ...rest] = words
  if (rest.length > 0 || (name !== undefined && operation === undefined)) return exit(1, USAGE)
  const llm = resolveLlmOrExit({})
  const plur = createPlur(flags, llm ? { extensionLlm: llm.llm } : {})
  if (name === undefined) {
    const extensions = await plur.describeExtensions()
    if (shouldOutputJson(flags)) return outputJson({ extensions })
    if (extensions.every(e => e.operations.length === 0)) return outputText('No running extension offers an operation.')
    for (const e of extensions) for (const o of e.operations) outputText(`${e.name} ${o.name}${o.description ? `  ${JSON.stringify(o.description)}` : ''}`)
    return
  }
  const requester = takeRequester(args)
  const answer = await plur.callExtension(name, operation, given as Record<string, unknown>, { ...(scope !== undefined ? { scopes: [scope] } : {}), ...(requester ? { requester } : {}), ...hintsOption(hints) })
  // JSON either way: what an extension answers is data, not lines for a terminal.
  if (shouldOutputJson(flags)) outputJson({ extension: name, operation, answer })
  else outputText(JSON.stringify(answer, null, 2))
}
