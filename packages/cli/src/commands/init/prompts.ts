import { existsSync, mkdirSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
import { homedir } from 'os'
import { createInterface } from 'readline'

/**
 * Interactive one-time prompts during `plur init`: telemetry opt-in and
 * memory attribution identity. Non-interactive runs never prompt and never
 * opt in without consent.
 */

function telemetryConfigPath(): string {
  return join(homedir(), '.plur', 'telemetry.json')
}

function writeTelemetryConfig(enabled: boolean, configPath?: string): void {
  const target = configPath ?? telemetryConfigPath()
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, JSON.stringify({ enabled }, null, 2) + '\n')
}

/**
 * Prompt for telemetry opt-in during `plur init`.
 * With PLUR_TELEMETRY set, never prompts and never writes telemetry config.
 * Non-interactive installs write `enabled: false` silently.
 */
export async function promptTelemetryOptIn(opts: {
  configPath?: string
  noPrompt?: boolean
  env?: NodeJS.ProcessEnv
  input?: NodeJS.ReadableStream & { isTTY?: boolean }
  output?: NodeJS.WritableStream & { isTTY?: boolean }
} = {}): Promise<'opted-in' | 'opted-out' | 'already-configured' | 'non-interactive'> {
  const configPath = opts.configPath ?? telemetryConfigPath()
  const env = opts.env ?? process.env
  const input = opts.input ?? process.stdin
  const output = opts.output ?? process.stdout

  if (existsSync(configPath)) return 'already-configured'
  if (env.PLUR_TELEMETRY) return 'already-configured'

  // Non-interactive: CI, piped input, or --no-prompt → default off, never prompt.
  const isInteractive = Boolean(input.isTTY && output.isTTY)
  if (!isInteractive || opts.noPrompt || env.CI) {
    writeTelemetryConfig(false, configPath)
    return 'non-interactive'
  }

  return new Promise((resolve) => {
    const rl = createInterface({ input, output })
    let settled = false
    const settle = (
      result: 'opted-in' | 'opted-out' | 'non-interactive',
      enabled: boolean,
    ) => {
      if (settled) return
      settled = true
      writeTelemetryConfig(enabled, configPath)
      resolve(result)
    }

    rl.question(
      '\nEnable anonymous usage statistics? (helps us improve PLUR — no code, no keys) [y/N] ',
      (answer) => {
        const normalized = answer.trim().toLowerCase()
        const yes = normalized === 'y' || normalized === 'yes'
        settle(yes ? 'opted-in' : 'opted-out', yes)
        rl.close()
      },
    )
    rl.on('close', () => settle('non-interactive', false))
  })
}

/**
 * Prompt for an attribution identity during `plur init`. Asked once, never
 * repeated after a decision, never blocks a script, never falls back to the
 * OS account name; a failed write does not fail init.
 */
export async function promptIdentity(opts: {
  current?: { identity: string; stated: boolean }
  setIdentity?: (value: string) => void
  noPrompt?: boolean
  env?: NodeJS.ProcessEnv
  input?: NodeJS.ReadableStream & { isTTY?: boolean }
  output?: NodeJS.WritableStream & { isTTY?: boolean }
} = {}): Promise<'set' | 'skipped' | 'already-set' | 'non-interactive'> {
  const env = opts.env ?? process.env
  const input = opts.input ?? process.stdin
  const output = opts.output ?? process.stdout

  if (opts.current?.stated) return 'already-set'

  const isInteractive = Boolean(input.isTTY && output.isTTY)
  if (!isInteractive || opts.noPrompt || env.CI) return 'non-interactive'

  return new Promise((resolve) => {
    const rl = createInterface({ input, output })
    let settled = false
    const settle = (result: 'set' | 'skipped' | 'non-interactive') => {
      if (settled) return
      settled = true
      resolve(result)
    }

    rl.question(
      '\nWho should your memories be attributed to?'
      + '\n  Any address: a name like local:alex, an email, or a Decentralized Identifier.'
      + '\n  Leave blank to stay unidentified — you can set it later with `plur identity`.'
      + '\n> ',
      (answer) => {
        const value = answer.trim()
        if (value) {
          try {
            opts.setIdentity?.(value)
            settle('set')
          } catch {
            settle('skipped')
          }
        } else {
          settle('skipped')
        }
        rl.close()
      },
    )
    rl.on('close', () => settle('non-interactive'))
  })
}
