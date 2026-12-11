import { join } from 'path'
import { loadConfig, extractUserFacts, type ConversationTurn, type Plur } from '@plur-ai/core'
import { missingLlmMessage, resolveLlmOrExit } from '../lib/llm-bridge.js'
import { deriveFlags, parseFlags, type FlagSpec } from '../lib/parse-flags.js'
import { createPlur, type GlobalFlags } from '../plur.js'
import { shouldOutputJson, outputJson, outputText, outputInfo, exit } from '../output.js'

export const FLAG_SPEC = {
  source: { flag: '--source', kind: 'string' },
  scope: { flag: '--scope', kind: 'string' },
  domain: { flag: '--domain', kind: 'string' },
  visibility: { flag: '--visibility', kind: 'string' },
  session: { flag: '--session', kind: 'string' },
  llmCmd: { flag: '--llm-cmd', kind: 'string' },
  extractOnly: { flag: '--extract-only', kind: 'boolean' },
} as const satisfies FlagSpec

export const { FLAGS, FLAGS_WITH_VALUES } = deriveFlags(FLAG_SPEC)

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
  const parsed = parseFlags(args, FLAG_SPEC)
  const v = parsed.values

  let content: string | undefined = parsed.positionals[0]
  const { source, scope, domain, extractOnly, session, llmCmd } = v
  let visibility: 'private' | 'public' | 'template' | undefined
  if (v.visibility !== undefined) {
    if (v.visibility !== 'private' && v.visibility !== 'public' && v.visibility !== 'template') {
      exit(1, `Unknown --visibility "${v.visibility}". One of: private, public, template.`)
    }
    visibility = v.visibility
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
