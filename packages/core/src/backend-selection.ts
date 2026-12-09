/**
 * Storage tier selection: `yaml`, `sqlite`, `pglite` (YAML source of truth, ADR-0001), or `postgres` (ADR-0005).
 * Precedence: `PLUR_BACKEND` > `config.backend` > size (`SQLITE_MIN_ENGRAMS` / `POSTGRES_MIN_ENGRAMS`).
 * PGLite is never chosen by size — only when explicitly requested.
 */

/** Storage tier. See the table in the module docstring. */
export type BackendTier = 'yaml' | 'sqlite' | 'pglite' | 'postgres'

/** Every tier name, for validating env/config input. */
export const BACKEND_TIERS: readonly BackendTier[] = ['yaml', 'sqlite', 'pglite', 'postgres'] as const

/** Engram count at or above which the SQLite index is selected by size. */
export const SQLITE_MIN_ENGRAMS = 5_000

/** @deprecated Since 0.25.0, PGLite is opt-in only and this constant is unused; removed in 0.26. */
export const PGLITE_MIN_ENGRAMS = 5_000

/** Estimated engram count at or above which a server Postgres is the right shape. */
export const POSTGRES_MIN_ENGRAMS = 50_000

/** Why a tier was chosen. */
export type BackendSelectionReason = 'env-override' | 'config-override' | 'size'

export interface BackendSelectionInput {
  /** Raw `PLUR_BACKEND` value, if set (unknown values are ignored). */
  env?: string | undefined
  /** Raw `config.backend` value, if set (unknown values are ignored). */
  config?: string | undefined
  /** Estimated engram count in the primary store (non-finite/negative treated as 0). */
  engramCount: number
  /** Whether a Postgres connection string is configured. */
  postgresConfigured: boolean
}

export interface BackendSelection {
  tier: BackendTier
  reason: BackendSelectionReason
  /** Desired tier when size wanted `'postgres'` without a connection string (fell back to `'sqlite'`). */
  wanted?: BackendTier
  engramCount: number
}

function asTier(value: string | undefined): BackendTier | null {
  if (!value) return null
  // Normalise case and whitespace so env/config overrides always win; unknown values return null.
  const v = value.trim().toLowerCase()
  return (BACKEND_TIERS as readonly string[]).includes(v) ? (v as BackendTier) : null
}

/** Resolve the storage tier (pure and total; never throws, reports fallbacks via `wanted`). */
export function resolveBackendTier(input: BackendSelectionInput): BackendSelection {
  const count = Number.isFinite(input.engramCount) && input.engramCount > 0
    ? Math.floor(input.engramCount)
    : 0

  const fromEnv = asTier(input.env)
  if (fromEnv) return { tier: fromEnv, reason: 'env-override', engramCount: count }

  const fromConfig = asTier(input.config)
  if (fromConfig) return { tier: fromConfig, reason: 'config-override', engramCount: count }

  // PGLite is never selected by size (WASM startup toll per invocation).
  if (count >= POSTGRES_MIN_ENGRAMS) {
    if (input.postgresConfigured) {
      return { tier: 'postgres', reason: 'size', engramCount: count }
    }
    return { tier: 'sqlite', reason: 'size', wanted: 'postgres', engramCount: count }
  }

  if (count >= SQLITE_MIN_ENGRAMS) {
    return { tier: 'sqlite', reason: 'size', engramCount: count }
  }

  return { tier: 'yaml', reason: 'size', engramCount: count }
}
