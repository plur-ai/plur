import { confirmOwner, isLockedMemoryError, type OwnerTerminalIO } from '@plur-ai/core'
import { exit } from '../output.js'

type AskIO = OwnerTerminalIO & { ask?: (question: string) => Promise<string> }

/**
 * Ask the owner, at their terminal, whether a locked memory may be changed
 * (core's `confirmOwner`). Returns when they typed yes; exits 1 otherwise,
 * with the command to run by hand when there is no terminal to ask at.
 */
export async function confirmLockedChange(id: string, change: string, command: string, io?: AskIO): Promise<void> {
  const answer = await confirmOwner({
    what: `A change to ${id} (${change})`,
    because: 'the memory is locked',
    byHand: `Nothing was changed. Run this yourself in a terminal: ${command}`,
    question: `${id} is locked. Go ahead with ${change}? Type yes to continue: `,
    io,
  })
  if (answer.confirmed) return
  exit(1, answer.reason === 'refused' ? answer.refusal.message : `${id} is locked and was not changed: not confirmed.`)
}

/**
 * Run a change; when core says a memory is locked, ask the owner and run it
 * again confirmed. Core says so before it changes anything, so the second run
 * starts from the same state.
 */
export async function withLockedConfirmation<T>(run: (ownerConfirmed: boolean) => Promise<T>, io?: AskIO): Promise<T> {
  try {
    return await run(false)
  } catch (err) {
    if (!isLockedMemoryError(err)) throw err
    await confirmLockedChange(err.id, err.change, err.command, io)
    return await run(true)
  }
}
