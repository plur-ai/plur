import { chmodSync, statSync } from 'fs'
import { detectSecrets } from './secrets.js'

/** A quoted or TOML value under a key that names a credential. A `${VAR}` reference is not one. */
const NAMED_CREDENTIAL = /["']?[\w-]*(?:token|secret|password|api[_-]?key|authorization|jwt)["']?\s*[:=]\s*["'](?!\$|["'])/i

export function holdsCredential(text: string): boolean {
  return NAMED_CREDENTIAL.test(text) || detectSecrets(text).length > 0
}

/**
 * Before a tool's config file is written with `text`: the mode to create it
 * with, 0600 when the text holds a credential, else undefined (the default).
 * A file that is already there and looser is tightened now, so a writer that
 * keeps its mode, and a copy made of it, are owner-only too.
 */
export function credentialFileMode(path: string, text: string): 0o600 | undefined {
  if (!holdsCredential(text)) return undefined
  if (process.platform !== 'win32') {
    try {
      const mode = statSync(path).mode & 0o7777
      if ((mode & 0o077) !== 0) chmodSync(path, mode & 0o700)
    } catch { /* no file yet, or not ours to change */ }
  }
  return 0o600
}
