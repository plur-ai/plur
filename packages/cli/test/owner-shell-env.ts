/**
 * The environment of the owner's own shell, for a test that runs the CLI as
 * the owner at a (pseudo-)terminal. The owner check refuses a terminal whose
 * environment carries an agent-harness variable, and this suite is often run
 * from inside such a harness, so those variables are cleared; so is
 * PLUR_ACTOR, which a developer shell may export.
 */
import { AGENT_ENV_MARKERS } from '@plur-ai/core'
import { runInPty, ptyAvailable } from './helpers/pty.js'

export { ptyAvailable }

export function ownerShellEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env }
  for (const k of AGENT_ENV_MARKERS) delete out[k]
  delete out.PLUR_ACTOR
  return out
}

/** The one JSON object a `--json` run printed, when its output is a terminal's (stdout and stderr together). */
export function jsonLine(output: string): Record<string, unknown> {
  const lines = output.split(/\r?\n/).map(l => l.trim()).filter(l => l.startsWith('{') && l.endsWith('}'))
  if (lines.length === 0) throw new Error(`no JSON line in: ${output.slice(0, 600)}`)
  return JSON.parse(lines[lines.length - 1]) as Record<string, unknown>
}

/**
 * Run a command as the owner at a terminal: under a pseudo-terminal (stdin,
 * stdout and stderr are all a terminal), in the owner's own shell
 * environment, without colour. The output is what the terminal showed,
 * stdout and stderr together, with plain line ends. POSIX with python3 only:
 * check `ptyAvailable` first.
 */
export async function runAtTerminal(
  argv: string[],
  opts: { env: NodeJS.ProcessEnv; cwd: string; answer?: string | null; prompt?: string; timeoutMs?: number },
): Promise<{ status: number | null; output: string }> {
  const r = await runInPty(argv, {
    env: { ...ownerShellEnv(opts.env), NO_COLOR: '1' }, cwd: opts.cwd,
    ...(opts.answer !== undefined ? { answer: opts.answer } : {}),
    ...(opts.prompt !== undefined ? { prompt: opts.prompt } : {}),
    timeoutMs: opts.timeoutMs ?? 60_000,
  })
  return { status: r.status, output: r.output.replace(/\r\n/g, '\n') }
}
