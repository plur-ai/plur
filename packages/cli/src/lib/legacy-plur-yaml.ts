import { lstatSync, readFileSync, unlinkSync } from 'fs'
import { basename, dirname, join } from 'path'
import { isDeepStrictEqual } from 'util'
import yaml from 'js-yaml'
import { atomicWrite, currentWindowsAccount, findProjectConfigPath, loadGitScopeSources, projectRemoteSuppressedNotice, resolveFolderPolicy, ServerStoreEntrySchema } from '@plur-ai/core'
import { backupWriter } from '../enterprise/backup.js'
import { gitFileTracked } from './git-tracked.js'

type Outcome = 'none' | 'other-server' | 'deleted' | 'stripped' | 'tracked-token' | 'symlink-skipped' | 'unknown-tracking'
const fields = ['remote_url', 'remote_token', 'remote_scopes']
const generatedComment = '# remote_token is sensitive — keep .plur.yaml in .gitignore.'

function originOf(url: unknown): string | null {
  try { return typeof url === 'string' ? new URL(url).origin : null } catch { return null }
}

/** Remove only old installer fields, with a private backup before any edit. */
export function cleanupLegacyPlurYaml(dir: string, deps: {
  isTracked: (path: string) => boolean | null; now: () => Date; backupRoot: string
  /** Origins of the registered servers. When given, only a link to one of
   * them is removed; a link to any other server is this project's own. */
  servedOrigins?: ReadonlySet<string>
}): { path: string | null; outcome: Outcome; holdsToken?: true } {
  const path = findProjectConfigPath(dir)
  if (!path) return { path, outcome: 'none' }
  const stat = lstatSync(path)
  if (stat.isSymbolicLink()) return { path, outcome: 'symlink-skipped' }
  if (!stat.isFile() || stat.nlink !== 1) throw new Error('Legacy project configuration is not a private regular file')
  const snapshot = readFileSync(path)
  const parsed = yaml.load(snapshot.toString('utf8'))
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { path, outcome: 'none' }
  const record = parsed as Record<string, unknown>
  if (!fields.some(key => Object.hasOwn(record, key))) return { path, outcome: 'none' }
  const tracked = deps.isTracked(path)
  if (tracked === null) return { path, outcome: 'unknown-tracking', ...(Object.hasOwn(record, 'remote_token') ? { holdsToken: true as const } : {}) }
  if (tracked) return { path, outcome: Object.hasOwn(record, 'remote_token') ? 'tracked-token' : 'none' }
  if (deps.servedOrigins && !deps.servedOrigins.has(originOf(record.remote_url) ?? '')) return { path, outcome: 'other-server' }
  // Old installers wrote plain top-level keys. Preserve all other bytes;
  // verify the parsed result before touching unfamiliar YAML layouts.
  let dropping = false
  const kept = snapshot.toString('utf8').split(/(?<=\n)/).filter(line => {
    if (line.trimEnd() === generatedComment) return false
    if (/^(remote_url|remote_token|remote_scopes):(?:\s|$)/.test(line)) { dropping = true; return false }
    if (dropping && (/^[ \t]/.test(line) || /^-\s/.test(line))) return false
    if (line.trim()) dropping = false
    return true
  }).join('')
  const expected = { ...record }; for (const key of fields) delete expected[key]
  const remaining = yaml.load(kept) ?? {}
  if (!isDeepStrictEqual(remaining, expected)) throw new Error('Legacy project configuration has an unsupported layout; left unchanged')
  const backup = backupWriter(join(deps.backupRoot, deps.now().toISOString().replace(/[:.]/g, '-')), {
    platform: process.platform, account: currentWindowsAccount(process.env),
  })
  backup(path, snapshot)
  // Recheck the index before the final snapshot comparison: Git can take
  // time, during which an editor may change this file.
  if (deps.isTracked(path) !== false) return { path, outcome: 'unknown-tracking' }
  const current = lstatSync(path)
  if (current.isSymbolicLink() || current.ino !== stat.ino || current.dev !== stat.dev || current.nlink !== 1 || !readFileSync(path).equals(snapshot)) {
    throw new Error('Legacy project configuration changed during cleanup; left unchanged')
  }
  if (!kept.trim()) { unlinkSync(path); return { path, outcome: 'deleted' } }
  atomicWrite(path, kept, { secret: true })
  return { path, outcome: 'stripped' }
}

// Only whether the file is committed matters here, so a .plur.yaml in a
// subfolder of the repository (a monorepo package) gets an answer too.
function gitTracked(path: string): boolean | null {
  return gitFileTracked(dirname(path), basename(path), 2000, { requireOwnTopLevel: false })
}

/** Advisory only. Never print file contents or an exception carrying a token. */
export function cleanupLegacyProjectAtSessionStart(dir: string, storageRoot: string): string[] {
  try {
    // Normalization supplies default enterprise blocks and expands scopes;
    // only the explicit persisted registration is evidence of installation.
    const config = yaml.load(readFileSync(join(storageRoot, 'config.yaml'), 'utf8')) as { stores?: unknown } | null
    const registered = (Array.isArray(config?.stores) ? config.stores : []).filter(store => store && typeof store === 'object' &&
      typeof store.url === 'string' && store.url.length > 0 && Object.hasOwn(store, 'enterprise') &&
      store.enterprise && typeof store.enterprise === 'object' && !Array.isArray(store.enterprise) &&
      ServerStoreEntrySchema.safeParse(store).success)
    if (registered.length === 0) return []
    const servedOrigins = new Set(registered.map(store => originOf(store.url)).filter((o): o is string => o !== null))
    const result = cleanupLegacyPlurYaml(dir, { isTracked: gitTracked, now: () => new Date(), backupRoot: join(storageRoot, 'backups'), servedOrigins })
    if (result.outcome === 'unknown-tracking' && result.holdsToken) {
      const unsure = 'A .plur.yaml here contains a server token and git cannot tell whether it is committed, so it was left in place — remove remote_token from it, and ask your PLUR admin to revoke the token if the file was shared.'
      process.stderr.write(`[plur] ${unsure}\n`)
      return [unsure]
    }
    if (result.outcome === 'other-server') {
      // The link is this project's own. Said in the session only when git's
      // default keeps it from being searched; else one line for the terminal.
      const policy = resolveFolderPolicy(dir, { root: storageRoot, readOnly: true, gitScopes: loadGitScopeSources(storageRoot) })
      const suppressed = projectRemoteSuppressedNotice(policy, dirname(result.path!), storageRoot)
      process.stderr.write(suppressed ? `${suppressed}\n`
        : '[plur] The .plur.yaml here names a team server that is not registered on this machine; it was left as it is.\n')
      return suppressed ? [suppressed] : []
    }
    if (result.outcome !== 'tracked-token') return []
    const warning = 'A tracked .plur.yaml in this repo contains a server token — ask your PLUR admin to revoke it.'
    // Emit before injection as well: a later injection failure must not hide
    // this actionable warning. Successful hooks also include it in context.
    process.stderr.write(`[plur] ${warning}\n`)
    return [warning]
  } catch {
    process.stderr.write('[plur] Old project configuration could not be cleaned up; it was left for manual review.\n')
    return []
  }
}
