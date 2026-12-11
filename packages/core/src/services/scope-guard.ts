import { logger } from '../logger.js'
import type { PlurConfig, StoreEntry } from '../schemas/config.js'
import type { ScopeMetadata, SensitivityCategory } from '../schemas/scope-metadata.js'
import { decideAutoRoute, rankScopes, SCOPE_MATCH_THRESHOLD, type AutoRouteDecision, type ScopeSignals } from '../scope-routing.js'
import { isSharedScope } from '../scope-util.js'
import { detectSensitive, SCAN_TRUNCATED, sensitivityCategory, type SecretMatch } from '../secrets.js'
import type { StoreRouterService } from './store-router.js'

/**
 * Scope metadata lookup, sensitivity policy evaluation, and deterministic auto-route preview.
 */
export class ScopeGuardService {
  constructor(private readonly storeRouter: StoreRouterService) {}

  getScopeMetadata(scope: string, stores: readonly StoreEntry[]): ScopeMetadata | undefined {
    const entry = stores.find(
      s => s.scope === scope &&
        (s.description !== undefined || s.covers !== undefined || s.sensitivity !== undefined),
    )
    if (!entry) return undefined
    return {
      scope,
      description: entry.description ?? '',
      covers: entry.covers ?? [],
      ...(entry.sensitivity ? { sensitivity: entry.sensitivity } : {}),
    }
  }

  listScopeMetadata(stores: readonly StoreEntry[]): ScopeMetadata[] {
    const seen = new Set<string>()
    const out: ScopeMetadata[] = []
    for (const s of stores) {
      if (seen.has(s.scope)) continue
      const md = this.getScopeMetadata(s.scope, stores)
      if (md) { out.push(md); seen.add(s.scope) }
    }
    return out
  }

  previewAutoRoute(input: ScopeSignals, config: PlurConfig, writableMetadata: ScopeMetadata[], stores: readonly StoreEntry[]): AutoRouteDecision {
    if (config.auto_route_scope === false) {
      return { action: 'no-match', scope: null, candidate: null, refusedShared: null }
    }
    const cfg = config.scope_routing ?? {}
    const candidates = rankScopes(
      input,
      writableMetadata,
      cfg.weight_tag !== undefined ? { weightTag: cfg.weight_tag } : undefined,
    )
    return decideAutoRoute(candidates, {
      matchThreshold: cfg.match_threshold ?? SCOPE_MATCH_THRESHOLD,
      allowSharedScope: cfg.allow_shared_auto_route === true,
      refuseScope: s => this.storeRouter.refuseRemotePersonalAutoRoute(s, stores),
    })
  }

  offendingHitsForScope(statement: string, scope: string, stores: readonly StoreEntry[]): SecretMatch[] {
    if (!isSharedScope(scope) && !this.storeRouter.hasUrlStoreForScope(scope, stores)) return []
    const hits = detectSensitive(statement)
    if (hits.length === 0) return []
    const policy = this.getScopeMetadata(scope, stores)?.sensitivity
    // An explicit empty forbid list must not switch this scope's scan off; default to secrets + infra.
    const forbid = new Set<SensitivityCategory>(
      policy?.forbid && policy.forbid.length > 0 ? policy.forbid : ['secrets', 'infra'],
    )
    const allow = new Set<string>(policy?.allow ?? [])
    return hits.filter(h => {
      // Fail-closed: a truncated-scan signal is always offending, and no scope policy may allow it.
      if (h.pattern === SCAN_TRUNCATED) return true
      const category = sensitivityCategory(h.pattern)
      if (allow.has(category) || allow.has(h.pattern)) return false
      return forbid.has(category)
    })
  }

  guardExplicitUpdate(
    statement: string,
    scope: string,
    isRemote: boolean,
    stores: readonly StoreEntry[],
    contextFields?: Record<string, unknown>,
  ): { scope: string; visibility: 'private' } | null {
    const scanText = contextFields
      ? `${statement}\n${JSON.stringify(contextFields)}`
      : statement
    const offending = this.offendingHitsForScope(scanText, scope, stores)
    if (offending.length === 0) return null
    const patterns = [...new Set(offending.map(h => h.pattern))].join(', ')
    if (isRemote) {
      throw new Error(
        `Cannot update a shared/remote engram with sensitive content: ${patterns}. ` +
        `Use a local scope or config.allow_secrets.`,
      )
    }
    logger.warning(
      `[plur] sensitive content (${patterns}) held back from shared scope "${scope}" — ` +
      `demoted to local/private so it is not written to a shared store. ` +
      `Re-scope deliberately if this is a false positive.`,
    )
    return { scope: 'local', visibility: 'private' }
  }
}
