import { join } from 'path'
import { loadConfig, extractUserFacts, type ConversationTurn, type Plur } from '@plur-ai/core'
import { missingLlmMessage, resolveLlmOrExit } from '../lib/llm-bridge.js'
import { createPlur, type GlobalFlags } from '../plur.js'
import { shouldOutputJson, outputJson, outputText, outputInfo, exit } from '../output.js'

/** A conversation as turns: a JSON list of { role, content }, or plain text, which is taken as the user's own words. */
function turnsOf(content: string): ConversationTurn[] {
  try {
    const list: unknown = JSON.parse(content)
    if (Array.isArray(list) && list.every(t => typeof t?.role === 'string' && typeof t?.content === 'string')) return list as ConversationTurn[]
    exit(1, 'Error: a JSON conversation must be a list of { "role", "content" } with text content.')
  } catch (err) { if (!(err instanceof SyntaxError)) throw err }
  return [{ role: 'user', content }]
}

/** `--session`: save the lasting facts about the user, through the CLI's model bridge. */
async function ingestUserFacts(plur: Plur, flags: GlobalFlags, content: string, opts: { session: string; scope?: string; llmCmd?: string; extractOnly: boolean }): Promise<void> {
  if (loadConfig(join(plur.storageRoot, 'config.yaml')).user_facts !== true) exit(1, 'Saving facts about you from a conversation is off. To turn it on, set user_facts: true in config.yaml.')
  const bridge = resolveLlmOrExit({ llmCmd: opts.llmCmd })
  if (!bridge) return exit(1, missingLlmMessage('plur ingest --session'))
  const turns = turnsOf(content)
  const facts = opts.extractOnly
    ? (await extractUserFacts(turns, bridge.llm)).map(statement => ({ statement }))
    : (await plur.learnUserFacts(turns, { llm: bridge.llm, session_id: opts.session, scope: opts.scope })).map(e => ({ id: e.id, statement: e.statement }))
  if (shouldOutputJson(flags)) return outputJson({ facts, count: facts.length, saved: !opts.extractOnly })
  outputInfo(facts.length === 0 ? 'No lasting facts found.' : `${opts.extractOnly ? 'Found' : 'Saved'} ${facts.length} fact(s):`, flags)
  for (const f of facts) outputText(`  ${f.statement}`)
}

export async function run(args: string[], flags: GlobalFlags): Promise<void> {
  const plur = createPlur(flags)

  let content: string | undefined
  let source: string | undefined
  let scope: string | undefined
  let domain: string | undefined
  let extractOnly = false
  let session: string | undefined
  let llmCmd: string | undefined
  let visibility: 'private' | 'public' | 'template' | undefined

  let i = 0
  while (i < args.length) {
    const arg = args[i]
    if (arg === '--source' && i + 1 < args.length) { source = args[++i]; i++ }
    else if (arg === '--scope' && i + 1 < args.length) { scope = args[++i]; i++ }
    else if (arg === '--domain' && i + 1 < args.length) { domain = args[++i]; i++ }
    else if (arg === '--visibility' && i + 1 < args.length) {
      const v = args[++i]; i++
      if (v !== 'private' && v !== 'public' && v !== 'template') exit(1, `Unknown --visibility "${v}". One of: private, public, template.`)
      visibility = v as typeof visibility
    }
    else if (arg === '--session' && i + 1 < args.length) { session = args[++i]; i++ }
    else if (arg === '--llm-cmd' && i + 1 < args.length) { llmCmd = args[++i]; i++ }
    else if (arg === '--extract-only') { extractOnly = true; i++ }
    // `--` ends flag parsing: the next token is the content, verbatim, even when
    // it starts with `-`.
    else if (arg === '--') { if (!content && i + 1 < args.length) content = args[i + 1]; break }
    else if (!content) { content = arg; i++ }
    else { i++ }
  }

  // If no positional content, read from stdin
  if (!content) {
    const chunks: Buffer[] = []
    for await (const chunk of process.stdin) {
      chunks.push(chunk)
    }
    content = Buffer.concat(chunks).toString('utf8').trim()
  }

  if (!content) {
    exit(1, 'Usage: plur ingest <content> [--source <src>] [--scope <scope>] [--domain <domain>] [--visibility private|public|template] [--extract-only]\n' +
      '       plur ingest --session <id> [--llm-cmd <cmd>] < conversation   lasting facts about you (needs user_facts: true)')
  }

  if (session !== undefined) return await ingestUserFacts(plur, flags, content, { session, scope, llmCmd, extractOnly })

  const candidates = await plur.ingest(content, { source, extract_only: extractOnly, scope, domain, visibility })

  if (shouldOutputJson(flags)) {
    outputJson({ candidates, count: candidates.length, saved: !extractOnly })
  } else {
    if (candidates.length === 0) {
      outputText('No engram candidates found in content.')
      return
    }
    outputInfo(`${extractOnly ? 'Extracted' : 'Ingested'} ${candidates.length} engram(s):`, flags)
    candidates.forEach(c => outputText(`  [${c.type}] ${c.statement}`))
  }
}
