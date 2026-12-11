/**
 * `plur checkpoint` — emit a checkpoint history event (Integrity Strength L2):
 * store hash and active count, chained onto the last event, so prior history is
 * tamper-evident once anchored. Exits 1 if the line could not be written.
 * Usage:
 *   plur checkpoint                 Emit a checkpoint and print its hash
 *   plur checkpoint --session <id>  Record its session (for `plur manifest --session <id>`)
 *   plur checkpoint --json          Emit and print full payload as JSON
 *   plur checkpoint --accept-unchained
 *                                   Also accept the events that carry no hash although the chain
 *                                   had begun (an older PLUR wrote to this store), so `plur verify`
 *                                   stops reporting them. Only this command can do that.
 */
import { join } from 'path'
import { existsSync } from 'fs'
import { createPlur, type GlobalFlags } from '../plur.js'
import { shouldOutputJson, outputJson, outputText, exit } from '../output.js'
import { emitCheckpoint, signWithActorKey, keysDirFor } from '@plur-ai/core'
import { parseFlags, type FlagSpec } from '../lib/parse-flags.js'

export const FLAG_SPEC = {
  session: { flag: '--session', kind: 'string' },
  acceptUnchained: { flag: '--accept-unchained', kind: 'boolean' },
} as const satisfies FlagSpec

export async function run(args: string[], flags: GlobalFlags & { signatures?: boolean }): Promise<void> {
  const parsed = parseFlags(args, FLAG_SPEC)
  // `--session` with no value is a mistake, not a request for a session-less
  // checkpoint.
  if (parsed.errorFlag === '--session' || parsed.values.session === '') exit(1, 'plur checkpoint: --session needs a session id (plur checkpoint --session <id>).')
  if (parsed.error) exit(1, parsed.error)
  const sessionId = parsed.values.session
  const acceptUnchained = parsed.values.acceptUnchained
  // Write engine needed: emitCheckpoint calls appendHistory (a write).
  const plur = createPlur(flags)
  const status = await plur.status()

  const plurRoot = plur.storageRoot
  const engramsPath = join(plurRoot, 'engrams.yaml')

  // A fresh install that has never learned anything has no engrams.yaml.
  // Refuse with an explanation rather than a raw ENOENT: there is nothing to
  // checkpoint.
  if (!existsSync(engramsPath)) {
    outputText('Nothing to checkpoint: this store has no engrams.yaml yet.')
    outputText(`  looked in: ${engramsPath}`)
    outputText('  Learn something first, then checkpoint.')
    process.exitCode = 1
    return
  }

  // Resolve signing options if the acting identity has a key configured.
  // Signing is best-effort: if the key is absent or the identity is unidentified,
  // the checkpoint is still written (unsigned is a valid L2 object).
  const identity = status.provenance_identity
  const keysDir = keysDirFor(plurRoot)
  const signingOptions = (identity && identity !== 'agent:unidentified')
    ? { identity, sign: (data: Buffer) => signWithActorKey(data, identity, keysDir) }
    : undefined

  // engram_count is derived from the bytes that were hashed, inside
  // emitCheckpoint — not passed in. An attested count that is not bound to the
  // hash beside it is not attested at all.
  // attestStore refuses rather than attesting a count of 0 beside a hash of the
  // real file, so an unparseable or non-store engrams.yaml reaches here as a
  // throw; explain it instead of printing a raw js-yaml stack trace.
  let data
  try {
    data = emitCheckpoint(plurRoot, engramsPath, 'cli', undefined, signingOptions, sessionId,
      acceptUnchained ? { acceptUnchained: true } : undefined)
  } catch (err) {
    outputText('Cannot checkpoint: the store could not be read as a store.')
    outputText(`  ${engramsPath}`)
    outputText(`  ${err instanceof Error ? err.message : String(err)}`)
    outputText('  A checkpoint that cannot attest the store is not written at all.')
    process.exitCode = 1
    return
  }

  if (!data.event_hash) {
    outputText('Checkpoint NOT written: the history log could not be appended to.')
    outputText(`  ${join(plurRoot, 'history')}`)
    outputText('  Nothing to anchor. Fix the history folder (disk space, permissions) and run plur checkpoint again.')
    process.exitCode = 1
    return
  }

  const signed = typeof data.signature === 'string'

  if (shouldOutputJson(flags)) {
    outputJson({
      // First, because it is the value you anchor.
      event_hash: data.event_hash ?? null,
      chain_head: data.chain_head,
      store_hash: data.store_hash,
      engram_count: data.engram_count,
      actor: data.actor,
      session_id: data.session_id ?? null,
      accepts_unchained: data.accepts_unchained ?? null,
      signer: data.signer ?? null,
      signature: data.signature ?? null,
    })
  } else {
    outputText(`Checkpoint emitted`)
    outputText(`  event_hash:   ${data.event_hash ?? '(unstamped)'}   <- anchor this`)
    outputText(`  store_hash:   ${data.store_hash}`)
    outputText(`  chain_head:   ${data.chain_head ?? '(genesis — no prior chained event)'}`)
    outputText(`  engram_count: ${data.engram_count}`)
    outputText(`  actor:        ${data.actor}`)
    if (typeof data.accepts_unchained === 'number') {
      outputText(`  accepted:     ${data.accepts_unchained} event(s) that carry no hash although the chain had begun`)
    }
    if (signed) {
      outputText(`  signer:       ${data.signer}`)
      outputText(`  signature:    (Ed25519, base64 — run 'plur verify --signatures' to check)`)
    } else {
      outputText(`  signature:    (unsigned — run 'plur keys init' to enable L3 signing)`)
    }
  }
}
