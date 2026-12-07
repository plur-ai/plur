import { existsSync } from 'fs'
import { join } from 'path'
import { plurRoot } from './plur-home.js'
import { makeStoreDir, registerStoreRoot } from './store-access.js'

export interface PlurPaths {
  root: string
  engrams: string
  episodes: string
  /** Persisted tension records. */
  tensions: string
  /** What was forgotten by content, as fingerprints. Not synced. */
  suppressions: string
  candidates: string
  packs: string
  exchange: string
  config: string
  db: string
  /** PGLite data directory (opt-in via backend: pglite). */
  pglite: string
}

export function detectPlurStorage(explicitPath?: string): PlurPaths {
  const root = plurRoot(explicitPath)

  registerStoreRoot(root)
  if (!existsSync(root)) makeStoreDir(root)
  const packsDir = join(root, 'packs')
  if (!existsSync(packsDir)) makeStoreDir(packsDir)

  return {
    root,
    engrams: join(root, 'engrams.yaml'),
    episodes: join(root, 'episodes.yaml'),
    tensions: join(root, 'tensions.yaml'),
    suppressions: join(root, 'suppressions.yaml'),
    candidates: join(root, 'candidates.yaml'),
    packs: packsDir,
    exchange: join(root, 'exchange'),
    config: join(root, 'config.yaml'),
    db: join(root, 'engrams.db'),
    pglite: join(root, 'store.pglite'),
  }
}
