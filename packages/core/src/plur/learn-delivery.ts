/**
 * Learn delivery reporting, outbox-reason formatting, and engram shape
 * construction extracted from `plur/learn.ts`.
 */
import { computeContentHash } from '../content-hash.js'
import { KIND_TO_MEMORY_CLASS, validateLearnStructuredData } from '../enrich.js'
import { knownExtensionNames } from '../extensions/slots.js'
import { validateContraindications, validateEpistemic, validateReconsiderWhen, validateVerticals } from '../verticals.js'
import { buildTemporal, resolveValidity, type ResolvedValidity } from '../expiry.js'
import type { GitScopeOutcome } from '../git-origin.js'
import type { Plur } from '../index.js'
import {
  internalMetaOf,
  isFromRemoteStore,
  patchInternalMeta,
  setInternalMeta,
  storeScopeOf,
  type InternalStructuredData,
} from '../internal-meta.js'
import { classifyOutboxFailure, recordedFailureKind } from '../outbox-health.js'
import { buildPinRequest } from '../pin-policy.js'
import { hasRestrictedReaders, READERS_STAY_REASON } from '../readers.js'
import { FAILURE_POLICY } from '../remote-failure.js'
import { formatSaveDestination } from '../save-destination.js'
import type { Engram } from '../schemas/engram.js'
import type { ScopeSource } from '../scope-routing.js'
import { isSharedScope } from '../scope-util.js'
import { scopeArg } from '../shell.js'
import { resolveScopeTarget, urlGroupsForScope } from '../store-resolver.js'
import { normalizeEndpointUrl, TOKEN_ENV_UNSET_RE, tokenEnvUnsetMessage } from '../store/remote-store.js'
import { autoSummary } from '../summary.js'
import type { LearnContext } from '../types.js'
import { unsentContent } from '../unsent-content.js'
import { buildAttribution, buildProvenanceBlock, relatedIds, TYPE_TO_COGNITIVE, TYPE_TO_MEMORY_CLASS } from './helpers.js'
import type { PreparedLearnWrite } from './learn.js'
import type { DeliveryDetails, DeliveryInfo, LearnDelivery, OutboxReasonCode } from './types.js'
import { heldBy } from './write-pass.js'

type CognitiveLevel = NonNullable<Engram['knowledge_type']>['cognitive_level']

/** Stamp guard/routing markers (`_demoted`, `_routed`, `_routeRefused`) onto an engram in place. */
export function stampLearnMarkers(
  engram: Engram,
  guarded: Pick<PreparedLearnWrite['guarded'], 'demotion' | 'routed' | 'refusedShared'>,
  includeDemotion = true,
): void {
  const patch: Partial<InternalStructuredData> = {}
  if (includeDemotion && guarded.demotion) patch._demoted = guarded.demotion
  if (guarded.routed) patch._routed = guarded.routed
  if (guarded.refusedShared) patch._routeRefused = guarded.refusedShared
  if (Object.keys(patch).length > 0) patchInternalMeta(engram, patch)
}

export function deliveryOfEngram(
  plur: Plur,
  engram: Engram,
  requestedScope?: string,
  folder?: GitScopeOutcome | null,
): DeliveryInfo {
  const delivered = plur._deliveryDetails(engram, requestedScope)
  const sd = internalMetaOf(engram)
  if (delivered.delivery !== 'local' || sd?._awaitsReview) {
    const parts = unsentContent(plur._withoutExtensionSlots(engram))
    if (parts.length > 0) {
      delivered.warning = [
        delivered.warning,
        `A team server does not take this part of the memory, so it is not kept: ${parts.join(', ')}. Put what matters in the statement or the rationale.`,
      ].filter(Boolean).join(' ')
    }
  }
  const target = resolveScopeTarget(engram.scope, plur.config.stores ?? [])
  const git = requestedScope !== undefined ? null
    : folder !== undefined ? folder
    : plur._savedIn.has(engram) ? plur._savedIn.get(engram) : plur._activeGitScope()
  const demoted = sd?._demoted
  const mismatch = requestedScope && requestedScope !== engram.scope && isSharedScope(requestedScope) && !demoted
  const held = heldBy(engram)
  const awaits = sd?._awaitsReview !== undefined
  const localReason = held ? `the extension "${held}" holds it for review; it is kept on this machine as a draft, waiting for review`
    : awaits ? `it is a draft waiting for review, and the server for ${engram.scope} does not take drafts; it is sent after you approve it`
    : demoted ? `sensitive content was kept private instead of being sent to ${demoted.from}`
    : mismatch ? `recorded on an existing memory in ${engram.scope}; nothing was sent to ${requestedScope}`
    : isSharedScope(engram.scope) && urlGroupsForScope(engram.scope, plur.config.stores ?? []).length > 0
      ? `this save was not sent to the store for ${engram.scope}` : undefined
  const destination = formatSaveDestination({
    delivery: delivered.delivery, scope: engram.scope, server: delivered.host,
    shared: isSharedScope(engram.scope), folder: git,
    unauthorizedOn: target.kind === 'unauthorized' ? target.server : undefined,
    queuedReason: delivered.reason, localReason, heldForReview: delivered.held_for_review,
    waitsForReview: engram.commitment === 'draft' && delivered.delivery !== 'local',
  })
  return { ...delivered, destination, ...(delivered.delivery === 'local' && destination.includes(' — ') ? { explained: true as const } : {}) }
}

// Where a dedup hit lives is decided by the store that served it, never by the first store listed for its scope.
export function deliveryDetailsOf(plur: Plur, engram: Engram, requestedScope?: string): DeliveryDetails {
  const sd = internalMetaOf(engram)
  const stores = plur.config.stores ?? []
  if (requestedScope && requestedScope !== engram.scope && isSharedScope(requestedScope) && !sd?._demoted) {
    return {
      delivery: 'local',
      warning: `You saved to shared scope "${requestedScope}", but this matched an existing engram in `
        + `"${engram.scope}" and was recorded on it as a recurrence. Nothing was written to `
        + `"${requestedScope}" or sent to its store, so that team will not see it.`,
    }
  }
  let delivery: LearnDelivery
  if (plur._remoteDelivered.has(engram)) delivery = 'remote'
  else if (sd?._outbox) delivery = 'outbox'
  else if (typeof storeScopeOf(engram) === 'string') {
    delivery = isFromRemoteStore(engram) ? 'remote' : 'local'
  } else {
    delivery = 'local'
  }

  if (delivery === 'outbox') return { delivery, ...plur._outboxReason(engram) }
  if (delivery === 'remote') {
    const held = plur._heldBy.get(engram)
    return {
      delivery,
      ...(held ? { host: normalizeEndpointUrl(held) } : {}),
      ...(plur._remoteDelivered.has(engram) ? { server_id: engram.id } : {}),
      ...(plur._heldForReview.has(engram) ? { held_for_review: true as const } : {}),
    }
  }
  if (!isSharedScope(engram.scope)) return { delivery }
  if (hasRestrictedReaders(engram)) {
    return { delivery, warning: `Saved on this machine only: ${READERS_STAY_REASON}. Here the readers are a filter, not a lock: whoever can open the store files can read it.` }
  }

  const scope = engram.scope
  const target = resolveScopeTarget(scope, stores)
  if (target.kind === 'unauthorized') {
    return { delivery, warning: `Scope "${scope}" is not granted to you on ${target.server}; this engram was saved on this machine only.` }
  }
  const urlStores = urlGroupsForScope(scope, stores).flat()
  if (sd?._awaitsReview) {
    return {
      delivery,
      warning: `This is a draft waiting for review. The server for "${scope}" does not take drafts, so it stays on this machine. Approve it (give it another commitment) and it is sent.`,
    }
  }
  const why = urlStores.length > 0 && urlStores.every(s => s.readonly === true)
    ? 'the store registered for it is read-only, so this engram was saved on this machine only'
    : urlStores.length > 0
      ? 'this engram was not sent to the store registered for it (an explicitly private write, or a match with a copy already saved on this machine)'
      : 'no remote store is registered for exactly that scope, so this engram was saved on this machine only'
  return {
    delivery,
    warning: `Scope "${scope}" is shared, but ${why}. No one else will see it. `
      + `To share this scope, register a writable store for "${scope}" `
      + `(\`plur stores add --url <server> --scope ${scopeArg(scope) ?? '<scope>'}\` in a terminal, or plur_stores_add when that server is already configured). `
      + `Engrams already saved here are not moved automatically.`,
  }
}

export function outboxReasonOf(plur: Plur, engram: Engram): { reason: string; reason_code: OutboxReasonCode } {
  const ob = internalMetaOf(engram)?._outbox
  const scope = ob?.target_scope ?? engram.scope
  const desktop = plur._remedyHost === 'claude-desktop'
  const v = classifyOutboxFailure({
    host: plur._remedyHost,
    last_status: ob?.last_status, last_failure: ob?.last_failure, write_failures: ob?.write_failures,
    last_error: ob?.last_error, scope,
    has_store: (plur.config.stores ?? []).some(s => !!s.url && s.scope === scope && s.readonly !== true),
  })
  const status = ob?.last_status
  const kind = ob ? recordedFailureKind(ob) : undefined
  const queued = `Saved on this machine and queued for ${scope}`
  const retried = desktop
    ? 'It is retried at the next session start; restarting Claude Desktop starts one.'
    : 'It is retried on the next session start or `plur outbox --flush`.'
  if (ob?.waits_for && ob.attempt_count === 0) {
    return { reason_code: 'waiting', reason: `${queued}: it corrects ${ob.waits_for}, which has not reached the server yet. ${retried}` }
  }
  const unsetVar = TOKEN_ENV_UNSET_RE.exec(ob?.last_error ?? '')?.[1]
  if (unsetVar) {
    return {
      reason_code: 'token_env_unset',
      reason: desktop
        ? `${queued}: ${v.reason}. Next: ${v.next_step}.`
        : `${queued}: ${tokenEnvUnsetMessage(unsetVar, scope)}; then run \`plur outbox --flush\`.`,
    }
  }
  if (v.state === 'needs_action' && v.reason?.startsWith('no writable store')) {
    return { reason_code: 'no_store', reason: `${queued}: ${v.reason}. ${v.next_step ?? ''}`.trim() }
  }
  if (kind === 'auth') {
    return {
      reason_code: 'auth_rejected',
      reason: desktop
        ? `${queued}: the server rejected the key${status ? ` (HTTP ${status})` : ''} — it is expired or revoked. Next: ${v.next_step}.`
        : `${queued}: the store rejected the token${status ? ` (HTTP ${status})` : ''} — it is expired or revoked. `
          + `Check it with \`plur login --status\`, refresh the token for ${scope} in config.yaml, then run \`plur outbox --flush\`.`,
    }
  }
  const reason_code = kind === undefined ? 'unreachable' : FAILURE_POLICY[kind].reason_code
  if (v.state === 'needs_action' || reason_code !== 'unreachable') {
    return {
      reason_code,
      reason: `${queued}: ${v.reason ?? (status !== undefined ? `the store answered HTTP ${status}` : `the store's answer could not be used (${ob?.last_error ?? ''})`)}.${v.next_step ? ` Next: ${v.next_step}.` : ` ${retried}`}`,
    }
  }
  return {
    reason_code: 'unreachable',
    reason: `${queued}: the server is unreachable (${ob?.last_error ?? 'no answer'}). ${retried}`,
  }
}

export function buildEngramShape(
  plur: Plur,
  statement: string,
  scope: string,
  context: LearnContext | undefined,
  now: string,
  validity: ResolvedValidity = resolveValidity(statement, context),
  ancestorsOf: (id: string) => string[] = () => [],
  scopeSource: ScopeSource = context?.scope != null ? 'explicit' : 'default',
): Engram {
  const type = context?.type ?? 'behavioral'
  const cogLevel = (TYPE_TO_COGNITIVE[type] ?? 'remember') as CognitiveLevel
  const structured = validateLearnStructuredData(context?.structured_data, {
    extraReservedKeys: knownExtensionNames(plur.paths.root),
  })
  const memoryClass = context?.memory_class
    ?? (structured?.kind ? KIND_TO_MEMORY_CLASS[structured.kind] : undefined)
    ?? TYPE_TO_MEMORY_CLASS[type] ?? 'semantic'
  const commitment = context?.commitment ?? 'leaning'
  const readers = plur._readersOf(context)
  const pinRequested = context?.pinned === true && plur._pinDecisionFor(context.actor) === 'request'
  const shape: Engram = {
    id: '__pending__',
    version: 2,
    status: 'active',
    consolidated: false,
    type,
    scope,
    ...(context?.visibility !== undefined ? { visibility: context.visibility } : {}),
    ...(readers ? { readers } : {}),
    statement,
    rationale: context?.rationale,
    contraindications: validateContraindications(context?.contraindications),
    source: context?.source,
    domain: context?.domain,
    temporal: buildTemporal(validity, now),
    activation: {
      retrieval_strength: 0.7,
      storage_strength: 1.0,
      frequency: 0,
      last_accessed: now.slice(0, 10),
    },
    feedback_signals: { positive: 0, negative: 0, neutral: 0 },
    knowledge_type: { memory_class: memoryClass, cognitive_level: cogLevel },
    knowledge_anchors: (context?.knowledge_anchors ?? []).map(a => ({
      path: a.path,
      relevance: (a.relevance as 'primary' | 'supporting' | 'example') ?? 'supporting',
      snippet: a.snippet,
    })),
    associations: [],
    derivation_count: 1,
    tags: context?.tags ?? [],
    pack: null,
    abstract: context?.abstract ?? null,
    derived_from: context?.derived_from ?? null,
    attribution: buildAttribution(plur._withRuntimeAttribution(context), plur._configuredIdentity()),
    claim_class: context?.claim_class,
    provenance: buildProvenanceBlock(context, ancestorsOf),
    dual_coding: context?.dual_coding,
    polarity: null,
    content_hash: computeContentHash(statement),
    commitment,
    locked_at: commitment === 'locked' ? now : undefined,
    locked_reason: commitment === 'locked' ? context?.locked_reason : undefined,
    created_at: now,
    updated_at: now,
    write_count: 1,
    injection_count: 0,
    sources: [plur._buildSourceEntry(scope, context)],
    recurrence_count: 0,
    summary: autoSummary(statement, undefined),
    engram_version: 1,
    episode_ids: context?.session_episode_id ? [context.session_episode_id] : [],
    relations: ((context?.supersedes?.length ?? 0) > 0 || relatedIds(context?.related).length > 0) ? {
      broader: [], narrower: [], related: relatedIds(context?.related), conflicts: [],
      supersedes: [...(context?.supersedes ?? [])], superseded_by: [],
    } : undefined,
    pinned: context?.pinned === true && !pinRequested ? true : undefined,
    pinned_tier: pinRequested ? undefined : context?.pin_tier,
    pinned_priority: pinRequested ? undefined : context?.pinned_priority,
    measured_under: plur._validatedMeasuredUnder(context),
    verticals: validateVerticals(context?.verticals),
    epistemic: validateEpistemic(context?.epistemic),
    reconsider_when: validateReconsiderWhen(context?.reconsider_when),
  }
  setInternalMeta(shape, {
    ...(structured ?? {}),
    ...(validity.extracted
      ? { _expiry_extracted: { valid_until: validity.extracted.valid_until, phrase: validity.extracted.phrase } }
      : {}),
    _scopeSource: scopeSource,
    ...(pinRequested ? {
      pin_request: buildPinRequest(context?.actor ?? plur._defaultActor, 'learn', {
        tier: context?.pin_tier, priority: context?.pinned_priority, requested_at: now,
      }),
    } : {}),
  })
  return shape
}
