import { unlinkSync } from 'fs'
import { join } from 'path'
import {
  changeWarnings, describeOutboxForSession, emitCheckpoint, findCheckpoint, keysDirFor,
  linkedSessionKeys, plurRoot, signWithActorKey, WriteRefusedError,
  type LearnContext, type OutboxSummary, type Plur,
} from '@plur-ai/core'
import { anchorManifest, EXPERIMENTAL_NOTE } from '@plur-ai/gateway'
import { defineTool, type RegisteredToolDefinition } from './define.js'
import { refuseNamedScope, scopeLockedFields } from './named-scope.js'
import { TYPE_INPUT, VISIBILITY_INPUT } from './schemas.js'
import {
  readTrustedProjectConfig, RootsDisagreeError,
  _resolveInjectionSession, _stateOf, _writeSession,
} from './session-state.js'
import {
  AnchorTimeout, MCP_REINFORCE_EXACT_DEFAULT, notaryFields, savedReadId,
} from './shared-helpers.js'

interface SuggestionObject {
  statement?: unknown
  type?: LearnContext['type']
  scope?: unknown
  visibility?: LearnContext['visibility']
}

interface SessionEndArgs {
  summary: string
  session_id?: string
  engram_suggestions?: Array<string | SuggestionObject>
}

interface AdmittedSuggestion {
  statement: string
  type?: LearnContext['type']
  scope?: string
  visibility?: LearnContext['visibility']
  refused?: string
}

function admitSuggestions(
  suggestions: SessionEndArgs['engram_suggestions'],
  plur: Plur,
): { items: AdmittedSuggestion[]; gateWarnings: string[] } {
  const items: AdmittedSuggestion[] = []
  const gateWarnings: string[] = []
  if (!Array.isArray(suggestions) || suggestions.length === 0) return { items, gateWarnings }

  for (let i = 0; i < suggestions.length; i++) {
    const s = suggestions[i]
    let statement: unknown
    let type: LearnContext['type'] | undefined
    let scope: unknown
    let visibility: LearnContext['visibility']
    if (typeof s === 'string') {
      statement = s
    } else if (s && typeof s === 'object') {
      statement = s.statement
      type = s.type
      scope = s.scope
      visibility = s.visibility
    }
    if (typeof statement !== 'string' || statement.length === 0) {
      throw new Error(`engram_suggestions[${i}] must be a string or {statement: string, type?: string}, got ${typeof s}`)
    }
    if (scope !== undefined && (typeof scope !== 'string' || !scope.trim())) {
      throw new Error(`engram_suggestions[${i}].scope must be a non-empty string`)
    }
    const admission = plur.admitWrite({ operation: 'learn', caller: 'plur_session_end', statement, toolSupplied: true, inferred: true })
    if (!admission.ok) {
      items.push({ statement, type, scope, refused: admission.reason })
      continue
    }
    for (const w of changeWarnings(admission.changes, admission.statement)) gateWarnings.push(`engram_suggestions[${i}]: ${w}`)
    items.push({ statement: admission.statement!, type, scope, visibility })
  }
  return { items, gateWarnings }
}

async function persistSuggestions(
  items: AdmittedSuggestion[],
  args: SessionEndArgs,
  plur: Plur,
  endSession: string | undefined,
  episodeId: string | undefined,
  projectDomain: string | undefined,
) {
  const engram_results: Array<{ index: number; id: string; scope: string; delivery: string; destination: string; decision?: 'REINFORCE'; scope_locked?: { requested: string; scope: string } }> = []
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
      await refuseNamedScope(scope, args, plur, target)
      const saved = await plur.learnRouted(statement, {
        type,
        session: target.session,
        ...(target.defaultScope !== undefined ? { defaultScope: target.defaultScope } : {}),
        scope,
        visibility,
        domain: projectDomain,
        ...(episodeId ? { session_episode_id: episodeId } : {}),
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
        ...scopeLockedFields(plur, scope),
      })
    } catch (err) {
      if (err instanceof RootsDisagreeError) { unsaved.push({ index: i, statement, ...err.refusal }); continue }
      engrams_failed.push({ index: i, ...(err instanceof WriteRefusedError ? {} : { statement: statement.slice(0, 80) }), error: (err as Error).message })
    }
  }
  return { engrams_created: engram_results.length, engram_results, engrams_failed, unsaved }
}

interface ManifestCheckpoint {
  event_hash: string
  store_hash?: string
  signer?: string
  signature?: string
}

function emitSessionEndCheckpoint(
  plur: Plur,
  identity: string | undefined,
  endSession: string | undefined,
): { checkpoint_hash?: string; checkpointForManifest?: ManifestCheckpoint } {
  // Writing the session-end checkpoint is best-effort and never fails the session end.
  let checkpoint_hash: string | undefined
  let checkpointForManifest: ManifestCheckpoint | undefined
  try {
    const root = plur.storageRoot
    const engramsPath = join(root, 'engrams.yaml')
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
  return { checkpoint_hash, checkpointForManifest }
}

async function anchorSessionEndManifest(
  plur: Plur,
  manifestSession: string | undefined,
  checkpointForManifest: ManifestCheckpoint | undefined,
): Promise<Record<string, unknown> | undefined> {
  // A failed Swarm upload at session end is reported but never fatal: the session still ends and the manifest stays local.
  let anchor: Record<string, unknown> | undefined
  if (!manifestSession || plur.receiptsConfig().store !== 'swarm') return anchor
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
  return anchor
}

async function readSessionEndOutbox(plur: Plur): Promise<Record<string, unknown>> {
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
  return {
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
  }
}

async function handleSessionEnd(args: SessionEndArgs, plur: Plur): Promise<unknown> {
  const state = _stateOf(args)
  const { items, gateWarnings } = admitSuggestions(args.engram_suggestions, plur)
  const episode = plur.remoteOnlyFolder() ? null : plur.capture(args.summary, { session_id: args.session_id, channel: 'mcp' })

  // One suggestion that cannot be learned never aborts the rest; failures are named in engrams_failed.
  const endSession = _resolveInjectionSession(args)
  const projectDomain = readTrustedProjectConfig(plur).domain ?? undefined
  const { engrams_created, engram_results, engrams_failed, unsaved } = await persistSuggestions(
    items, args, plur, endSession, episode?.id, projectDomain,
  )

  const telemetry = endSession ? state.telemetry.get(endSession) : undefined
  const injection_summary = telemetry && telemetry.injection_calls > 0
    ? { pack_counts: { ...telemetry.pack_counts }, total_injections: telemetry.injection_calls, session_duration_ms: Date.now() - new Date(telemetry.started_at).getTime() }
    : undefined
  if (endSession) {
    state.telemetry.delete(endSession)
    plur.clearSessionScope({ session: endSession })
  }
  try {
    const checkpoint = findCheckpoint(plurRoot(), linkedSessionKeys(plurRoot(), args.session_id))
    if (checkpoint) unlinkSync(checkpoint)
  } catch { /* cleanup is best-effort */ }

  const status = await plur.status()
  const outboxFields = await readSessionEndOutbox(plur)
  const { checkpoint_hash, checkpointForManifest } = emitSessionEndCheckpoint(plur, status.provenance_identity, endSession)
  const anchor = await anchorSessionEndManifest(plur, endSession, checkpointForManifest)
  const ended = await plur.endExtensionSession({ summary: args.summary, ...(endSession ? { session_id: endSession } : {}) })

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
    ...outboxFields,
    hint: unsaved.length ? `${unsaved.length} suggestion(s) need an explicit destination — see unsaved.`
      : engrams_failed.length ? `${engrams_failed.length} suggestion(s) could not be stored — see engrams_failed. The rest were.`
      : engrams_created === 0 ? 'No engrams captured this session. If any corrections, preferences, or patterns came up, consider calling plur_learn before ending.'
      : undefined,
  }
}

const SESSION_END_TOOL: RegisteredToolDefinition = defineTool<SessionEndArgs>({
  name: 'plur_session_end',
  folderGated: true,
  cursorCore: true,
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
  handler: handleSessionEnd,
})

export function sessionEndTool(): RegisteredToolDefinition {
  return SESSION_END_TOOL
}
