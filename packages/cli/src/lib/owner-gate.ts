import { OwnerGateError, requireOwnerTerminal, type OwnerTerminalPass, type OwnerTerminalRequest } from '@plur-ai/core'
import { outputJson, exit } from '../output.js'

/**
 * The owner check for a CLI command (core's `requireOwnerTerminal`): returns
 * when the owner is at an interactive terminal, or the command carries a
 * valid nonce from the folder question; otherwise prints the one refusal
 * message (with `--json`, as `{ success: false, error, code }`) and exits 1.
 * Call it before anything is read, dialled or written, so a refused run
 * changes nothing. It is friction against an agent, not a security boundary:
 * see packages/core/src/owner-gate.ts.
 */
export function requireOwner(req: OwnerTerminalRequest, json: boolean): OwnerTerminalPass {
  try {
    return requireOwnerTerminal(req)
  } catch (err) {
    if (!(err instanceof OwnerGateError)) throw err
    if (json) {
      outputJson({ success: false, error: err.message, code: err.code })
      process.exit(1)
    }
    return exit(1, err.message)
  }
}
