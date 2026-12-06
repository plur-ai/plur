import { existsSync, mkdirSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'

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
  const root = explicitPath
    || process.env.PLUR_PATH
    || join(homedir(), '.plur')

  if (!existsSync(root)) mkdirSync(root, { recursive: true })
  const packsDir = join(root, 'packs')
  if (!existsSync(packsDir)) mkdirSync(packsDir, { recursive: true })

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
