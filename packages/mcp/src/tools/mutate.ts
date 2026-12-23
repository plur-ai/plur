import {
  PinDeniedError, scanForTensions, type Engram, type Plur, type TensionStatus,
} from '@plur-ai/core'

function resolveStoreArg(args: { store?: string; scope?: string }, call: string): string | undefined {
  if (args.store !== undefined && args.scope !== undefined && args.store !== args.scope) {
    throw new TypeError(`${call}: store and scope name two different stores. Pass store only.`)
  }
  return args.store ?? args.scope
}
import { llmFromEnv } from '@plur-ai/gateway/harness'
import { defineTool, type RegisteredToolDefinition } from './define.js'
import { HINTS_INPUT, llmEndpointProps } from './schemas.js'
import {
  hintsOf, makeAgentLlm, pinDeniedReply, pinRequestReply, refuseModelInRemoteOnly,
} from './shared-helpers.js'

type FeedbackSignal = 'positive' | 'negative' | 'neutral'

interface FeedbackBatchItem {
  id: string
  signal: FeedbackSignal
  store?: string
  scope?: string
  injection_id?: string
}

interface FeedbackArgs {
  id?: string
  signal?: FeedbackSignal
  store?: string
  scope?: string
  payload?: unknown
  hints?: Record<string, unknown>
  injection_id?: string
  signals?: FeedbackBatchItem[]
}

interface PinArgs {
  id?: string
  pinned?: boolean
  list?: boolean
  scope?: string
}

interface ForgetArgs {
  id?: string
  search?: string
  matching?: string
  confirm_ids?: string[]
  reason?: string
  scope?: string
  store?: string
}

interface PromoteArgs {
  id?: string
  ids?: string[]
}

interface RescopeArgs {
  id?: string
  ids?: string[]
  target_scope: string
  keep_local?: boolean
  dry_run?: boolean
  include_private?: boolean
}

interface TensionsArgs {
  scope?: string
  domain?: string
  scan?: boolean
  persist?: boolean
  action?: 'confirm' | 'dismiss' | 'resolve'
  id?: string
  winner?: string
  status?: TensionStatus | 'all'
  llm_base_url?: string
  llm_api_key?: string
  llm_model?: string
  min_confidence?: number
  max_pairs?: number
  batch_size?: number
  temporal_discount?: boolean
}

async function handleTensionAction(args: TensionsArgs, plur: Plur): Promise<Record<string, unknown>> {
  const id = args.id
  if (!id) throw new Error(`action:"${args.action}" requires id (tension record id, e.g. T-2026-0703-001)`)
  if (args.action === 'confirm') {
    const [record] = await plur.tensionsForDisplay([plur.confirmTension(id)])
    return { record, message: `Tension ${id} confirmed as a real conflict. Resolve it with action:"resolve" + winner:<engram_id>.` }
  }
  if (args.action === 'dismiss') {
    const [record] = await plur.tensionsForDisplay([plur.dismissTension(id)])
    return { record, message: `Tension ${id} dismissed — the pair is suppressed from future scans.` }
  }
  if (args.action === 'resolve') {
    const winner = args.winner
    if (!winner) throw new Error('action:"resolve" requires winner (the engram id to keep)')
    const { record: resolved, retired_id } = await plur.resolveTension(id, winner, { ownerConfirmed: false })
    const [record] = await plur.tensionsForDisplay([resolved])
    return { record, retired: retired_id, message: `Tension ${id} resolved: ${winner} wins, ${retired_id} retired.` }
  }
  throw new Error(`Unknown action: ${String(args.action)}. Use confirm, dismiss, or resolve.`)
}

async function handleTensionScan(args: TensionsArgs, engrams: Engram[], plur: Plur): Promise<Record<string, unknown>> {
  refuseModelInRemoteOnly(plur, 'plur_tensions scan')
  const llm = args.llm_base_url && args.llm_api_key
    ? makeAgentLlm(plur, args.llm_base_url, args.llm_api_key, args.llm_model)
    : llmFromEnv()

  if (!llm) {
    return {
      error: 'scan mode requires an LLM. Set OPENAI_API_KEY or OPENROUTER_API_KEY, or pass llm_base_url + llm_api_key.',
      tensions: [],
      count: 0,
    }
  }

  const tensionsConfig = plur.getTensionsConfig()
  const persist = args.persist !== false
  const result = await scanForTensions(engrams, llm, {
    min_confidence: args.min_confidence,
    max_pairs: args.max_pairs,
    batch_size: args.batch_size,
    temporal_domains: tensionsConfig.temporal_domains,
    snapshot_pairs: tensionsConfig.snapshot_pairs,
    measured_under_pairs: tensionsConfig.measured_under_pairs,
    temporal_discount: args.temporal_discount ?? tensionsConfig.temporal_discount,
    ...(persist ? { exclude_pairs: new Set(plur.suppressedTensionPairKeys()) } : {}),
  })
  const persisted = persist && result.tensions.length > 0
    ? await plur.recordTensions(result.tensions)
    : undefined

  return {
    pairs_checked: result.pairs_checked,
    // Pairs skipped by policy during a tension scan are always reported, never dropped silently.
    skipped: result.skipped,
    count: result.new_tensions,
    ...(persisted ? { persisted_new: persisted.new_count } : {}),
    tensions: result.tensions.map((t, i) => ({
      ...(persisted ? { tension_id: persisted.records[i].id, category: persisted.records[i].category, status: persisted.records[i].status } : {}),
      engram_a: { id: t.id_a, statement: t.statement_a },
      engram_b: { id: t.id_b, statement: t.statement_b },
      confidence: t.confidence,
      reason: t.reason,
      ...(t.days_apart !== undefined ? { days_apart: t.days_apart } : {}),
      ...(t.raw_confidence !== undefined ? { raw_confidence: t.raw_confidence } : {}),
    })),
    ...(persisted && persisted.new_count > 0
      ? { next_steps: 'Review each tension: action:"confirm" (real), action:"dismiss" (false positive), or action:"resolve" + winner:<engram_id> (retire the loser).' }
      : {}),
  }
}

async function handleTensionList(args: TensionsArgs, engrams: Engram[], plur: Plur): Promise<Record<string, unknown>> {
  const statusArg = args.status
  const records = await plur.tensionsForDisplay(statusArg === 'all'
    ? plur.listTensions()
    : plur.listTensions({ status: statusArg ? [statusArg] : ['detected', 'confirmed'] }))

  const legacy: Array<{
    engram_a: { id: string; statement: string; type: string }
    engram_b: { id: string; statement: string; type: string }
    detected_at: string
  }> = []
  const seen = new Set<string>()
  for (const engram of engrams) {
    if (!engram.relations?.conflicts?.length) continue
    for (const conflictId of engram.relations.conflicts) {
      const pairKey = [engram.id, conflictId].sort().join(':')
      if (seen.has(pairKey)) continue
      seen.add(pairKey)
      const other = engrams.find(e => e.id === conflictId)
      if (!other) continue
      legacy.push({
        engram_a: { id: engram.id, statement: engram.statement, type: engram.type },
        engram_b: { id: other.id, statement: other.statement, type: other.type },
        detected_at: engram.activation.last_accessed,
      })
    }
  }

  return {
    tensions: records,
    count: records.length,
    ...(legacy.length > 0 ? {
      legacy_conflicts: legacy,
      purge_hint: 'legacy_conflicts are unvalidated relations.conflicts refs (importer heuristics or older residue) — run scan:true to judge them, or plur_tensions_purge to clear them.',
    } : {}),
    ...(records.length === 0 && legacy.length === 0
      ? { hint: 'No persisted tensions. Run scan:true to detect contradictions.' }
      : {}),
  }
}

const MUTATE_TOOLS: RegisteredToolDefinition[] = [
  defineTool<FeedbackArgs>({
    name: 'plur_feedback',
    folderGated: true,
    cursorCore: true,
    description: 'Rate an engram\'s usefulness — trains injection relevance over time. Supports single or batch mode.',
    annotations: { title: 'Feedback', destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Engram ID (single mode)' },
        signal: {
          type: 'string',
          enum: ['positive', 'negative', 'neutral'],
          description: 'Feedback signal (single mode)',
        },
        store: {
          type: 'string',
          description: 'Which store holds it: "primary" for the local store, or a remote scope like "group:plur/plur-ai/engineering". Required when the same engram ID exists in multiple stores. In batch mode, for every signal without its own.',
        },
        scope: { type: 'string', description: 'Older name for store.' },
        payload: { description: 'What else is known about the outcome, for installed extensions: any JSON up to 8 KB (single mode).' },
        hints: HINTS_INPUT,
        injection_id: { type: 'string', description: 'The injection_id of the plur_recall or plur_inject reply this rating is about (optional; in batch mode, for every signal without its own).' },
        signals: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Engram ID' },
              signal: { type: 'string', enum: ['positive', 'negative', 'neutral'] },
              store: { type: 'string', description: 'Which store holds it (optional).' },
              scope: { type: 'string', description: 'Older name for store.' },
              injection_id: { type: 'string', description: 'The injection this rating is about (optional).' },
            },
            required: ['id', 'signal'],
          },
          description: 'Batch feedback signals',
        },
      },
    },
    handler: async (args, plur) => {
      if (args.signals && Array.isArray(args.signals)) {
        const results: Array<{ id: string; signal: string; success: boolean; error?: string }> = []
        const summary = { positive: 0, negative: 0, neutral: 0 }
        for (const { id, signal, injection_id = args.injection_id, ...own } of args.signals) {
          try {
            const store = resolveStoreArg(own, 'plur_feedback') ?? resolveStoreArg(args, 'plur_feedback')
            await plur.feedback(id, signal, { ...(store !== undefined ? { store } : {}), ...(injection_id ? { injectionId: injection_id } : {}) })
            results.push({ id, signal, success: true })
            summary[signal]++
          } catch (err: unknown) {
            results.push({ id, signal, success: false, error: (err as Error).message })
          }
        }
        return { mode: 'batch', results, summary }
      }
      try {
        const { warnings } = await plur.feedback(args.id ?? '', args.signal ?? 'neutral',
          { store: resolveStoreArg(args, 'plur_feedback'), ...(args.injection_id ? { injectionId: args.injection_id } : {}), ...(args.payload !== undefined ? { payload: args.payload } : {}), ...hintsOf(args) })
        return { success: true, id: args.id, signal: args.signal, ...(warnings.length > 0 ? { warnings } : {}) }
      } catch (err: unknown) {
        if ((err as Error).message?.includes('readonly store')) {
          return { success: false, id: args.id, signal: args.signal, note: 'Engram is in a readonly store. Feedback noted for this session but not persisted.' }
        }
        throw err
      }
    },
  }),

  defineTool<PinArgs>({
    name: 'plur_pin',
    folderGated: true,
    cursorCore: false,
    description: 'Toggle the always-load (pinned) flag on an engram. Pinned engrams bypass the keyword-relevance gate and load on every session regardless of overlap with the task. Use sparingly — meta-rules, safety conventions, core operating principles; a fact you need only sometimes should be recalled, not pinned. The pinned set has a QUOTA (injection_budget × injection.pinned_ratio): "always-load" only means anything if the set fits, so a pin that would exceed it is REFUSED with the current usage and unpin suggestions rather than silently dropping something already pinned. Resolve it by unpinning something or raising the limit — the choice is the user\'s, so surface it rather than picking one. Pass {id, pinned:true} to pin, {id, pinned:false} to unpin, {list:true} to list the set with its quota usage.',
    annotations: { title: 'Pin', destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Engram ID to pin or unpin' },
        pinned: { type: 'boolean', description: 'Target value (default true)' },
        list: { type: 'boolean', description: 'If true, just return the current set of pinned engrams (no mutation)' },
        scope: { type: 'string', description: 'Which store holds it. Ids are minted per store, so one bare id can name a local engram and an unrelated remote one; such an id is refused. Pass "primary" for the local engram, or a remote store\'s scope (or the namespaced ENG-XXX-… id from recall) for the remote one.' },
      },
    },
    handler: async (args, plur) => {
      if (args.list === true) {
        const pinned = await plur.listPinned()
        const q = await plur.pinnedQuota()
        return {
          count: pinned.length,
          quota: { tokens: q.quota, used: q.used, free: q.free, over: q.over },
          ...(q.over ? { warning: `Pinned engrams use ${q.used} tokens against a ${q.quota}-token quota. The overflow is dropped at injection time, so some pinned engrams are NOT being loaded. Unpin some, or raise injection_budget / injection.pinned_ratio.` } : {}),
          pinned: pinned.map(e => ({ id: e.id, statement: e.statement, scope: e.scope, domain: e.domain })),
        }
      }
      if (!args.id) throw new Error('Provide id (or list:true to list pinned)')
      const target = args.pinned ?? true
      const pinPolicy = target === true ? plur.pinPolicyFor('agent') : 'allow'
      if (pinPolicy === 'deny') return pinDeniedReply(new PinDeniedError(args.id, 'pin'))

      if (target === true && pinPolicy === 'allow') {
        const q = await plur.pinnedQuota(args.id, args.scope ? { scope: args.scope } : undefined)
        if (q.candidate && !q.candidate.fits) {
          const deficit = q.candidate.would_be - q.quota
          // Take entries until the deficit is covered, so suggested unpins always free enough room.
          const covering: typeof q.entries = []
          let freed = 0
          for (const e of q.entries) {
            if (freed >= deficit) break
            covering.push(e)
            freed += e.cost
          }
          const suggestions = covering
            .slice(0, 5)
            .map(e => ({ id: e.id, frees: e.cost, net_feedback: e.net_feedback, last_accessed: e.last_accessed, statement: e.statement.slice(0, 100) }))
          return {
            success: false,
            error: 'pinned_quota_exceeded',
            quota: q.quota,
            used: q.used,
            this_engram_cost: q.candidate.cost,
            would_be: q.candidate.would_be,
            over_by: deficit,
            unpin_candidates: suggestions,
            unpins_needed: covering.length,
            note: `Pinned engrams are always-load, so the set cannot exceed its share of the injection budget — over-committing means silently dropping something already pinned. `
              + (covering.length > suggestions.length
                ? `At least ${covering.length} unpins are needed to fit this one; the ${suggestions.length} largest are listed. `
                : `Unpin ${covering.length === 1 ? 'the suggestion' : 'the suggestions'} below to fit this one. `)
              + 'Or raise `injection_budget` / `injection.pinned_ratio` in ~/.plur/config.yaml. Candidates are ordered by what they free, NOT by importance: feedback covers ~4% of engrams so it cannot rank them, and a ranking that looks authoritative would put a thumb on a decision only the user can make.',
          }
        }
      }
      let updated
      try {
        updated = await plur.setPinnedAsync(args.id, target, { ...(args.scope ? { scope: args.scope } : {}), actor: 'agent' })
      } catch (err) {
        if (err instanceof PinDeniedError) return pinDeniedReply(err)
        throw err
      }
      if (!updated) throw new Error(`Engram not found: ${args.id}`)
      return {
        id: updated.id,
        ...(updated.status !== 'active' && updated.status !== undefined ? { status: updated.status } : plur.mayRead(updated) ? { statement: updated.statement } : {}),
        pinned: updated.pinned === true,
        ...(target === true ? pinRequestReply(updated) : {}),
      }
    },
  }),

  defineTool<ForgetArgs>({
    name: 'plur_forget',
    folderGated: true,
    cursorCore: true,
    description: 'Use this to retire one engram you name by id or search term — not plur_tensions, which retires the losing side of a recorded contradiction, and not plur_tensions_purge, which only clears conflict markers. The engram is marked no longer active; its history is kept. To delete a THING the user names (a phone number, a code) wherever it was saved, pass `matching`: the first call only lists what carries it. Show the user that list, then call again with `confirm_ids`. From then on a save that contains the value is refused on this machine. A common word, a short number or more than 10 matches is the user\'s to confirm, in a terminal. Only a fingerprint of it is kept, and only the user can lift that, in a terminal.',
    annotations: { title: 'Forget', destructiveHint: true, idempotentHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Exact engram ID to retire' },
        search: { type: 'string', description: 'Search term to find engram to retire' },
        matching: { type: 'string', description: 'A value to forget wherever it appears, e.g. "555-0123". Give the value itself, not a description of it. Without confirm_ids nothing is changed.' },
        confirm_ids: { type: 'array', items: { type: 'string' }, description: 'With `matching`: the listed ids the user confirmed.' },
        reason: {
          type: 'string',
          description: 'Why this is being retired. Recorded in the history log and on the engram. Say what changed, not just that something did.',
        },
        scope: { type: 'string', description: 'Older name for store.' },
        store: { type: 'string', description: 'Which store holds it. Ids are minted per store, so one id can name several unrelated engrams. Pass "primary" to stay on disk — the local primary store and any local secondary stores, never a remote — or a remote scope (e.g. "group:plur/plur-ai/engineering") to target that server. A scope matching no configured store is rejected, not guessed at. Omit it and an id resolving in two places is refused.' },
      },
    },
    handler: async (args, plur) => {
      if (args.matching !== undefined) {
        const ids = args.confirm_ids
        const result = await plur.forgetMatching(args.matching, ids ? { ids } : undefined)
        if (!ids) {
          return {
            dry_run: true, matches: result.matches, count: result.matches.length,
            message: `Nothing was changed. ${result.effect} Tell the user both, show them these memories ("near" ones may be other facts), and call again with the confirm_ids they chose.`,
          }
        }
        return { success: result.failed.length === 0, forgotten: result.forgotten, ...(result.failed.length > 0 ? { failed: result.failed } : {}), suppression: result.suppression, message: result.effect }
      }
      if (args.id) {
        const scope = resolveStoreArg(args, 'plur_forget')
        const engram = scope ? undefined : await plur.rowForChange(args.id)
        if (engram) {
          if (engram.status === 'retired') return { success: false, error: `Already retired: ${args.id}` }
          // Explicit forget always retires the memory completely; an ambiguous unqualified id is refused.
          const { warnings } = await plur.forget(args.id, args.reason, { force: true })
          return { success: true, retired: { id: engram.id, ...(plur.mayRead(engram) ? { statement: engram.statement } : {}) }, ...(warnings.length > 0 ? { warnings } : {}) }
        }
        const { warnings } = await plur.forget(args.id, args.reason, { force: true, ...(scope ? { store: scope } : {}) })
        return { success: true, retired: { id: args.id, ...(scope ? { scope } : {}) }, ...(warnings.length > 0 ? { warnings } : {}) }
      }
      if (args.search) {
        // Local retirement targets only; never sends the search phrase to remote hosts.
        const matches = await plur.findForChange(args.search, { limit: 100 })
        if (matches.length === 0) return { success: false, error: `No active engrams matching "${args.search}"` }
        if (matches.length === 1) {
          const { warnings } = await plur.forget(matches[0].id, args.reason, { force: true })
          return { success: true, retired: { id: matches[0].id, statement: matches[0].statement }, ...(warnings.length > 0 ? { warnings } : {}) }
        }
        return {
          success: false,
          matches: matches.slice(0, 20).map(e => ({ id: e.id, statement: e.statement })),
          total: matches.length,
          error: `${matches.length} matches. Specify exact ID.`,
        }
      }
      throw new Error('Provide either id, search or matching parameter')
    },
  }),

  defineTool<PromoteArgs>({
    name: 'plur_promote',
    folderGated: true,
    cursorCore: false,
    description: 'Activate candidate engrams so they appear in injection results. Status change only — it does NOT move an engram to another scope; to promote an engram into a team/shared scope use plur_rescope.',
    annotations: { title: 'Promote', destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Single engram ID to promote' },
        ids: { type: 'array', items: { type: 'string' }, description: 'Multiple engram IDs to promote' },
      },
    },
    handler: async (args, plur) => {
      const targetIds = args.ids ?? (args.id ? [args.id] : [])
      if (targetIds.length === 0) throw new Error('Provide id or ids')

      const promoted: Array<{ id: string; statement?: string }> = []
      const errors: Array<{ id: string; error: string }> = []

      for (const id of targetIds) {
        const engram = await plur.rowForChange(id)
        if (!engram) { errors.push({ id, error: 'Not found' }); continue }
        if (engram.status === 'active') { errors.push({ id, error: 'Already active' }); continue }
        if (engram.status === 'retired') { errors.push({ id, error: 'Cannot promote retired' }); continue }

        engram.status = 'active'
        engram.activation.retrieval_strength = 0.7
        engram.activation.storage_strength = 1.0
        engram.activation.last_accessed = new Date().toISOString().split('T')[0]
        const written = await plur.updateEngram(engram, { actor: 'agent' })
        if (!written) {
          errors.push({ id, error: 'Not persisted — the engram may have been removed or its store is read-only' })
          continue
        }
        promoted.push({ id, ...(plur.mayRead(engram) ? { statement: engram.statement } : {}) })
      }

      return { promoted, errors, success: errors.length === 0 }
    },
  }),

  defineTool<RescopeArgs>({
    name: 'plur_rescope',
    folderGated: true,
    cursorCore: false,
    description: 'Move existing engram(s) to a different scope — e.g. promote a personal/local engram into a team scope so it reaches the shared store. Bypasses the content-hash dedup that makes a plur_learn re-emit a silent no-op: rescope matches by id and moves the engram. Remote targets (a configured writable store scope): a copy is pushed via the routed write path (the server assigns the id, provenance is kept in the copy\'s source field) and the local original is soft-retired with a superseded_by link — set keep_local:true to keep it active. Local targets (local, global, project:*): the scope is rewritten in place, preserving id and activation. The target must be local/global/project:* or a scope with a configured writable store — anything else fails early (typo protection). Content is re-scanned for secrets/sensitive material before any shared/remote target and a hit blocks the move. A memory whose stored visibility is "private" is NOT sent to a remote target: the move is refused (dry_run says so too) unless include_private:true is passed, which is the user\'s decision. Batch via ids; dry_run:true previews every decision without mutating anything. NOT candidate activation — that is plur_promote.',
    // Moving a memory always leaves a copy, so it is not destructive and stays behind plur_admin.
    annotations: { title: 'Rescope', destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Single engram ID to move' },
        ids: { type: 'array', items: { type: 'string' }, description: 'Multiple engram IDs to move to the same target scope (batch)' },
        target_scope: { type: 'string', description: 'Destination scope: local, global, project:<name>, or a scope with a configured writable store (e.g. group:org/team)' },
        keep_local: { type: 'boolean', description: 'Remote targets only: keep the local original active after the push (default false — it is retired with a superseded_by link so it stops injecting)' },
        dry_run: { type: 'boolean', description: 'Preview the per-engram outcome without mutating anything, local or remote' },
        include_private: { type: 'boolean', description: 'Remote targets only: also send a memory whose stored visibility is "private" (default false — such a move is refused, because the memory is marked private or was saved before visibility stopped being defaulted, and PLUR cannot tell which). Set true only when the user has said this memory may be shared with that team — it is their decision, not yours.' },
      },
      required: ['target_scope'],
    },
    handler: async (args, plur) => {
      const targetIds = args.ids ?? (args.id ? [args.id] : [])
      if (targetIds.length === 0) throw new Error('Provide id or ids')
      const { results, success } = await plur.rescope(targetIds, args.target_scope, {
        keep_local: args.keep_local,
        dry_run: args.dry_run,
        include_private: args.include_private === true,
      })
      return {
        results,
        success,
        ...(args.dry_run === true ? { dry_run: true, note: 'Dry run — nothing was changed.' } : {}),
      }
    },
  }),

  defineTool<TensionsArgs>({
    name: 'plur_tensions',
    folderGated: true,
    cursorCore: true,
    description: 'Use this to find and settle contradictions between pairs of engrams (list, scan, confirm, dismiss, or resolve by retiring the losing engram) — not plur_forget, which retires one engram you name, and not plur_tensions_purge, which bulk-clears legacy conflict markers and retires nothing. Tension lifecycle. Default: list persisted tension records (unresolved first). scan:true runs an LLM contradiction scan, persists NEW detections as records, and skips already-recorded pairs. Lifecycle actions: action:"confirm" (real conflict), action:"dismiss" (false positive — pair suppressed from future scans), action:"resolve" + winner:<engram_id> (loser engram retired). Scan requires OPENAI_API_KEY or OPENROUTER_API_KEY env var, or explicit llm_base_url + llm_api_key args.',
    annotations: { title: 'Tensions', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', description: 'Filter by scope' },
        domain: { type: 'string', description: 'Filter by domain prefix' },
        scan: { type: 'boolean', description: 'Run an active contradiction scan using an LLM judge. New detections are persisted as tension records; recorded pairs (any status) are skipped. Requires OPENAI_API_KEY or OPENROUTER_API_KEY env var, or explicit llm_base_url + llm_api_key args.' },
        persist: { type: 'boolean', description: 'Persist scan detections as tension records (default true). Set false for a dry-run scan that also ignores the recorded-pair suppress list.' },
        action: { type: 'string', enum: ['confirm', 'dismiss', 'resolve'], description: 'Lifecycle action on a persisted tension record (requires id). confirm: mark real. dismiss: false positive, suppress the pair. resolve: pick winner (requires winner), the losing engram is retired.' },
        id: { type: 'string', description: 'Tension record id (T-YYYY-MMDD-NNN) for action mode' },
        winner: { type: 'string', description: 'Engram id that wins the tension (action:"resolve" only). The other engram is retired.' },
        status: { type: 'string', enum: ['detected', 'confirmed', 'dismissed', 'resolved', 'all'], description: 'List-mode status filter. Default: unresolved records (detected + confirmed).' },
        ...llmEndpointProps({
          baseUrl: 'OpenAI-compatible API base URL for scan mode (e.g. https://api.openai.com/v1)',
          apiKey: 'API key for the LLM (scan mode)',
          model: 'Model name for scan mode (default: gpt-4o-mini)',
        }),
        min_confidence: { type: 'number', description: 'Minimum confidence threshold for scan mode (0–1, default: 0.7)' },
        max_pairs: { type: 'number', description: 'Maximum candidate pairs to evaluate in scan mode (default: 50)' },
        batch_size: { type: 'number', description: 'Pairs judged per LLM call in scan mode (default: 5). Set to 1 for sequential single-pair judging.' },
        temporal_discount: { type: 'boolean', description: 'Multiply judge confidence by a days-apart ladder (same day x1.0 ... 15+ days x0.3) in scan mode. Overrides the config default (tensions.temporal_discount, off by default). The judge prompt already carries recorded dates; enable this only when date-aware judging alone leaves too many temporal-evolution false positives.' },
      },
    },
    handler: async (args, plur) => {
      if (args.action) return handleTensionAction(args, plur)
      const engrams = await plur.list({
        include_replaced: false,
        scope: args.scope,
        domain: args.domain,
      })
      return args.scan ? handleTensionScan(args, engrams, plur) : handleTensionList(args, engrams, plur)
    },
  }),

  defineTool({
    name: 'plur_tensions_purge',
    folderGated: true,
    cursorCore: true,
    description: 'Use this only to bulk-clear the conflict markers left by the legacy tension detector: it strips every conflict relation from local engrams and retires no engram — not plur_tensions, which works on individual contradiction records, and not plur_forget, which retires an engram. Removes accumulated false positives from the legacy tension-detection system.',
    annotations: { title: 'Purge Tensions', destructiveHint: true, idempotentHint: true },
    inputSchema: { type: 'object', properties: {} },
    handler: async (_args, plur) => {
      const result = await plur.purgeTensions()
      return {
        purged_conflict_refs: result.purged_count,
        engrams_modified: result.engrams_modified,
        message: `Purged ${result.purged_count} conflict references from ${result.engrams_modified} engrams.`,
      }
    },
  }),
]

export function mutateTools(): RegisteredToolDefinition[] {
  return MUTATE_TOOLS
}
