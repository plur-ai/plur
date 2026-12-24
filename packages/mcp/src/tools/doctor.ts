import {
  PROBE_CLEARABLE_STATES, REMOTE_STATUS_TTL_MS,
  classifyRerankerFailure, describeHeldClaims, describeLeftovers,
  doctorRemoteRemediation, embed, enterpriseRecoveryHint,
  getReranker, modelCacheFolder, normalizeEndpointUrl,
  perSaveRecordsProblem, resolveRerankerName, suppressionProblem,
  tokenEnvUnsetDetail, tokenEnvUnsetFix,
  type Plur, type RerankerEvalResult,
} from '@plur-ai/core'
import { defineTool, type RegisteredToolDefinition } from './define.js'
import type { ToolProfile } from './types.js'
import { _folderContext, _memoryOff, mcpCanary } from './session-state.js'
import { folderMapStatus, formatAge } from './shared-helpers.js'

export interface ToolSurfaceDescription {
  profile: ToolProfile
  standalone: string[]
  admin_actions: string[]
  note: string
}

interface DoctorArgs {
  retry?: boolean
  rerank_eval?: boolean
}

const DOCTOR_INPUT_SCHEMA = {
  type: 'object' as const,
  properties: {
    retry: { type: 'boolean', description: 'If true, reset cached embedder failure state and retry the model load before reporting' },
    rerank_eval: { type: 'boolean', description: 'If true and a reranker is configured (PLUR_RERANKER), run the per-store self-eval gate: probes synthesized from this store\'s own engrams compare rerank-on vs RRF-only ordering. Verdict is cached in the store and advisory — it never auto-disables reranking. Costs one cross-encoder pass per probe (~20 probes).' },
  },
}

async function checkStoreAndUpkeep(
  plur: Plur,
  status: Awaited<ReturnType<Plur['status']>>,
  checks: Record<string, unknown>[],
): Promise<{ hasUrlStore: boolean }> {
  const urlStores = (status.config?.stores ?? []).filter(s => !!s.url)
  const hasUrlStore = urlStores.length > 0
  const urlScopes = [...new Set(urlStores.map(s => (s.scope ?? '').trim()).filter(Boolean))]
  checks.push({
    check: 'engram store',
    ok: status.local_engram_count > 0 || hasUrlStore,
    detail: `${status.local_engram_count} engrams across ${status.pack_count} packs at ${status.storage_root}`
      + (status.local_engram_count === 0 && hasUrlStore
        ? `; no local engrams yet, team memory is on the server${urlScopes.length > 0 ? ` (${urlScopes.join(', ')})` : ''}`
        : ''),
  })
  if (hasUrlStore) {
    checks.push({
      check: 'remote store cache',
      ok: true,
      detail: status.remote_cached_engram_count > 0
        ? `${status.remote_cached_engram_count} engrams from server scopes cached in this process (not stored in ${status.storage_root})`
        : 'server scopes not loaded yet in this process (0 cached); the server may still hold engrams',
    })
  }
  // #2093: a pack folder with no registry row is reported, not loaded. An unreadable registry loads no pack.
  const packsError = status.store_errors?.packs
  if (packsError) {
    checks.push({ check: 'pack registry', ok: false, detail: `no pack is loaded: ${packsError.split('\n')[0]}` })
  }
  if (status.unregistered_pack_dirs?.length) {
    checks.push({
      check: 'unregistered packs',
      ok: true,
      detail: `${status.unregistered_pack_dirs.length} pack folder(s) have no registry entry and are not loaded: ${status.unregistered_pack_dirs.join(', ')}. Run \`plur doctor\` for the command that installs each through the scope check.`,
    })
  }
  const held = await plur.quarantinedEngrams()
  if (held.length) {
    checks.push({
      check: 'quarantined memories',
      ok: false,
      detail: `${held.length} not read because the record is not valid: ${held.slice(0, 5).map(q => `${q.id ?? '(no id)'} (${q.reason})`).join('; ')}. They are kept in ${[...new Set(held.map(q => q.file))].join(', ')}; correct them there.`,
    })
  }
  if (status.upkeep) {
    const { schema, config } = status.upkeep
    checks.push({ check: 'schema up to date', ok: schema.ok, detail: schema.detail })
    if (!config.readable || config.issues.length > 0) {
      checks.push({
        check: 'config.yaml',
        ok: config.readable,
        detail: config.issues.map(i => `${i.key}: ${i.reason} — ${i.effect}`).join('; '),
      })
    }
    const files = describeLeftovers(status.upkeep, status.storage_root)
    if (files) checks.push({ check: 'leftover files', ok: true, detail: files })
  }
  return { hasUrlStore }
}

function checkEmbedder(
  after: ReturnType<Plur['embedderStatus']>,
  notChecked: string | undefined,
  checks: Record<string, unknown>[],
  remediation: string[],
): void {
  if (after.disabled) {
    checks.push({
      check: 'embedder available',
      ok: true,
      detail: `Disabled on purpose — ${after.disabledReason ?? 'embeddings disabled'}`,
    })
    checks.push({
      check: 'hybrid search operational',
      ok: true,
      detail: 'Running in BM25-only mode (embeddings opted out)',
    })
    return
  }
  if (notChecked && !after.loaded) {
    checks.push({ check: 'embedder available', ok: true, result: 'not-checked', detail: `not checked: ${notChecked}` })
    return
  }
  const hybridOk = after.available && after.loaded
  checks.push({
    check: 'embedder available',
    ok: hybridOk,
    detail: after.loaded
      ? 'BGE-small-en-v1.5 loaded'
      : after.lastError
        ? `Failed to load: ${after.lastError}`
        : 'Not yet loaded — first call may have raced; try again or use retry:true',
  })
  checks.push({
    check: 'hybrid search operational',
    ok: hybridOk,
    detail: hybridOk
      ? 'Hybrid search will use BM25 + embeddings (fully functional)'
      : 'Hybrid search will silently degrade to BM25-only — semantic recall disabled',
  })
  if (!hybridOk) {
    remediation.push(
      'Embedding model is not loaded. Common causes:',
      '  • First-run download not yet completed (try: plur_doctor with retry:true)',
      '  • Network blocked HuggingFace Hub fetch — check connectivity to huggingface.co',
      '  • pnpm hoisting issue: @huggingface/transformers must resolve onnxruntime-node from the package root, not a workspace package',
      '  • Corrupt model cache: a half-completed download leaves a broken cache that fails every subsequent load. Delete the model folder under the PLUR model cache (PLUR_MODEL_CACHE_DIR or HF_HOME when set, otherwise ~/.plur/embedder/models) and retry — the model will redownload on next call.',
      '  • Manual fix: from the @plur-ai/core package directory, run a script that imports @huggingface/transformers and calls pipeline() to trigger the download',
      '  • Or opt out: set PLUR_DISABLE_EMBEDDINGS=1, or write `embeddings: { enabled: false }` to ~/.plur/config.yaml — hybrid search will run BM25-only',
    )
  }
}

async function checkRerankerSelfEval(
  plur: Plur,
  rerankerName: ReturnType<typeof resolveRerankerName>,
  rerankEval: boolean,
  checks: Record<string, unknown>[],
  remediation: string[],
): Promise<void> {
  try {
    let evalStatus: { result: RerankerEvalResult; stale: boolean } | null
    let freshlyRun = false
    if (rerankEval) {
      const run = await plur.rerankerSelfEval()
      evalStatus = { result: run.result, stale: false }
      freshlyRun = !run.cached
    } else {
      evalStatus = await plur.rerankerEvalStatus(rerankerName)
    }
    if (!evalStatus) {
      checks.push({
        check: 'reranker per-store eval',
        ok: true,
        detail:
          'Not yet evaluated on this store — cross-encoders can be net-negative out-of-domain. ' +
          'Run plur_doctor with rerank_eval:true for the advisory self-check before trusting reranked order.',
      })
      return
    }
    const r = evalStatus.result
    const harmful = r.verdict === 'harmful'
    const sign = r.delta_mrr >= 0 ? '+' : ''
    const provenance = freshlyRun ? 'measured now' : `cached ${r.evaluated_at}`
    const staleNote = evalStatus.stale ? ' [STALE — store changed since; re-run with rerank_eval:true]' : ''
    checks.push({
      check: 'reranker per-store eval',
      ok: !harmful,
      detail:
        `${r.verdict} on this store (${provenance}${staleNote}): ` +
        `ΔMRR ${sign}${r.delta_mrr.toFixed(3)} vs RRF-only over ${r.scored_probes} probes ` +
        `(hit@1 ${(r.rrf_hit1 * 100).toFixed(0)}%→${(r.rerank_hit1 * 100).toFixed(0)}%, ` +
        `${r.promotions} promoted / ${r.demotions} demoted, ~${r.mean_rerank_ms.toFixed(0)}ms/probe)`,
    })
    if (harmful) {
      remediation.push(
        `Per-store self-eval measured reranker "${rerankerName}" as net-negative on THIS store ` +
        `(ΔMRR ${r.delta_mrr.toFixed(3)}; it demoted known-relevant engrams in ${r.demotions}/${r.scored_probes} probes). ` +
        `This gate is advisory — reranking remains enabled. Unset PLUR_RERANKER to opt out for this store, ` +
        `or re-run plur_doctor with rerank_eval:true after the store grows/changes.`,
      )
    }
  } catch (err) {
    checks.push({
      check: 'reranker per-store eval',
      ok: false,
      detail: `self-eval failed: ${(err as Error).message}`,
    })
  }
}

async function checkReranker(
  plur: Plur,
  rerankEval: boolean,
  notChecked: string | undefined,
  checks: Record<string, unknown>[],
  remediation: string[],
): Promise<void> {
  const rerankerName = resolveRerankerName()
  if (rerankerName === 'off') return
  if (notChecked) {
    checks.push({ check: 'reranker available', ok: true, result: 'not-checked', detail: `not checked: ${notChecked}` })
    return
  }
  const adapter = getReranker(rerankerName)
  let rerankerOk = false
  let rerankerDetail: string
  const probeStart = Date.now()
  try {
    const scores = await adapter.scoreBatch('plur doctor probe', ['probe document'])
    rerankerOk = scores.length === 1 && Number.isFinite(scores[0])
    const latencyNote = rerankerName === 'bge-reranker-v2-m3'
      ? 'seconds-scale per recall on CPU is expected'
      : 'ms-scale per recall on CPU is expected'
    rerankerDetail = rerankerOk
      ? `${rerankerName} loaded and scoring (probe ${Date.now() - probeStart}ms; ${latencyNote})`
      : `Probe returned malformed scores (${JSON.stringify(scores)}) — recall silently falls back to RRF-only`
  } catch (err) {
    const message = (err as Error).message
    if (classifyRerankerFailure(message) === 'corrupt-cache') {
      rerankerDetail = `Model cache looks corrupt (${message}) — recall silently falls back to RRF-only`
      remediation.push(
        `Reranker model cache is corrupt — the classic symptom of a truncated download. Delete ${modelCacheFolder(adapter.modelId)} (PLUR's model cache) and run plur_doctor with retry:true — the model will redownload via the classic (non-Xet) path.`,
      )
    } else {
      rerankerDetail = `Failed to load: ${message} — recall silently falls back to RRF-only`
      remediation.push(
        `Reranker "${rerankerName}" is unavailable while PLUR_RERANKER requests it — recall degrades to RRF order without it. Check connectivity to huggingface.co (first-run download), or unset PLUR_RERANKER to opt out deliberately.`,
      )
    }
  }
  checks.push({ check: 'reranker available', ok: rerankerOk, detail: rerankerDetail })
  await checkRerankerSelfEval(plur, rerankerName, rerankEval, checks, remediation)
}

async function checkRemoteStores(
  plur: Plur,
  skipServers: boolean,
  hasUrlStore: boolean,
  notChecked: string | undefined,
  checks: Record<string, unknown>[],
  remediation: string[],
): Promise<Set<string>> {
  const probedOkHosts = new Set<string>()
  try {
    if (skipServers && hasUrlStore) {
      checks.push({ check: 'team servers', ok: true, result: 'not-checked', detail: `not checked: ${notChecked}` })
    }
    const remotes = skipServers ? [] : await plur.checkRemoteHealth({ timeoutMs: 5000 })
    for (const h of remotes) {
      if (h.status === 'ok') probedOkHosts.add(normalizeEndpointUrl(h.url))
      const expiresNote = typeof h.tokenExpiresInDays === 'number'
        ? ` — token ${h.tokenExpiresInDays < 0 ? `expired ${-h.tokenExpiresInDays}d ago` : `expires in ${h.tokenExpiresInDays}d`}`
        : ''
      if (h.status === 'ok') {
        const soon = typeof h.tokenExpiresInDays === 'number' && h.tokenExpiresInDays <= 7
        checks.push({
          check: `remote store: ${h.url}`,
          ok: !soon,
          detail: soon
            ? `Reachable, but token expires in ${h.tokenExpiresInDays}d — reauth soon`
            : `Reachable, auth valid${expiresNote}`,
        })
        if (soon) {
          remediation.push(h.enterprise
            ? `Remote ${h.url}: token expires in ${h.tokenExpiresInDays}d — ${enterpriseRecoveryHint(h.url)}.`
            : `Remote ${h.url}: token expires in ${h.tokenExpiresInDays}d — mint a new token (<host>/me/api-keys), update ~/.plur/config.yaml, restart.`)
        }
      } else if (h.tokenEnvUnset) {
        checks.push({ check: `remote store: ${h.url}`, ok: false, detail: tokenEnvUnsetDetail(h.tokenEnvUnset, h.scopes?.[0] ?? h.url) })
        remediation.push(tokenEnvUnsetFix(h.url, h.tokenEnvUnset))
      } else if (h.misconfigured) {
        checks.push({ check: `remote store: ${h.url}`, ok: false, detail: `NEEDS ACTION — ${h.reason}. Queued saves are kept.` })
        remediation.push(`Remote ${h.url}: ${h.reason}. Queued engrams flush on the next session start.`)
      } else if (h.status === 'auth_expired') {
        checks.push({ check: `remote store: ${h.url}`, ok: false, detail: `AUTH FAILED${expiresNote} — team-scoped writes are queuing to the outbox, not syncing. (${h.reason ?? ''})` })
        remediation.push(h.enterprise
          ? `Remote ${h.url}: re-authenticate — ${enterpriseRecoveryHint(h.url)}.`
          : `Remote ${h.url}: re-authenticate — open <host>/auth/github (or <host>/me/api-keys) in a browser, paste the token into ~/.plur/config.yaml, then restart Claude/MCP so it reloads. Queued engrams flush on next session_start.`)
      } else {
        checks.push({ check: `remote store: ${h.url}`, ok: false, detail: `Unreachable (${h.reason ?? 'network error'}) — writes queue locally until it recovers.` })
        remediation.push(`Remote ${h.url}: unreachable — check connectivity/VPN. Reads fall back to local; writes queue in the outbox.`)
      }
    }
  } catch { /* best-effort */ }
  return probedOkHosts
}

function checkRemoteRecallStatus(
  plur: Plur,
  probedOkHosts: Set<string>,
  checks: Record<string, unknown>[],
  remediation: string[],
): void {
  try {
    for (const s of plur.remoteStoreStatus()) {
      const dropped = s.dropped_scopes?.length ? ` (dropped scopes: ${s.dropped_scopes.join(', ')})` : ''
      const failed = s.status !== 'ok' || (s.dropped_scopes?.length ?? 0) > 0
      const stale = (s.age_ms ?? 0) > REMOTE_STATUS_TTL_MS
      const contradicted = probedOkHosts.has(s.host) && PROBE_CLEARABLE_STATES.has(s.status)
      if (failed && (stale || contradicted)) {
        const why = contradicted
          ? 'the /me probe above just reached this host, so this is not the current state'
          : 'older than the status TTL, so this is not the current state'
        checks.push({
          check: `remote recall: ${s.host}`,
          ok: true,
          detail: `Last live recall: ${s.status}${dropped} ${formatAge(s.age_ms)} — ${why}. Recalls at that time served local results only.`,
        })
        continue
      }
      checks.push({
        check: `remote recall: ${s.host}`,
        ok: !failed,
        detail: failed
          ? `Last live recall: ${s.status}${dropped} ${formatAge(s.age_ms)} — recent recalls served local results only.`
          : `Last live recall ok (${s.count} row(s) in ${s.ms}ms) ${formatAge(s.age_ms)}`,
      })
      const fix = doctorRemoteRemediation(s)
      if (fix) remediation.push(fix)
    }
    for (const c of plur.remoteEndpointTokenConflicts()) {
      checks.push({
        check: `remote store tokens: ${c.url}`,
        ok: false,
        detail: `${c.tokens} distinct tokens configured for this endpoint — recall dials once per (url, token).`,
      })
      remediation.push(`Remote ${c.url}: ${c.tokens} distinct tokens are configured across its store entries — consolidate to one token in ~/.plur/config.yaml so recall dials the host once.`)
    }
  } catch { /* best-effort */ }
}

async function checkLocalIntegrityAndServers(
  plur: Plur,
  skipServers: boolean,
  checks: Record<string, unknown>[],
  remediation: string[],
): Promise<{ folderMap: Record<string, unknown>; server_stores: Awaited<ReturnType<Plur['checkServerStores']>> }> {
  try {
    const problem = perSaveRecordsProblem(plur.storageRoot)
    if (problem) {
      checks.push({ check: 'provenance records', ok: false, detail: problem })
      remediation.push(`Tell the user: ${problem}`)
    }
  } catch { /* best-effort */ }
  try {
    for (const line of describeHeldClaims(plur.heldServerClaims())) {
      checks.push({ check: 'team server claims', ok: false, detail: line })
      remediation.push(`Tell the user: ${line}`)
    }
  } catch { /* best-effort */ }

  const folderMap = folderMapStatus(plur.storageRoot)
  if (folderMap.folder_map) {
    const fm = folderMap.folder_map as { file: string; problem: string; advice: string }
    checks.push({ check: 'folder map', ok: false, detail: `${fm.file} ${fm.problem}` })
    remediation.push(`Folder map: ${fm.file} ${fm.problem}. ${fm.advice}`)
  } else {
    checks.push({ check: 'folder map', ok: true, detail: 'folders.yaml is readable (or absent: no decisions yet)' })
  }
  const suppressions = suppressionProblem(plur.storageRoot)
  if (suppressions) {
    checks.push({ check: 'forgotten values', ok: false, detail: suppressions })
    remediation.push(suppressions)
  }
  const server_stores = skipServers ? [] : await plur.checkServerStores().catch(() => [{
    url: 'configuration',
    ok: false,
    checks: [{ name: 'reachable' as const, result: 'could-not-check' as const, detail: 'server diagnostics could not be completed' }],
  }])
  for (const server of server_stores) {
    for (const c of server.checks) {
      checks.push({
        check: `server ${server.url}: ${c.name}`,
        ok: c.result === 'ok',
        result: c.result,
        detail: `${c.result === 'could-not-check' ? 'could not check: ' : ''}${c.detail}`,
      })
    }
  }
  if (server_stores.some(s => !s.ok)) remediation.push('Resolve the failed or unavailable server checks above; run plur-enterprise init to repair sign-in or refresh setup.')
  return { folderMap, server_stores }
}

export function doctorTool(describeSurface: (args: object) => ToolSurfaceDescription): RegisteredToolDefinition {
  return defineTool<DoctorArgs>({
    name: 'plur_doctor',
    adminUngated: true,
    cursorCore: true,
    description: 'Use this when something seems wrong (recall feels off, team engrams stop syncing, a token may have expired) — it diagnoses the engine, unlike plur_status, which only reports counts, and plur_receipt, which reports usage. Diagnose the PLUR ENGINE (embedder, hybrid search, remote-store auth) — not hook/MCP wiring. Reports whether the embedding model loaded, whether hybrid search is fully operational, and — for any configured enterprise/remote store — whether its auth is valid (probes /api/v1/me and decodes token expiry), so a dead or soon-to-expire token surfaces instead of hiding behind a "healthy" report. Run this first when recall feels off or team engrams stop syncing. Does NOT check .cursor/mcp.json, .cursor/hooks.json, or the live MCP tool count — for that, run the `plur doctor` CLI command in a terminal (a different, more thorough check with the same name).',
    annotations: { title: 'Doctor', readOnlyHint: false, idempotentHint: false },
    inputSchema: DOCTOR_INPUT_SCHEMA,
    handler: async (args, plur) => {
      if (args.retry === true) {
        plur.resetEmbedder()
        plur.resetReranker()
      }
      const status = await plur.status()
      const before = plur.embedderStatus()
      const not_checked = _memoryOff(args)
      const skipServers = _folderContext(args)?.memoryOff?.decided === true
      if (!before.disabled && !not_checked) {
        try { await embed('plur doctor probe', 'query') } catch { /* best-effort */ }
      }
      const after = plur.embedderStatus()
      const checks: Record<string, unknown>[] = []
      const remediation: string[] = []

      const { hasUrlStore } = await checkStoreAndUpkeep(plur, status, checks)
      checkEmbedder(after, not_checked, checks, remediation)
      await checkReranker(plur, args.rerank_eval === true, not_checked, checks, remediation)

      const canaryStatuses = await mcpCanary.status()
      for (const cs of canaryStatuses) {
        if (!cs.healthy) {
          checks.push({ check: `capability: ${cs.capability}`, ok: false, detail: cs.warning })
          if (cs.warning) remediation.push(cs.warning)
        }
      }

      const probedOkHosts = await checkRemoteStores(plur, skipServers, hasUrlStore, not_checked, checks, remediation)
      checkRemoteRecallStatus(plur, probedOkHosts, checks, remediation)
      const { folderMap, server_stores } = await checkLocalIntegrityAndServers(plur, skipServers, checks, remediation)
      const tool_surface = describeSurface(args)

      return {
        ok: checks.every(c => c.ok),
        checks,
        server_stores,
        ...(not_checked ? { not_checked } : {}),
        ...folderMap,
        embedder: { before_probe: before, after_probe: after },
        capabilities: canaryStatuses,
        tool_surface,
        remediation: remediation.length > 0
          ? remediation
          : [checks.every(c => c.ok)
              ? (not_checked
                  ? `The checks that ran passed. The model ${skipServers ? 'and the servers were' : 'was'} not checked: ${not_checked}.`
                  : 'All checks passed — PLUR is healthy.')
              : 'Resolve the failed checks above.'],
      }
    },
  })
}
