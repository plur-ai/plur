import { describeOutboxForSession, type FolderPolicy, type Plur } from '@plur-ai/core'
import { outboxMayHaveEntries } from './hook-outbox-flush.js'

/** Optional diagnostics must not discard successfully injected memory. */
export async function cachedServerLines(plur: Plur, dir: string, policy: FolderPolicy): Promise<string[]> {
  let lines: string[]
  try { lines = await plur.serverSessionLines(dir, policy) }
  catch { lines = ['PLUR → server · ⚠ cached status could not be read; run plur doctor'] }
  return [...lines, ...await outboxLines(plur)]
}

/**
 * The queued team writes, as plur_session_start says them (#1969): one line
 * per reason a write will not deliver, with the step that resolves it, and the
 * retry wording only for writes waiting on the server. Cheap when nothing is
 * queued (no store parse); an error gives no lines.
 */
async function outboxLines(plur: Plur): Promise<string[]> {
  try {
    if (!outboxMayHaveEntries(plur.storageRoot)) return []
    return describeOutboxForSession(await plur.outboxSummary(), { retryHint: 'the next session start or `plur outbox --flush`' })
  } catch {
    return []
  }
}
