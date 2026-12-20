import { extensionNameProblem } from '../extensions/names.js'
import { z } from 'zod'
import { ScopeSensitivitySchema } from './scope-metadata.js'

/** Like `.partial()`, but strips `.default()` wrappers so absent keys stay absent on parse. */
function partialKeepAbsent<S extends z.ZodRawShape>(schema: z.ZodObject<S>) {
  const typed = schema.partial()
  const shape: Record<string, z.ZodType> = {}
  for (const [key, field] of Object.entries(schema.shape) as [string, z.ZodType][]) {
    const inner = field instanceof z.ZodDefault || field instanceof z.ZodPrefault ? field.unwrap() as z.ZodType : field
    shape[key] = inner.optional()
  }
  return z.object(shape) as unknown as typeof typed
}

/** Filesystem (`path`) or remote HTTP (`url` + token) store; requires exactly one of `path` or `url`. */
export const StoreEntrySchema = z.object({
  path: z.string().optional(),
  url: z.string().url().optional(),
  token: z.string().optional(),       // Bearer for remote stores; ignored for path
  /** Env var holding the Bearer token; read at load time and never written back to config.yaml. */
  token_env: z.string().optional(),
  scope: z.string(),
  shared: z.boolean().default(false),
  readonly: z.boolean().default(false),
  /** Remote recall override: `always` dials on every recall (unless personal/withheld), `never` excludes from dialing. */
  dial: z.enum(['always', 'never']).optional().catch(undefined),
  /** Cross-scope read grant: `false` (or a value that cannot be read) restricts reads to own/unscoped requests; absent allows all scopes. */
  grant: z.boolean().optional().catch(false),
  description: z.string().optional()
    .describe('Human-readable explanation of what this scope is for. Surfaced in store/scope discovery.'),
  // Shape-tolerant: malformed `covers`/`sensitivity` drop only the field, never the whole StoreEntry.
  covers: z.preprocess((val) => (Array.isArray(val) ? val.filter((x) => typeof x === 'string') : undefined), z.array(z.string()).optional())
    .describe('Topics/domains this scope is the home for. Advisory; surfaced in discovery. A non-array shape coerces to undefined (not fatal) so it never drops the whole store entry.'),
  sensitivity: z.preprocess(
    (val) => (val != null && typeof val === 'object' && !Array.isArray(val) ? val : undefined),
    ScopeSensitivitySchema.optional(),
  )
    .describe("Per-scope sensitivity policy consumed by the write-time leak guard. When present, overrides the default shared-scope demote-everything behavior for this scope. A non-object shape coerces to undefined (not fatal) so it never drops the whole store entry."),
})
  // Preserve unknown keys from newer PLUR versions (must precede `.refine()`).
  .passthrough()
  .refine(
    (s) => Boolean(s.path) !== Boolean(s.url),
    { message: 'StoreEntry requires exactly one of path or url' },
  )

export type StoreEntry = z.infer<typeof StoreEntrySchema>

// Shape-tolerance helpers for the server entry: a malformed or
// future-version VALUE drops that field, never the whole entry and its token.
const plainObjectOr = <T>(fallback: T) => (val: unknown) =>
  (val != null && typeof val === 'object' && !Array.isArray(val) ? val : fallback)
const stringList = (val: unknown) => (Array.isArray(val) ? val.filter((s) => typeof s === 'string') : undefined)

// Per-scope metadata stored inside a ServerStoreEntry's `scope_settings` map.
// Same shape-tolerance as StoreEntrySchema's dial/description/covers/sensitivity fields.
export const ScopeSettingsSchema = z.object({
  dial: z.enum(['always', 'never']).optional().catch(undefined),
  grant: z.boolean().optional().catch(false),
  description: z.string().optional().catch(undefined),
  covers: z.preprocess(stringList, z.array(z.string()).optional()),
  sensitivity: z.preprocess(plainObjectOr(undefined), ScopeSensitivitySchema.optional()),
}).passthrough()

export type ScopeSettings = z.infer<typeof ScopeSettingsSchema>

// `discovery` — cached answer from the last successful /api/v1/me call.
// Every field is `.catch(undefined)`: a value written by a newer client (a new
// `status`, say) must not make an older client drop the company server.
export const DiscoveryCacheSchema = z.object({
  discovered_at: z.string().optional().catch(undefined),
  scopes_status: z.enum(['ok', 'not_synced']).optional().catch(undefined),
  gitlab_host: z.string().nullable().optional().catch(undefined),
  code_host: z.string().nullable().optional().catch(undefined),
  project_paths: z.record(z.string(), z.string()).optional().catch(undefined),
  username: z.string().optional().catch(undefined),
  org_id: z.string().optional().catch(undefined),
  // absent = unknown; null = no expiry (these are different values — never conflate them)
  key_expires_at: z.string().nullable().optional().catch(undefined),
  status: z.enum(['ok', 'not_synced', 'failed', 'auth_failed', 'degraded']).optional().catch(undefined),
  checked_at: z.string().optional().catch(undefined),
}).passthrough()

export type DiscoveryCache = z.infer<typeof DiscoveryCacheSchema>

// `enterprise` block — company-server-specific metadata on a store entry.
export const EnterpriseBlockSchema = z.object({
  hello_engram_id: z.string().optional().catch(undefined),
}).passthrough()

export type EnterpriseBlock = z.infer<typeof EnterpriseBlockSchema>

/**
 * Multi-scope remote server entry, expanded at load into one `StoreEntry` per scope.
 * Malformed fields are dropped, never the entry itself; `scope` is retained for older clients.
 */
export const ServerStoreEntrySchema = z.object({
  url: z.string().url(),
  token: z.string().optional(),
  token_env: z.string().optional(),
  readonly: z.boolean().default(false),
  shared: z.boolean().optional(),
  scope: z.string().optional(),
  scopes: z.preprocess((val) => stringList(val) ?? [], z.array(z.string())),
  pinned_scopes: z.preprocess(stringList, z.array(z.string()).optional()),
  enterprise: z.preprocess(plainObjectOr({}), EnterpriseBlockSchema.default({})),
  scope_settings: z.preprocess(
    (val) => {
      const obj = plainObjectOr(undefined)(val) as Record<string, unknown> | undefined
      if (!obj) return undefined
      return Object.fromEntries(Object.entries(obj).filter(([, v]) => plainObjectOr(undefined)(v) !== undefined))
    },
    z.record(z.string(), ScopeSettingsSchema).optional(),
  ),
  discovery: z.preprocess(plainObjectOr(undefined), DiscoveryCacheSchema.optional()),
}).passthrough()

export type ServerStoreEntry = z.infer<typeof ServerStoreEntrySchema>

export const LlmTierConfigSchema = partialKeepAbsent(z.object({
  dedup_tier: z.enum(['fast', 'balanced', 'thorough']).default('fast'),
  profile_tier: z.enum(['fast', 'balanced', 'thorough']).default('balanced'),
  meta_tier: z.enum(['fast', 'balanced', 'thorough']).default('thorough'),
  /** Allowlist of non-loopback `llm_base_url` values an agent may specify. */
  base_urls: z.array(z.string()).optional(),
}))

export const ProfileConfigSchema = partialKeepAbsent(z.object({
  enabled: z.boolean().default(true),
  cache_ttl_hours: z.number().default(24),
}))

export const DedupConfigSchema = partialKeepAbsent(z.object({
  enabled: z.boolean().default(true),
  /** Near-duplicate reporting threshold (reporting only, does not block writes; kept in sync with learn-async.ts). */
  threshold: z.number().min(0).max(1).default(0.85),
  mode: z.enum(['llm', 'cosine', 'off']).default('llm'),
}))

/** Embedding layer toggle (`false` runs BM25-only; `PLUR_DISABLE_EMBEDDINGS` also disables it). */
export const EmbeddingsConfigSchema = partialKeepAbsent(z.object({
  enabled: z.boolean().default(true),
}))

/**
 * Vector column precision for PGLite/pgvector (`float32` or `halfvec`).
 * Leaving this unset never migrates the existing column; setting it migrates lazily on next init.
 */
export const VectorConfigSchema = partialKeepAbsent(z.object({
  precision: z.enum(['float32', 'halfvec']),
}))

/** Server-Postgres backend config (`PLUR_POSTGRES_URL` overrides `url`; `ef_search` acts as a query floor). */
export const PostgresConfigSchema = partialKeepAbsent(z.object({
  url: z.string().optional()
    .describe('libpq connection string. Prefer PLUR_POSTGRES_URL so credentials stay out of config.yaml.'),
  schema: z.string().optional().describe('Schema owning the PLUR tables (default: plur).'),
  vector_index: z.enum(['auto', 'exact', 'hnsw']).optional(),
  hnsw_m: z.number().int().positive().optional().catch(undefined),
  hnsw_ef_construction: z.number().int().positive().optional().catch(undefined),
  ef_search: z.number().int().positive().optional().catch(undefined),
  max_connections: z.number().int().positive().optional().catch(undefined),
}))


/** Optional overrides for unscoped-write auto-routing (each field drops independently on bad input). */
export const ScopeRoutingConfigSchema = partialKeepAbsent(z.object({
  /** Minimum confidence to auto-route an unscoped write. Default: 0.5. */
  match_threshold: z.number().min(0).max(1).optional().catch(undefined),
  /** Per-tag weight in the ranker. Default: 0.5. */
  weight_tag: z.number().min(0).optional().catch(undefined),
  /** Suggestion confidence floor for `suggestScope` (default 0; MCP falls back to 0.15). */
  min_confidence: z.number().min(0).max(1).optional().catch(undefined),
  /** Opt in to auto-routing unscoped writes into shared scopes (default false). */
  allow_shared_auto_route: z.boolean().optional().catch(undefined),
}))

export type ScopeRoutingConfig = z.infer<typeof ScopeRoutingConfigSchema>

/** Temporal-aware tension scan configuration (`temporal_discount` is off by default). */
export const TensionsConfigSchema = partialKeepAbsent(z.object({
  temporal_domains: z.array(z.string()).default([]),
  snapshot_pairs: z.enum(['skip', 'floor']).default('skip'),
  /** Same-origin pairs with differing `measured_under`: `skip` (default) or `floor`. Never applies across stores or packs. */
  measured_under_pairs: z.enum(['skip', 'floor']).default('skip'),
  temporal_discount: z.boolean().default(false),
}))

/** Strict schemas for keys validated by `invalidOverhaulConfigKeys` (main parse drops bad values individually). */
const OVERHAUL_KEY_SCHEMAS = {
  injection: {
    mode: z.literal('unified'),
    recall_limit: z.number().int().min(1),
    prohibition_ratio: z.number().min(0).max(1),
    query_min_terms: z.number().int().min(0),
    min_relevance_signal: z.enum(['reranker', 'rank_gap', 'keyword', 'cosine', 'combined', 'enrichment_kind']).nullable(),
    min_relevance: z.number().nullable(),
  },
  pinning: { agents: z.enum(['allow', 'request', 'deny']) },
  consolidate: {
    threshold: z.number().min(0).max(1),
    apply_enabled: z.boolean(),
    nightly_max_changes: z.number().int().min(0),
  },
  learn: { reinforce_exact: z.boolean() },
} as const

/** All recognized keys inside each 0.24 config block (including pre-0.24 injection keys). */
const KNOWN_OVERHAUL_BLOCK_KEYS: Record<keyof typeof OVERHAUL_KEY_SCHEMAS, ReadonlySet<string>> = {
  injection: new Set([
    'spread_cap', 'spread_budget', 'co_access', 'pinned_ratio', 'pinned_hard_ratio',
    ...Object.keys(OVERHAUL_KEY_SCHEMAS.injection),
  ]),
  pinning: new Set(Object.keys(OVERHAUL_KEY_SCHEMAS.pinning)),
  consolidate: new Set(Object.keys(OVERHAUL_KEY_SCHEMAS.consolidate)),
  learn: new Set(Object.keys(OVERHAUL_KEY_SCHEMAS.learn)),
}

function checkBlockKeys(
  blockName: keyof typeof OVERHAUL_KEY_SCHEMAS,
  block: Record<string, unknown>,
  keys: Record<string, z.ZodType>,
  out: string[],
): void {
  const known = KNOWN_OVERHAUL_BLOCK_KEYS[blockName]
  for (const [key, schema] of Object.entries(keys)) {
    const v = block[key]
    if (v !== undefined && !schema.safeParse(v).success) out.push(`${blockName}.${key}`)
  }
  for (const key of Object.keys(block)) {
    if (!known.has(key)) out.push(`${blockName}.${key}`)
  }
}

/** Return `block.key` names present in raw config with invalid values or unknown keys, for `plur doctor`. */
export function invalidOverhaulConfigKeys(raw: unknown): string[] {
  const out: string[] = []
  if (!raw || typeof raw !== 'object') return out
  for (const [blockName, keys] of Object.entries(OVERHAUL_KEY_SCHEMAS) as [keyof typeof OVERHAUL_KEY_SCHEMAS, Record<string, z.ZodType>][]) {
    const block = (raw as Record<string, unknown>)[blockName]
    if (block && typeof block === 'object' && !Array.isArray(block)) checkBlockKeys(blockName, block as Record<string, unknown>, keys, out)
  }
  return out
}

/** Default injection token budget when `injection_budget` is unset in config.yaml. */
export const DEFAULT_INJECTION_BUDGET = 4000

/** One entry of the `extensions` list. Being listed does not approve an extension. */
export const ConfiguredExtensionSchema = z.object({
  name: z.string().refine(n => extensionNameProblem(n) === null, 'not a usable extension name'),
  /** `false`: switched off by the owner. */
  enabled: z.boolean().optional(),
  options: z.record(z.string(), z.unknown()).optional(),
  rank_cap: z.number().min(0).max(1).optional(),
  before_write_timeout_ms: z.number().positive().optional(),
  llm_calls_per_day: z.number().int().min(0).optional(),
  /** Which of its declared policy hooks are active; absent: all of them. */
  policies: z.array(z.enum(['beforeWrite', 'beforeServe', 'filterServed'])).optional(),
}).passthrough()
export type ConfiguredExtension = z.infer<typeof ConfiguredExtensionSchema>

const ConfiguredExtensionsSchema = z.array(ConfiguredExtensionSchema)
  .refine(list => new Set(list.map(e => e.name)).size === list.length, 'an extension is listed twice')

export const PlurConfigSchema = partialKeepAbsent(z.object({
  auto_learn: z.boolean().default(true),
  auto_capture: z.boolean().default(true),
  injection_budget: z.number().default(DEFAULT_INJECTION_BUDGET),
  /** `capture: false`: the hooks keep no record of tool calls (`observations/*.jsonl`). No default inside: a bad value then means off (FAIL_SAFE_BLOCKS). */
  observations: z.object({ capture: z.boolean() }).optional(),
  decay_enabled: z.boolean().default(true),
  decay_threshold: z.number().default(0.15),
  packs: z.array(z.string()).default([]),
  injection: z.object({
    spread_cap: z.number().default(3),
    spread_budget: z.number().default(480),
    co_access: z.boolean().default(true),
    /** Share of `injection_budget` reserved for pinned engrams (quota enforced on pin). */
    pinned_ratio: z.number().min(0).max(1).default(0.5),
    /** Share of the pinned quota allowed for hard pins (bounded to [0, 1]; can never exceed pinned quota). Default 0.5. */
    pinned_hard_ratio: z.number().min(0).max(1).default(0.5),
    /** Selection mode (`unified`; legacy mode was removed in 0.26). Absent keys stay absent and are never written back. */
    mode: OVERHAUL_KEY_SCHEMAS.injection.mode.optional().catch(undefined),
    /** Unified mode: max recall results considered for the task list (default 20). */
    recall_limit: OVERHAUL_KEY_SCHEMAS.injection.recall_limit.optional().catch(undefined),
    /** Unified mode: budget share reserved for prohibitions from the top 50 hits (default 0.2). */
    prohibition_ratio: OVERHAUL_KEY_SCHEMAS.injection.prohibition_ratio.optional().catch(undefined),
    /** Prompts with fewer content words expand from session context (default 4). */
    query_min_terms: OVERHAUL_KEY_SCHEMAS.injection.query_min_terms.optional().catch(undefined),
    /** Relevance cut-off signal for the task list (`null` = disabled). */
    min_relevance_signal: OVERHAUL_KEY_SCHEMAS.injection.min_relevance_signal.optional().catch(undefined),
    /** Threshold on `min_relevance_signal` (`null` = disabled). */
    min_relevance: OVERHAUL_KEY_SCHEMAS.injection.min_relevance.optional().catch(undefined),
    // Keep unknown keys from newer releases intact on config writes.
  }).passthrough().prefault({}),
  /** Agents whose own `agent:` memories every other agent may read. Names, with or without `agent:`. An unreadable value opens nothing. */
  shared_agents: z.array(z.string()).optional(),
  /** Save facts about the user from conversations (`learnUserFacts`) and search them for advice questions. Off unless it is exactly true. */
  user_facts: z.boolean().optional(),
  /**
   * Agent pinning policy (`allow`, `request`, or `deny`). The owner (`actor: 'owner'`)
   * is never restricted; `deny` refuses agent pin writes.
   */
  pinning: z.preprocess(
    (val) => {
      if (val && typeof val === 'object' && !Array.isArray(val)) {
        const obj = val as Record<string, unknown>
        const hasUnknown = Object.keys(obj).some(k => k !== 'agents')
        if (hasUnknown && obj.agents !== 'deny') return { ...obj, agents: 'request' }
      }
      return val
    },
    partialKeepAbsent(z.object({
      // Invalid values fail safe to 'request', never 'allow'.
      agents: OVERHAUL_KEY_SCHEMAS.pinning.agents.optional().catch('request').default('allow'),
    })),
  ).prefault({}),
  /** Store consolidation settings (`apply_enabled` default false: `plur consolidate --apply` refuses until enabled). */
  consolidate: partialKeepAbsent(z.object({
    threshold: OVERHAUL_KEY_SCHEMAS.consolidate.threshold.optional().catch(undefined).default(0.85),
    apply_enabled: OVERHAUL_KEY_SCHEMAS.consolidate.apply_enabled.optional().catch(undefined).default(false),
    nightly_max_changes: OVERHAUL_KEY_SCHEMAS.consolidate.nightly_max_changes.optional().catch(undefined).default(25),
  })).prefault({}),
  /** Write-time `learn` settings: `reinforce_exact` reinforces exact normalized matches in the same scope (never similarity-only). */
  learn: partialKeepAbsent(z.object({
    reinforce_exact: OVERHAUL_KEY_SCHEMAS.learn.reinforce_exact.optional().catch(undefined).default(false),
  })).prefault({}),
  dedup: DedupConfigSchema.prefault({}),
  /** Installed extensions, in the order their hooks run. Written by `plur extensions`. */
  extensions: ConfiguredExtensionsSchema.optional(),
  /** Provenance record generation: `never` (default), `on_export` (alias of `never`), or `always` (via plur-provenance extension). */
  provenance: z.object({
    generate: z.enum(['never', 'on_export', 'always']).default('never'),
    /** Where records are written, relative to the PLUR home directory. */
    path: z.string().default('provenance'),
    /** Include the engram's own text in a shared record. Off by default. */
    include_statement: z.boolean().default(false),
    /** Default licence when the user does not pick one (unset by default). */
    default_license: z.string().optional(),
    /** Self-asserted attribution identity; never defaulted from the OS account. */
    identity: z.string().optional(),
  }).prefault({}),
  /** Temporal-aware tension scan tuning. See {@link TensionsConfigSchema}. */
  tensions: TensionsConfigSchema.prefault({}),
  /** Caps recurrence-ladder commitment escalation (`locked` default, or `decided` to require human locking). */
  recurrence: z.object({
    max_commitment: z.enum(['locked', 'decided']).default('locked'),
  }).prefault({}),
  /** Injection expiry mode: `hard` skips expired engrams, `soft` injects with a warning for `grace_days`. Recall always hides expired engrams. */
  expiry: z.object({
    mode: z.enum(['hard', 'soft']).default('hard'),
    grace_days: z.number().default(30),
  }).prefault({}),
  decay_baseline: z.string().optional(),
  allow_secrets: z.boolean().default(false),
  index: z.boolean().default(true),
  /** Storage backend override (`yaml`, `sqlite`, `pglite`, `postgres`); auto-selected when unset (`PLUR_BACKEND` overrides). */
  backend: z.enum(['yaml', 'sqlite', 'pglite', 'postgres']).optional(),
  embeddings: EmbeddingsConfigSchema.prefault({}),
  vector: VectorConfigSchema.prefault({}),
  /** Server-Postgres backend settings (ADR-0005). See {@link PostgresConfigSchema}. */
  postgres: PostgresConfigSchema.prefault({}),
  stores: z.array(StoreEntrySchema).default([]),
  /** Shared scopes dismissed from auto-registration prompts (`plur scopes --reoffer` clears). */
  dismissed_scopes: z.array(z.string()).default([]),
  llm: LlmTierConfigSchema.prefault({}),
  profile: ProfileConfigSchema.prefault({}),
  registry_url: z.string().url().optional(),
  /** Default personal scope (`local` or `global`) for unscoped writes. */
  unscoped_default: z.enum(['local', 'global']).default('global'),
  /** Auto-route unscoped writes via {@link suggestScope} when scopes declare `covers` (default true). */
  auto_route_scope: z.boolean().default(true),
  /** Optional overrides for scope auto-routing. See {@link ScopeRoutingConfigSchema}. */
  scope_routing: ScopeRoutingConfigSchema.prefault({}),
  /** Git-sync remote mode: `personal` mirrors non-local engrams; `shared` pushes only shared-scope non-private engrams. Config is never synced. */
  sync: partialKeepAbsent(z.object({
    remote_type: z.enum(['personal', 'shared']).optional(),
  })).prefault({}),
  /** Session manifest anchoring: `off` makes no network call; `swarm` uploads fingerprints only, never engram text, scopes, tags, or domains. */
  receipts: partialKeepAbsent(z.object({
    store: z.enum(['off', 'swarm']).catch('off'),
    gateway_url: z.string().url().optional().catch(undefined),
    /** A postage stamp (batch id) bought through the gateway's stamp endpoints; used instead of a free pool stamp. */
    stamp_id: z.string().regex(/^[0-9a-fA-F]{64}$/).optional().catch(undefined),
  })).optional(),
}))

export type PlurConfig = z.infer<typeof PlurConfigSchema>

/**
 * Runtime defaults for the overhaul's injection keys. The schema leaves an
 * absent key absent (see `partialKeepAbsent`), so the defaults live here.
 */
export const INJECTION_OVERHAUL_DEFAULTS = {
  mode: 'unified' as const,
  recall_limit: 20,
  prohibition_ratio: 0.2,
  query_min_terms: 4,
  min_relevance_signal: null as NonNullable<NonNullable<PlurConfig['injection']>['min_relevance_signal']> | null,
  min_relevance: null as number | null,
}
export type InjectionOverhaulSettings = typeof INJECTION_OVERHAUL_DEFAULTS

export const PINNING_DEFAULTS = { agents: 'allow' as 'allow' | 'request' | 'deny' }
export type PinningSettings = typeof PINNING_DEFAULTS

export const CONSOLIDATE_DEFAULTS = { threshold: 0.85, apply_enabled: false, nightly_max_changes: 25 }
export type ConsolidateSettings = typeof CONSOLIDATE_DEFAULTS

export const LEARN_DEFAULTS = { reinforce_exact: false }
export type LearnSettings = typeof LEARN_DEFAULTS

function pick<T extends Record<string, unknown>>(defaults: T, block: Record<string, unknown> | undefined): T {
  const out = { ...defaults }
  if (block) for (const k of Object.keys(defaults) as (keyof T)[]) {
    if (block[k as string] !== undefined) out[k] = block[k as string] as T[keyof T]
  }
  return out
}

/** The overhaul's injection settings with defaults applied. */
export function resolveInjectionOverhaul(config: PlurConfig | undefined): InjectionOverhaulSettings {
  return pick(INJECTION_OVERHAUL_DEFAULTS, config?.injection as Record<string, unknown> | undefined)
}
/** `pinning` with defaults applied. */
export function resolvePinningConfig(config: PlurConfig | undefined): PinningSettings {
  return pick(PINNING_DEFAULTS, config?.pinning)
}
/** `consolidate` with defaults applied. */
export function resolveConsolidateConfig(config: PlurConfig | undefined): ConsolidateSettings {
  return pick(CONSOLIDATE_DEFAULTS, config?.consolidate)
}
/** `learn` with defaults applied. */
export function resolveLearnConfig(config: PlurConfig | undefined): LearnSettings {
  return pick(LEARN_DEFAULTS, config?.learn)
}
