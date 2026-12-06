import type { Migration } from './types.js'
import { migration as recompute } from './20260813-006-recompute-content-hashes.js'

/**
 * Recompute `content_hash` under the normalizer that keeps comparisons and
 * signs (v3). The rules are 006's. The statement itself is left as it is, so
 * checkpoints and session manifests made before still hold. down() is a
 * no-op: every reader also accepts the older hash.
 */
export const migration: Migration = {
  ...recompute,
  id: '20261206-007-recompute-content-hashes-v3',
  description: 'Recompute content_hash so that "> 1%" and "< 1%" are two statements',
}
