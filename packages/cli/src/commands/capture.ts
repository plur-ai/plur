import { createPlur, type GlobalFlags } from '../plur.js'
import { shouldOutputJson, outputJson, outputInfo, exit } from '../output.js'
import { parseFlags, type FlagSpec } from '../lib/parse-flags.js'

export const FLAG_SPEC = {
  agent: { flag: '--agent', kind: 'string' },
  session: { flag: '--session', kind: 'string' },
} as const satisfies FlagSpec

export async function run(args: string[], flags: GlobalFlags): Promise<void> {
  const plur = createPlur(flags)
  const parsed = parseFlags(args, FLAG_SPEC)
  if (parsed.error) exit(1, parsed.error)

  let summary = parsed.positionals[0] ?? ''
  const agent = parsed.values.agent ?? 'cli'
  const session_id = parsed.values.session

  if (!summary && !process.stdin.isTTY) {
    const chunks: Buffer[] = []
    for await (const chunk of process.stdin) chunks.push(chunk)
    summary = Buffer.concat(chunks).toString('utf-8').trim()
  }

  if (!summary) {
    exit(1, 'Usage: plur capture <summary> [--agent <name>] [--session <id>]')
  }

  // A remote-only folder captures no timeline; createPlur bound the instance
  // to this folder.
  let episode
  try {
    episode = plur.capture(summary, { agent, session_id, channel: 'cli' }) // a channel makes it a session note: not for a shared sync repository
  } catch (err) {
    exit(1, (err as Error).message)
  }

  if (shouldOutputJson(flags)) {
    outputJson({ id: episode.id, summary: episode.summary, timestamp: episode.timestamp })
  } else {
    outputInfo(`Captured episode: ${episode.id}`, flags)
    outputInfo(`  Summary: ${episode.summary}`, flags)
    outputInfo(`  Timestamp: ${episode.timestamp}`, flags)
  }
}
