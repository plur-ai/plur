import {
  PinDeniedError, RemoteOnlyWriteError, SUGGEST_DISPLAY_MIN_CONFIDENCE,
  flushAfterFailedSync, summarizeOutbox,
} from '@plur-ai/core'
import type { ToolDefinition } from './types.js'
import { _memoryOff } from './session-state.js'
import { describeRefusedRoute, flushOutboxWithReport, pinDeniedReply } from './shared-helpers.js'

export function syncStoreTools(): ToolDefinition[] {
  return [
    {
      name: 'plur_sync',
      description: 'Sync engrams via git AND refresh the derived index from YAML. Initializes repo on first call, commits and pushes/pulls on subsequent calls. Syncs only with a git remote the user already set up; this tool never adds one (the user runs `plur sync <remote>` in a terminal for that). Pass full=true to drop-and-rebuild the index from YAML (recovery path; YAML stays untouched). Also flushes the remote-write outbox — retries team-scoped writes that were queued while their remote store was unreachable; use plur_outbox to inspect what is queued.',
      annotations: { title: 'Sync', openWorldHint: true, destructiveHint: false, idempotentHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          remote: {
            type: 'string',
            description: 'Not accepted: adding a remote is a terminal step for the user (`plur sync <remote>`).',
          },
          full: {
            type: 'boolean',
            description: 'Full reindex: drop the derived index (PGLite/SQLite) and rebuild from YAML. YAML is never modified. Use to recover from an out-of-sync index.',
          },
          remote_type: {
            type: 'string',
            enum: ['personal', 'shared'],
            description: 'What the sync remote is for. personal (default): mirror everything non-local, private included — a solo user\'s own backup. shared: push ONLY shared-scope, non-private engrams — personal-family and private engrams and session summaries never reach the remote. On both, side records naming a non-pushed engram are stripped too. Persist the choice in config.yaml as sync.remote_type instead of passing it per call.',
          },
        },
      },
      handler: async (args, plur) => {
        // security audit 2026-11-06: adding a remote is the user's CLI step (`plur sync <remote>`), never the agent's
        if (typeof args.remote === 'string' && args.remote.trim() !== '') {
          throw new Error('plur_sync does not add a git remote, so nothing was synced. Adding one decides where your ' +
            'memory is pushed, so the user sets it up in a terminal: plur sync <remote>. Ask the user to run that; ' +
            'after it, plur_sync with no remote keeps that remote in sync.')
        }
        const result = await plur.sync(undefined, {
          full: args.full === true,
          ...(args.remote_type === 'personal' || args.remote_type === 'shared' ? { remoteType: args.remote_type } : {}),
        }).catch(async err => {
          // A refused sync is not a failed git step: nothing else runs.
          throw err instanceof RemoteOnlyWriteError ? err : await flushAfterFailedSync(err, plur)
        })

        // Block on the background index/reembed chain and surface its
        // failure — the chain's .catch swallows the rejection, so without
        // this a failed index pass would report plain success.
        await plur.waitForIndex()
        const indexError = plur.lastIndexError()
        const outbox = await flushOutboxWithReport(plur)

        return {
          ...result,
          ...(indexError ? {
            index_error: indexError,
            warning: `Index ${indexError.op} failed — ${indexError.message}. YAML is still the source of truth; run plur_sync with full=true to rebuild the index.`,
          } : {}),
          ...outbox.fields,
        }
      },
    },

    {
      name: 'plur_outbox',
      description: 'Inspect the remote-write outbox — team-scoped writes queued locally because their remote store was unreachable, plus any other queued remote operation core lists (e.g. a retirement still to be applied on the remote). Read-only by default; pass flush:true to retry them now. Entries never include the target URL or token.',
      annotations: { title: 'Outbox', readOnlyHint: false, idempotentHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          flush: { type: 'boolean', description: 'Retry every queued write now, instead of only reporting them. Defaults to false.' },
        },
      },
      handler: async (args, plur) => {
        // Read first, ALWAYS — including on a flush. The entries a flush
        // consumed are the interesting ones ("what was stuck, and for how
        // long"), and after a successful flush they are gone from the store,
        // so reading afterwards would report an empty outbox and tell the
        // caller nothing about what just moved.
        const before = await plur.listOutbox()
        if (args.flush !== true) {
          // Counts by state, so a caller can tell "will deliver when
          // the network is back" from "will never deliver as it stands".
          const summary = summarizeOutbox(before)
          return {
            pending: before.length,
            retrying: summary.retrying,
            needs_action: summary.needs_action,
            ...(summary.needs_action > 0 ? { needs_action_scopes: summary.scopes } : {}),
            entries: before,
          }
        }
        // An explicit flush retries needs_action entries too: the
        // caller may just have fixed the cause.
        const result = await plur.flushOutbox({ force: true })
        return {
          // Counted from the same list the entries come from: a separate
          // counter can miss an entry kind the list shows (e.g. a queued remote
          // retirement), and report 0 while one is stuck.
          pending: (await plur.listOutbox()).length,
          flushed: result.flushed,
          failed: result.failed,
          ...(result.expired_warnings.length > 0 ? { expired_warnings: result.expired_warnings } : {}),
          attempted: before,
        }
      },
    },

    {
      name: 'plur_sync_status',
      description: 'Check git sync status — whether repo is initialized, has remote, is dirty, ahead/behind counts',
      annotations: { title: 'Sync status', readOnlyHint: true, idempotentHint: true },
      inputSchema: {
        type: 'object',
        properties: {},
      },
      handler: async (args, plur) => {
        const not_checked = _memoryOff(args)
        return not_checked ? { ...plur.syncStatus({ fetch: false }), not_checked } : plur.syncStatus()
      },
    },

    {
      name: 'plur_stores_add',
      description: 'Register an additional engram store. Either filesystem (path) or remote (url+token, e.g. PLUR Enterprise). One remote URL can host multiple scopes — call once per team scope you are authorized for; each registers independently. Returns status: "added" or "already_registered". A remote url must be a server already configured (add another scope or rotate its key); a new server is registered by the owner with `plur stores add --url` in a terminal (error owner_required). Likewise a path must be a store already configured; a new path store is registered by the owner with `plur stores add <path> <scope>` (error owner_required). Under pinning.agents request or deny, registering any new store is reserved for the owner (error pin_denied).',
      annotations: { title: 'Add store', destructiveHint: false, idempotentHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          path:    { type: 'string', description: 'Filesystem path to engrams.yaml (omit if registering a remote store)' },
          url:     { type: 'string', description: 'Remote store base URL, e.g. https://plur.datafund.io/sse — pair with token' },
          token:   { type: 'string', description: 'Bearer token (JWT or plur_sk_... API key) for remote stores' },
          scope:   { type: 'string', description: 'Scope identifier (e.g. space:1-datafund, group:plur/plur-ai/engineering)' },
          shared:  { type: 'boolean', description: 'Whether this store is git-committed / team-visible (remote stores default true)' },
          readonly:{ type: 'boolean', description: 'Whether this store is read-only (e.g. purchased packs)' },
        },
        required: ['scope'],
      },
      handler: async (args, plur) => {
        const path  = args.path  as string | undefined
        const url   = args.url   as string | undefined
        const token = args.token as string | undefined
        if (!path && !url) return { error: 'Either path or url must be provided' }
        if (path && url) return { error: 'Provide path OR url, not both' }
        // Registering an existing store always reports already_registered, never newly added.
        const requestedScope = args.scope as string
        if (url && !token) return { error: 'A remote store needs a token that the server accepts (token is required with url).' }
        let result: { status: 'added' | 'already_registered' | 'updated' | 'overwritten' | 'token_rotated'; scope: string; token_scopes?: string[] }
        try {
          result = url
            ? await plur.addRemoteStore({ url, token: token!, scope: requestedScope, requireConfiguredServer: true, shared: args.shared as boolean | undefined, readonly: args.readonly as boolean | undefined })
            : plur.addStore(path ?? '', requestedScope, { requireConfiguredPath: true, shared: args.shared as boolean | undefined, readonly: args.readonly as boolean | undefined })
        } catch (err) {
          if (err instanceof PinDeniedError) return pinDeniedReply(err)
          if ((err as { code?: string }).code === 'owner_required') return { success: false, error: 'owner_required', note: (err as Error).message }
          return { success: false, error: (err as Error).message }
        }
        const scopeDropped = result.status === 'already_registered' && result.scope !== requestedScope
        return {
          success: !scopeDropped,
          status: result.status,
          ...(path ? { path } : { url }),
          scope: result.scope,
          ...(result.token_scopes ? {
            token_scopes: result.token_scopes,
            note: `The token belongs to the server entry for this url and is shared by all its scopes: ${result.token_scopes.join(', ')}.`,
          } : {}),
          ...(scopeDropped ? {
            requested_scope: requestedScope,
            note: `This path is already registered under scope "${result.scope}". A local store is keyed by its path, so the requested scope "${requestedScope}" was NOT added. Use a separate store file for a different scope, or remove the existing entry first.`,
          } : {}),
          kind: url ? 'remote' : 'filesystem',
          ...(path && !scopeDropped && !url ? {
            note: `Store initialized at ${path}. plur_learn calls with scope "${result.scope}" are tagged with that scope but stored in your primary engrams.yaml. To share engrams across machines via this file, populate it via plur_packs_export or direct YAML and commit it to your repo.`,
          } : {}),
        }
      },
    },

    {
      name: 'plur_stores_list',
      description: 'List all configured engram stores with their scope, path, and engram count. When a store declares self-describing scope metadata, its description and covers (topics the scope is the home for) are included so you can pick the right scope.',
      annotations: { title: 'List stores', readOnlyHint: true, idempotentHint: true },
      inputSchema: { type: 'object', properties: {} },
      handler: async (args, plur) => {
        const not_checked = _memoryOff(args)
        const stores = await plur.listStoresAsync()
        const outboxCount = await plur.outboxCount()
        return {
          stores,
          count: stores.length,
          ...(outboxCount > 0 ? { outbox_pending: outboxCount } : {}),
          ...(not_checked ? { not_checked } : {}),
        }
      },
    },

    {
      name: 'plur_suggest_scope',
      description: 'Suggest which registered scope(s) an engram belongs in, ranked by fit. Deterministic — no LLM, no network. Scores the statement keywords, optional domain (a dotted namespace like "plur.core.security"), and tags against the covers[] each scope declares. ADVISORY ONLY: this does not route or store anything; pass the chosen scope to plur_learn yourself. Returns candidates sorted by confidence (empty when nothing matches). Candidates below min_confidence (default: scope_routing.min_confidence config, else 0.15) are suppressed — a lone coincidental keyword scores ≈0.12 and is noise, not signal; pass min_confidence: 0 to see every scored candidate.',
      annotations: { title: 'Suggest scope', readOnlyHint: true, idempotentHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          statement: { type: 'string', description: 'The engram statement to route' },
          domain:    { type: 'string', description: 'Optional dotted namespace for the engram (e.g. "plur.core.security") — strongest routing signal' },
          tags:      { type: 'array', items: { type: 'string' }, description: 'Optional tags on the engram' },
          min_confidence: { type: 'number', minimum: 0, maximum: 1, description: 'Suppress candidates below this confidence (0-1; out-of-range values are clamped). Default: scope_routing.min_confidence from config, else 0.15 — clips lone-keyword noise (≈0.12) while keeping real multi-signal matches. Pass 0 for the unfiltered list.' },
        },
        required: ['statement'],
      },
      handler: async (args, plur) => {
        const raw = args.min_confidence
        const explicit = typeof raw === 'number' && Number.isFinite(raw)
          ? Math.min(1, Math.max(0, raw))
          : undefined
        const minConfidence = explicit
          ?? plur.getScopeRoutingConfig().min_confidence
          ?? SUGGEST_DISPLAY_MIN_CONFIDENCE
        const signals = {
          statement: args.statement as string,
          domain: args.domain as string | undefined,
          tags: args.tags as string[] | undefined,
        }
        const candidates = await plur.suggestScope(signals, { minConfidence })
        const decision = plur.previewAutoRoute(signals)
        const would_route =
          decision.action === 'route' && decision.scope
            ? { scope: decision.scope, note: 'An unscoped write of these signals would be auto-routed here.' }
            : decision.action === 'refuse-shared' && decision.refusedShared
              ? (() => {
                  const why = describeRefusedRoute(decision.refusedShared!.scope)
                  return {
                    scope: null,
                    refused_shared: decision.refusedShared!.scope,
                    refused_kind: why.kind,
                    note: `The best match is ${why.what}, and ${why.rule}. An unscoped write would land at the local default instead. Pass that scope explicitly if the engram belongs there.`,
                  }
                })()
              : { scope: null, note: 'An unscoped write of these signals would land at the local default — nothing matched confidently enough to route.' }
        return { candidates, count: candidates.length, min_confidence: minConfidence, would_route }
      },
    },

    {
      name: 'plur_scopes_discover',
      description: 'Discover which scopes your remote token is authorized for via the enterprise server (GET /api/v1/me), and which of those are not yet registered locally. Read-only by default; pass register:true to register all authorized-but-unregistered scopes in one step. Only shared-family scopes (group:/project:/space:/team:/org:/public) are auto-registered — personal-family scopes (global/local/user:*/agent:*) advertised by /me are skipped and surfaced in the result, and scopes the user has dismissed are respected (NOT registered by the batch path; register one individually via the CLI `plur scopes register <scope>` to override, which also clears the dismissal). Under pinning.agents request or deny, register:true is reserved for the owner (error pin_denied). Use this when you have access to multiple team scopes on one server.',
      annotations: { title: 'Discover scopes', readOnlyHint: false, idempotentHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          url:      { type: 'string', description: 'Limit discovery to this remote URL (default: all configured remote stores)' },
          register: { type: 'boolean', description: 'Register all authorized-but-unregistered scopes (default false — discovery is read-only)' },
        },
      },
      handler: async (args, plur) => {
        const url = args.url as string | undefined
        const register = args.register === true
        const discoveries = await plur.discoverRemoteScopes({ url })
        if (discoveries.length === 0) {
          return { discovered: [], note: 'No remote stores configured. The owner registers the server first with `plur stores add --url <server> --scope <scope>` in a terminal; then discover the rest.' }
        }
        const enrich = (d: typeof discoveries[number]) => {
          if (!d.ok) return d
          const byScope = new Map(d.metadata.map(m => [m.scope, m]))
          const registeredSet = new Set(d.registered)
          const scopes = d.authorized.map(scope => {
            const m = byScope.get(scope)
            return {
              scope,
              registered: registeredSet.has(scope),
              ...(m?.description ? { description: m.description } : {}),
              ...(m && m.covers.length ? { covers: m.covers } : {}),
            }
          })
          return { ...d, scopes }
        }
        const discovered = discoveries.map(enrich)
        if (!register) {
          return { discovered }
        }
        let registered: Awaited<ReturnType<typeof plur.registerDiscoveredScopes>>
        try {
          registered = await plur.registerDiscoveredScopes({ url })
        } catch (err) {
          if (err instanceof PinDeniedError) return { ...pinDeniedReply(err), discovered }
          throw err
        }
        return { discovered, registered }
      },
    },
  ]
}
