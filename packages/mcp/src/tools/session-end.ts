import { unlinkSync } from 'fs'
import { join } from 'path'
import {
  changeWarnings, describeOutboxForSession, emitCheckpoint, findCheckpoint, keysDirFor,
  linkedSessionKeys, plurRoot, signWithActorKey, WriteRefusedError,
  type LearnContext, type OutboxSummary,
} from '@plur-ai/core'
import { anchorManifest, EXPERIMENTAL_NOTE } from '@plur-ai/gateway'
import type { ToolDefinition } from './types.js'
import { TYPE_INPUT, VISIBILITY_INPUT } from './schemas.js'
import {
  readTrustedProjectConfig, RootsDisagreeError,
  _resolveInjectionSession, _sessionTelemetry, _writeSession,
} from './session-state.js'
import {
  AnchorTimeout, MCP_REINFORCE_EXACT_DEFAULT, notaryFields, savedReadId,
} from './shared-helpers.js'

export function sessionEndTool(): ToolDefinition {
  return {
    name: 'plur_session_end',
    description: `End a session. BEFORE calling this tool, review the conversation and extract learnings:

1. Corrections the user made ("no, use X not Y") → type: behavioral
2. Preferences stated ("always X", "never Y") → type: behavioral
3. Codebase patterns discovered (naming, structure, conventions) → type: architectural
4. Technical facts learned (API quirks, config, gotchas) → type: procedural
5. Terminology defined or clarified → type: terminological

Include at least one engram_suggestion if ANYTHING was learned. An empty suggestions array means nothing worth remembering happened — this should be rare.`,
    annotations: { title: 'Session End', destructiveHint: false, idempotentHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        summary: { type: 'string', description: 'What happened in this session (1-3 sentences)' },
        session_id: { type: 'string', description: 'Session ID from plur_session_start' },
        engram_suggestions: {
          type: 'array',
          items: {
            anyOf: [
              { type: 'string' },
              {
                type: 'object',
                properties: {
                  statement: { type: 'string', description: 'A concise, reusable assertion. Write it as advice to your future self.' },
                  type: { type: 'string', enum: TYPE_INPUT.enum },
                  scope: { type: 'string', description: 'Explicit destination; required when workspace roots disagree.' },
                  visibility: VISIBILITY_INPUT,
                },
                required: ['statement'],
              },
            ],
          },
          description: 'Learnings from this session. Preferred shape is {statement: "...", type?: "..."}; bare strings are also accepted and treated as the statement. If the whole parameter arrives as one plain string it is ONE suggestion (never split on commas); send several as a JSON array. Review the conversation for corrections, preferences, patterns, and technical facts before calling.',
        },
      },
      required: ['summary', 'engram_suggestions'],
    },
    handler: async (args, plur) => {
      const summary = args.summary as string
      const session_id = args.session_id as string | undefined
      const suggestions = args.engram_suggestions as unknown[] | undefined

      const items: Array<{ statement: string; type?: string; scope?: string; visibility?: LearnContext['visibility']; refused?: string }> = []
      const gateWarnings: string[] = []
      if (Array.isArray(suggestions) && suggestions.length) {
        for (let i = 0; i < suggestions.length; i++) {
          const s = suggestions[i]
          let statement: string | undefined
          let type: string | undefined
          let scope: string | undefined
          let visibility: LearnContext['visibility']
          if (typeof s === 'string') {
            statement = s
          } else if (s && typeof s === 'object') {
            statement = (s as any).statement
            type = (s as any).type
            scope = (s as any).scope
            visibility = (s as any).visibility
          }
          if (typeof statement !== 'string' || statement.length === 0) {
            throw new Error(
              `engram_suggestions[${i}] must be a string or {statement: string, type?: string}, got ${typeof s}`,
            )
          }
          if (scope !== undefined && (typeof scope !== 'string' || !scope.trim())) throw new Error(`engram_suggestions[${i}].scope must be a non-empty string`)
          const admission = plur.admitWrite({ operation: 'learn', caller: 'plur_session_end', statement, toolSupplied: true, inferred: true })
          if (!admission.ok) { items.push({ statement, type, scope, refused: admission.reason }); continue }
          for (const w of changeWarnings(admission.changes, admission.statement)) gateWarnings.push(`engram_suggestions[${i}]: ${w}`)
          items.push({ statement: admission.statement!, type, scope, visibility })
        }
      }

      const episode = plur.remoteOnlyFolder() ? null : plur.capture(summary, {
        session_id,
        channel: 'mcp',
      })

      // One suggestion that cannot be learned never aborts the rest; failures are named in engrams_failed.
      const endSession = _resolveInjectionSession(args)
      const projectDomain = readTrustedProjectConfig(plur).domain ?? undefined

      let engrams_created = 0
      const engram_results: Array<{ index: number; id: string; scope: string; delivery: string; destination: string; decision?: 'REINFORCE' }> = []
      const engrams_failed: Array<{ index: number; statement?: string; error: string }> = []
      const unsaved: Array<{ index: number; statement: string } & RootsDisagreeError['refusal']> = []
      for (let i = 0; i < items.length; i++) {
        const { statement, type, scope, visibility, refused } = items[i]
        if (refused !== undefined) {
          engrams_failed.push({ index: i, error: refused })
          continue
        }
        try {
          const target = await _writeSession({ ...args, scope }, plur, endSession)
          const saved = await plur.learnRouted(statement, {
            type: type as any,
            session: target.session,
            ...(target.defaultScope !== undefined ? { defaultScope: target.defaultScope } : {}),
            scope,
            visibility,
            domain: projectDomain,
            ...(episode ? { session_episode_id: episode.id } : {}),
            ...(endSession ? { session_id: endSession } : {}),
            claim_class: 'inferred',
            reinforce_exact_default: MCP_REINFORCE_EXACT_DEFAULT,
          })
          const delivered = plur.deliveryOf(saved)
          engram_results.push({
            index: i,
            id: savedReadId(saved, plur, delivered.delivery === 'outbox'),
            scope: saved.scope,
            delivery: delivered.delivery,
            destination: delivered.destination,
            ...(plur.reinforcementOf(saved) ? { decision: 'REINFORCE' as const } : {}),
          })
          engrams_created++
        } catch (err) {
          if (err instanceof RootsDisagreeError) { unsaved.push({ index: i, statement, ...err.refusal }); continue }
          engrams_failed.push({ index: i, ...(err instanceof WriteRefusedError ? {} : { statement: statement.slice(0, 80) }), error: (err as Error).message })
        }
      }

      const telemetry = endSession ? _sessionTelemetry.get(endSession) : undefined
      const injection_summary = telemetry && telemetry.injection_calls > 0
        ? {
            pack_counts: { ...telemetry.pack_counts },
            total_injections: telemetry.injection_calls,
            session_duration_ms: Date.now() - new Date(telemetry.started_at).getTime(),
          }
        : undefined

      if (endSession) {
        _sessionTelemetry.delete(endSession)
        plur.clearSessionScope({ session: endSession })
      }

      try {
        const checkpoint = findCheckpoint(plurRoot(), linkedSessionKeys(plurRoot(), session_id))
        if (checkpoint) unlinkSync(checkpoint)
      } catch { /* cleanup is best-effort */ }

      const status = await plur.status()

      // Always report the true unsent count and never pass off an unreadable queue as empty.
      let unsent = 0
      let outbox_error: string | undefined
      let unsent_summary: OutboxSummary | undefined
      try {
        unsent = await plur.outboxCount()
        if (unsent > 0) unsent_summary = await plur.outboxSummary().catch(() => undefined)
      } catch (err) {
        outbox_error = (err as Error).message
      }

      // Writing the session-end checkpoint is best-effort and never fails the session end.
      let checkpoint_hash: string | undefined
      let checkpointForManifest: { event_hash: string; store_hash?: string; signer?: string; signature?: string } | undefined
      try {
        const root = plur.storageRoot
        const engramsPath = join(root, 'engrams.yaml')
        const identity = (await plur.status()).provenance_identity
        const signing = identity && identity !== 'agent:unidentified'
          ? { identity, sign: (data: Buffer) => signWithActorKey(data, identity, keysDirFor(root)) }
          : undefined
        const cp = emitCheckpoint(root, engramsPath, 'session_end', undefined, signing, endSession)
        checkpoint_hash = cp.event_hash ?? undefined
        if (cp.event_hash) {
          checkpointForManifest = {
            event_hash: cp.event_hash,
            store_hash: cp.store_hash,
            ...(cp.signer ? { signer: cp.signer } : {}),
            ...(cp.signature ? { signature: cp.signature } : {}),
          }
        }
      } catch { /* checkpoint is best-effort */ }

      // A failed Swarm upload at session end is reported but never fatal: the session still ends and the manifest stays local.
      let anchor: Record<string, unknown> | undefined
      const manifestSession = endSession
      if (manifestSession && plur.receiptsConfig().store === 'swarm') {
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
          const manifest = await plur.sessionManifest(manifestSession, { checkpoint: checkpointForManifest })
          const rec = await Promise.race([
            anchorManifest(plur.storageRoot, manifest, plur.receiptsConfig()),
            new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new AnchorTimeout()), 20_000) }),
          ])
          anchor = {
            store: 'swarm',
            reference: rec.reference,
            manifest_sha256: rec.content_hash,
            engrams: manifest.engrams.length,
            ...notaryFields(rec, plur.receiptsConfig().gateway_url),
            ...(rec.expires_at ? { stored_until: rec.expires_at } : {}),
            verify: `plur verify --manifest ${rec.reference}`,
            experimental: EXPERIMENTAL_NOTE,
            note: plur.receiptsConfig().stamp_id
              ? 'Fingerprints only. Stored with your configured stamp; it stays downloadable while that stamp is paid.'
              : 'Fingerprints only. A free-tier upload stays downloadable for about a day; set receipts.stamp_id to a bought stamp to keep it longer.',
          }
        } catch (err) {
          anchor = err instanceof AnchorTimeout
            ? {
                store: 'swarm',
                error: err.message,
                experimental: EXPERIMENTAL_NOTE,
                note: `The upload may still finish in the background; if it does, its receipt lands in ${join(plur.storageRoot, 'receipts')}. Otherwise run \`plur manifest --session ${manifestSession} --anchor\` to retry.`,
              }
            : { store: 'swarm', error: (err as Error).message, experimental: EXPERIMENTAL_NOTE, note: `Nothing was uploaded; run \`plur manifest --session ${manifestSession} --anchor\` to retry.` }
        } finally {
          if (timer) clearTimeout(timer)
        }
      }

      const ended = await plur.endExtensionSession({ summary, ...(endSession ? { session_id: endSession } : {}) })

      return {
        ...(ended.saved.length ? { extension_drafts: ended.saved } : {}),
        ...(ended.extensions ? { extensions: ended.extensions } : {}),
        engrams_created,
        engram_results,
        ...(unsaved.length ? { unsaved } : {}),
        ...(engrams_failed.length ? { engrams_failed } : {}),
        ...(gateWarnings.length ? { warnings: gateWarnings } : {}),
        episode_id: episode?.id ?? null,
        total_engrams: status.engram_count,
        ...(checkpoint_hash !== undefined ? { checkpoint_hash } : {}),
        ...(anchor ? { anchor } : {}),
        ...(injection_summary ? { injection_summary } : {}),
        ...(unsent > 0 ? {
          outbox: {
            pending: unsent,
            warning: unsent_summary && unsent_summary.needs_action > 0
              ? `${unsent} item(s) for a team store have not been sent and stay queued locally. `
                + describeOutboxForSession(unsent_summary, { retryHint: 'the next session start or plur_sync', host: plur.remedyHost }).join(' ')
              : `${unsent} item(s) for a team store have not been sent and stay queued locally. ` +
                'They are retried on the next session start or plur_sync; plur_outbox lists them.',
          },
        } : {}),
        ...(outbox_error ? {
          outbox_error,
          outbox_warning:
            `The queue of team memories waiting to be sent could not be checked — ${outbox_error}. ` +
            'Some may not have been sent; run plur_outbox to see what is queued.',
        } : {}),
        hint: unsaved.length ? `${unsaved.length} suggestion(s) need an explicit destination — see unsaved.` : engrams_failed.length
          ? `${engrams_failed.length} suggestion(s) could not be stored — see engrams_failed. The rest were.`
          : engrams_created === 0
          ? 'No engrams captured this session. If any corrections, preferences, or patterns came up, consider calling plur_learn before ending.'
          : undefined,
      }
    },
  }
}
