/**
 * `plur manifest` — which engrams were in one session's context, with checkable hashes.
 *   plur manifest --session <id>                 Print the manifest (canonical JSON)
 *   plur manifest --session <id> --out <file>    Write it to a file
 *   plur manifest --session <id> --anchor        Also store it on Swarm (needs receipts.store: swarm)
 * Ids and hashes only — never text, scopes, tags or domains. Anchoring (public, via the
 * gateway's free tier) never happens unless `receipts.store: swarm` is set.
 */
import { writeFileSync } from 'fs'
import { createPlur, type GlobalFlags } from '../plur.js'
import { shouldOutputJson, outputJson, outputText, exit } from '../output.js'
import { canonicalManifestBytes } from '@plur-ai/core'
import { anchorManifest, notaryClaim, EXPERIMENTAL_NOTE } from '@plur-ai/gateway'
import { parseFlags, type FlagSpec } from '../lib/parse-flags.js'

export const FLAG_SPEC = {
  session: { flag: '--session', kind: 'string' },
  out: { flag: '--out', kind: 'string' },
  anchor: { flag: '--anchor', kind: 'boolean' },
} as const satisfies FlagSpec

const USAGE = 'Usage: plur manifest --session <id> [--out <file>] [--anchor] [--json]'

export async function run(args: string[], flags: GlobalFlags): Promise<void> {
  const parsed = parseFlags(args, FLAG_SPEC)
  const { session, out, anchor } = parsed.values
  if (!session) exit(2, USAGE)

  const plur = createPlur(flags, { readonly: !anchor })
  const manifest = await plur.sessionManifest(session!)
  const bytes = canonicalManifestBytes(manifest)
  if (manifest.engrams.length === 0) {
    process.stderr.write(`plur manifest: no injected, recalled or written engrams are recorded for session ${session}.\n`)
  }
  if (out) writeFileSync(out, bytes)

  if (!anchor) {
    if (shouldOutputJson(flags) || !out) outputJson(manifest)
    else outputText(`Wrote the manifest for session ${session} (${manifest.engrams.length} engrams) to ${out}`)
    return
  }

  const receipts = plur.receiptsConfig()
  if (receipts.store !== 'swarm') {
    exit(2, 'Anchoring is off. To store manifests on Swarm, set `receipts:\n  store: swarm` in your PLUR config.yaml. Only ids and hashes are uploaded, to a public network.')
  }
  try {
    const rec = await anchorManifest(plur.storageRoot, manifest, receipts)
    if (shouldOutputJson(flags)) {
      // The same notary claim the text output and session end report.
      const claim = rec.signer ? notaryClaim(receipts.gateway_url, rec.signer) : null
      outputJson({ ...rec, ...(claim ? { notary_expected: claim.expected } : {}), manifest, experimental: EXPERIMENTAL_NOTE })
    } else {
      outputText(`Stored on Swarm: ${rec.reference}`)
      outputText(`  manifest sha256: ${rec.content_hash}`)
      if (rec.signer) {
        // An address comparison, not a verification.
        const claim = notaryClaim(receipts.gateway_url, rec.signer)
        if (claim.expected === true) outputText(`  signed by the gateway notary ${rec.signer} at ${rec.timestamp}`)
        else if (claim.expected === false) outputText(`  WARNING: signed by ${rec.signer}, which is NOT the expected notary for this gateway`)
        else outputText(`  signed by ${rec.signer}; no notary is known for this gateway — check with plur verify --manifest <ref> --notary <address>`)
      } else if (rec.signature_pending) {
        outputText('  the stored document could not be read back to show its notary signature; plur verify --manifest <ref> checks whether it was signed')
      }
      if (rec.expires_at) outputText(`  stored until about ${rec.expires_at} (when its postage stamp runs out)`)
      outputText(`  engrams: ${manifest.engrams.length}`)
      outputText('')
      outputText(`Check it from any machine:  plur verify --manifest ${rec.reference}`)
      if (!receipts.stamp_id) outputText('A free-tier upload stays downloadable for about a day; set receipts.stamp_id to a bought stamp to keep uploads longer.')
      outputText(EXPERIMENTAL_NOTE)
    }
  } catch (err) {
    exit(1, `plur manifest: the upload failed — ${(err as Error).message}. Nothing was stored; the manifest is unchanged locally.`)
  }
}
