import type { LearnDelivery } from './index.js'
import type { GitScopeOutcome, LocalReason, UnknownReason } from './git-origin.js'
import type { DiscoveryStatus } from './server-discovery.js'
import { collapseLineTerminators } from './sanitize.js'

/** The public recovery entry point shared by status messages and the installer. */
export const ENTERPRISE_SETUP_COMMAND = 'plur-enterprise init'

export function enterpriseRecoveryHint(host: string): string {
  return `run \`${ENTERPRISE_SETUP_COMMAND}\` again — it adds a new key for this device and sends the queued saves (server: ${host})`
}

export interface SaveDestinationInput {
  delivery: LearnDelivery
  scope: string
  server?: string
  shared: boolean
  /** The server took it and waits for an admin's approval: recall returns nothing until then. */
  heldForReview?: boolean
  folder?: GitScopeOutcome | null
  unauthorizedOn?: string
  queuedReason?: string
  /** A known local-write reason takes precedence over a folder default. */
  localReason?: string
  /** It left, or will leave, as a draft: the server keeps it for review. */
  waitsForReview?: boolean
}

const localReasons: Record<LocalReason, string> = {
  'no-remote': 'this repo has no origin remote',
  'not-company-host': 'this repo is not on a configured code host',
  'not-company-gitlab': 'this repo is not on the company GitLab',
  'no-scope-for-project': 'this repo has no team scope',
  'untrusted-origin': 'this repo is not trusted, so its team scope is not used',
}
const unknownReasons: Record<UnknownReason, string> = {
  'git-unreadable': 'git could not be read',
  'scopes-unavailable': "the server's scope list is unavailable",
  'cache-stale': 'the scope list is out of date',
  'ambiguous-mapping': 'two scopes claim this project',
  'disagreeing-roots': 'the open folders save to different places',
}

function describeLocalFolder(folder: Extract<GitScopeOutcome, { kind: 'local' }>): string {
  if (folder.reason === 'not-company-host' && folder.host) {
    return `${folder.host} is not a configured code host`
  }
  return localReasons[folder.reason]
}

/** Describe actual delivery; a configured server is never evidence of a save. */
export function formatSaveDestination(i: SaveDestinationInput): string {
  if (i.delivery === 'remote' && i.heldForReview && !i.waitsForReview) return `sent to ${i.scope} (server), held for review: recall finds it once an admin approves it`
  if (i.delivery === 'remote') return `saved to ${i.scope} (server)${i.waitsForReview ? ', waiting for review there' : ''}`
  if (i.delivery === 'outbox') return `queued for ${i.scope} — not on the server yet: ${i.queuedReason ?? 'waiting to be sent'}${i.waitsForReview ? ' It is a draft, waiting for review.' : ''}`
  const local = 'saved on this laptop only'
  if (i.unauthorizedOn) return `${local} — ${i.scope} is not granted to you on ${i.unauthorizedOn}`
  if (i.localReason) return `${local} — ${i.localReason}`
  // An explicit shared target is not explained by an unrelated repo default.
  if (i.shared) return `${local} — no server store for ${i.scope}`
  if (i.folder?.kind === 'local') return `${local} — ${describeLocalFolder(i.folder)}`
  if (i.folder?.kind === 'unknown') return `${local} — could not tell this repo's team scope (${unknownReasons[i.folder.reason]})`
  return local
}

/** Host and port of a url; '' when it is not one. */
const hostOf = (url: string): string => { try { return new URL(url).host } catch { return '' } }

export interface ServerSessionState {
  host: string
  /** Say which server the line is about: set when there is more than one. */
  named?: boolean
  username?: string
  status: DiscoveryStatus | 'never'
  target: GitScopeOutcome | { kind: 'map'; scope: string } | null
  queued?: { count: number; since: string; needsAction: boolean; reason?: string }
  keyExpiresAt?: string | null
  now?: number
  /** A configured destination that cannot accept writes. */
  writeWarning?: string
}

/** Cached status only: no probe, token, raw server error or memory text. */
export function formatServerSessionLine(s: ServerSessionState): string {
  const name = s.username ? ` as ${collapseLineTerminators(s.username).slice(0, 80)}` : ''
  let line = `PLUR → ${(s.named && hostOf(s.host)) || 'server'}${name} · `
  const target = s.target
  const retained = s.writeWarning ? ` — ${s.writeWarning}`
    : target?.kind === 'scope' || target?.kind === 'map'
      ? ` — saves still target ${target.scope}; delivery may be queued` : target?.kind === 'unknown' && target.reason === 'disagreeing-roots' ? ' — name a scope with each save' : ' — saving on this laptop only'
  if (s.status === 'not_synced') {
    line += "⚠ your account is not on the server's member list yet" + retained
  } else if (s.status === 'auth_failed') {
    line += `⚠ the server rejected your key${retained}; run ${ENTERPRISE_SETUP_COMMAND} again`
  } else if (s.writeWarning) {
    line += `⚠ ${s.writeWarning}`
  } else if (target?.kind === 'unknown' && target.reason === 'disagreeing-roots') {
    line += `⚠ ${unknownReasons[target.reason]}${target.choices?.length ? ` (${target.choices.join(', ')})` : ''} — name a scope with each save`
  } else if (target?.kind === 'unknown') {
    line += `⚠ could not tell where saves go (${unknownReasons[target.reason]}) — saving on this laptop only`
  } else if (target?.kind === 'scope' || target?.kind === 'map') {
    line += `saving to ${target.scope}`
  } else if (target?.kind === 'local') {
    line += `saving on this laptop only — ${localReasons[target.reason]}`
  } else {
    line += 'saving on this laptop only'
  }
  if (s.queued && s.queued.count > 0) {
    const q = s.queued
    line += ` · ${q.count} ${q.count === 1 ? 'save' : 'saves'} waiting since ${q.since} — `
    // A rejected key is fixed by setup; any other reason by the step the
    // outbox lines give (#1969), so setup is not offered for it.
    line += q.needsAction
      ? (q.reason ?? `key rejected; run ${ENTERPRISE_SETUP_COMMAND} again`)
      : 'server unreachable; they retry automatically'
  }
  if (s.keyExpiresAt !== null) {
    const expires = s.keyExpiresAt === undefined ? NaN : Date.parse(s.keyExpiresAt)
    const remaining = expires - (s.now ?? Date.now())
    if (!Number.isFinite(expires)) line += ' · key expiry unknown'
    else if (remaining <= 0) line += ` · key expired ${new Date(expires).toISOString().slice(0, 10)} — run ${ENTERPRISE_SETUP_COMMAND} again`
    else if (remaining <= 14 * 86_400_000) line += ` · key expires in ${Math.ceil(remaining / 86_400_000)} days`
  }
  if (target?.kind === 'local' && s.status === 'ok') line += ' — to share it: plur folders set . --scope <scope>'
  return line
}
