import { formatSaveDestination, resolveScopeTarget, type Plur } from '@plur-ai/core'
import { createPlur, type GlobalFlags } from '../plur.js'
import { shouldOutputJson, outputJson, outputText, exit } from '../output.js'
import { deriveFlags, parseFlags, type FlagSpec } from '../lib/parse-flags.js'

export const FLAG_SPEC = {
  yes: { flag: '--yes', kind: 'boolean' },
  only: { flag: '--only', kind: 'strings' },
  includePrivate: { flag: '--include-private', kind: 'boolean' },
} as const satisfies FlagSpec

export const { FLAGS, FLAGS_WITH_VALUES } = deriveFlags(FLAG_SPEC)

/**
 * A row whose stored visibility is `private` is listed apart and not sent
 * unless `--include-private` is given. Stored `private` is either the user's
 * own mark or the default earlier versions wrote on every row, and nothing on
 * the row tells the two apart — so the command says exactly that, once.
 */
const PRIVATE_REASON = 'marked private, or saved before this version (PLUR cannot tell which) — skipped unless --include-private is given'
function privateSentence(count: number): string {
  return count === 1
    ? '1 memory is marked private or was saved before this version (PLUR cannot tell which); it is skipped unless --include-private is given.'
    : `${count} memories are marked private or were saved before this version (PLUR cannot tell which); they are skipped unless --include-private is given.`
}

/** Init refreshes discovery before asking how many primary rows can be offered. */
export async function countUploadCandidates(plur: Plur, scopes: string[]): Promise<number> {
  const stores = (await plur.listStores()).map(store => ({ ...store }))
  const writable = scopes.filter(scope => {
    const target = resolveScopeTarget(scope, stores)
    return target.kind === 'remote' && target.writable
  })
  // What a plain `plur upload` would send: a row marked private is not part of it.
  return (await plur.listUploadCandidates(writable)).filter(row => row.proposed !== null && row.private !== true).length
}

export async function run(args: string[], flags: GlobalFlags): Promise<void> {
  const parsed = parseFlags(args, FLAG_SPEC, { rejectFlagAsValue: false })
  if (parsed.unknown.length > 0) exit(1, `Unknown upload argument: ${parsed.unknown[0]}`)
  if (parsed.positionals.length > 0) exit(1, `Unknown upload argument: ${parsed.positionals[0]}`)
  if (parsed.error) exit(1, '--only needs a comma-separated list of memory ids')
  if (parsed.values.only.length > 1) exit(1, 'Unknown upload argument: --only')
  const yes = parsed.values.yes
  const includePrivate = parsed.values.includePrivate
  let only: string[] | undefined
  if (parsed.values.only.length === 1) {
    const value = parsed.values.only[0]
    if (!value || value.split(',').some(id => !id.trim() || id.trim().startsWith('-'))) exit(1, '--only needs a comma-separated list of memory ids')
    only = [...new Set(value.split(',').map(id => id.trim()))]
  }
  // Preview must not discover/register a project store or mutate primary rows.
  let plur: Plur, candidates: Awaited<ReturnType<Plur['listUploadCandidates']>>
  try {
    plur = createPlur(flags, { readonly: !yes, autoDiscover: false })
    const stores = (await plur.listStores()).map(store => ({ ...store }))
    const scopes = stores.filter(store => {
      const target = resolveScopeTarget(store.scope, stores)
      return target.kind === 'remote' && target.writable
    }).map(store => store.scope)
    candidates = await plur.listUploadCandidates(scopes)
  } catch {
    throw new Error('Could not read local upload candidates; check the primary store, configuration and folder policy')
  }
  if (only?.some(id => !candidates.some(row => row.id === id))) exit(1, '--only includes an id that is not an active primary-store memory')
  const eligible = candidates.filter(row => row.proposed !== null && (!only || only.includes(row.id)))
  // Held back unless this run opts in: never passed to uploadLocal otherwise.
  const heldPrivate = includePrivate ? [] : eligible.filter(row => row.private === true)
  const proposals = eligible.filter(row => !heldPrivate.includes(row))
  const notSent = candidates.filter(row => !eligible.includes(row)).map(row => ({ id: row.id,
    reason: row.proposed === null ? 'stays local — no authorized scope' : 'not selected' }))
  for (const row of heldPrivate) notSent.push({ id: row.id, reason: PRIVATE_REASON })
  const counts = { sent: 0, queued: 0, already_on_server: 0, held_for_review: 0, already_waiting_for_review: 0, demoted_secret: 0, failed: 0 }
  const results = (yes ? (await plur.uploadLocal(proposals.map(row => row.id), { includePrivate })).results : []).map(result => {
    const scope = candidates.find(row => row.id === result.id)!.scope
    const destination = result.outcome === 'held_for_review' ? `received by ${scope} — held for review, not active yet`
      : result.outcome === 'already_waiting_for_review' ? `already waiting for review in ${scope} — nothing new was added`
      : result.outcome === 'failed' && result.error?.startsWith('Not sent: ') ? result.error
      : result.outcome === 'failed' ? 'upload not confirmed — inspect the outbox before retrying'
      : result.outcome === 'skipped_private' ? 'kept on this machine — marked private'
      : formatSaveDestination({ scope, shared: true,
        delivery: result.outcome === 'queued' ? 'outbox' : result.outcome === 'demoted_secret' ? 'local' : 'remote',
        ...(result.outcome === 'demoted_secret' ? { localReason: 'sensitive content was kept local' } : {}),
      })
    return { ...result, destination }
  })
  for (const result of results) {
    // The row became private after it was listed: core refused it, nothing was sent.
    if (result.outcome === 'skipped_private') { notSent.push({ id: result.id, reason: PRIVATE_REASON }); continue }
    counts[result.outcome]++
    if (result.outcome !== 'sent' && result.outcome !== 'already_on_server') {
      const reason = { queued: 'queued — not delivered yet', held_for_review: 'held for review — not active yet',
        already_waiting_for_review: 'already waiting for review — not active yet',
        demoted_secret: 'kept local — sensitive content', failed: 'failed — inspect the outbox before retrying' }[result.outcome]
      notSent.push({ id: result.id, reason })
    }
  }
  const summary = `${proposals.length} of ${candidates.length} memories can go to a team scope`
  const skippedPrivate = heldPrivate.map(row => ({ id: row.id, scope: row.scope, statement: row.statement }))
  if (shouldOutputJson(flags)) {
    outputJson({ preview: !yes, summary, proposals, results, counts, not_sent: notSent,
      skipped_private: skippedPrivate, ...(heldPrivate.length ? { skipped_private_note: privateSentence(heldPrivate.length) } : {}) })
  } else {
    outputText(summary)
    for (const row of proposals) outputText(`${row.id} → ${row.proposed}: ${row.statement}`)
    if (heldPrivate.length) {
      outputText(privateSentence(heldPrivate.length))
      for (const row of heldPrivate) outputText(`${row.id} (private, not sent) → ${row.proposed}: ${row.statement}`)
    }
    for (const result of results) outputText(`${result.id}: ${result.destination}`)
    if (!yes) outputText('Preview only. Run plur upload --yes to send these memories; --only <id,…> limits the selection.')
    outputText(Object.entries(counts).map(([name, count]) => `${name}: ${count}`).join(', '))
    // The private rows were listed above, with the sentence that explains them.
    for (const row of notSent) if (!heldPrivate.some(held => held.id === row.id)) outputText(`${row.id}: ${row.reason}`)
  }
  if (counts.failed) process.exitCode = 1
}
