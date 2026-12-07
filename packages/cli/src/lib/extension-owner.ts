/**
 * The owner check for `plur extensions`: the one place these commands reach
 * core's owner check (owner-gate.ts). With a question, the owner types "yes"
 * (`confirmOwner`); without one, being at their terminal is enough
 * (`checkOwnerTerminal`). While core has no such check, every change is refused.
 * It is friction against an agent, not a security boundary.
 */
import * as core from '@plur-ai/core'

export interface OwnerRequest { what: string; question?: string }
export type OwnerAnswer = { ok: true } | { ok: false; message: string }
export type AskOwner = (request: OwnerRequest) => Promise<OwnerAnswer>

interface OwnerGate {
  confirmOwner?(req: { what: string; question: string }): Promise<{ confirmed: true } | { confirmed: false; reason: 'refused'; refusal: { message: string } } | { confirmed: false; reason: 'declined' }>
  checkOwnerTerminal?(req: { what: string }): { ok: true } | { ok: false; message: string }
}

export const askOwner = async ({ what, question }: OwnerRequest, gate: OwnerGate = core as OwnerGate): Promise<OwnerAnswer> => {
  if (!gate.confirmOwner || !gate.checkOwnerTerminal) return { ok: false, message: `${what} is refused: this PLUR has no way to ask the owner.` }
  if (question === undefined) {
    const r = gate.checkOwnerTerminal({ what })
    return r.ok ? { ok: true } : { ok: false, message: r.message }
  }
  const r = await gate.confirmOwner({ what, question })
  if (r.confirmed) return { ok: true }
  return { ok: false, message: r.reason === 'refused' ? r.refusal.message : `${what}: not confirmed, nothing changed.` }
}
