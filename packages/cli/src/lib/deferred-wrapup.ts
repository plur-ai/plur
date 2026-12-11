import { existsSync, readdirSync, readFileSync, renameSync, unlinkSync } from 'fs'
import { join } from 'path'
import { SESSION_FILE_MAX_AGE_MS, type Plur } from '@plur-ai/core'
import { pidAlive } from './hook-runtime.js'

/**
 * Shared checkpoint metadata formatters and deferred wrap-up recovery for
 * sessions that ended without `plur_session_end`.
 */

/** Format elapsed minutes between ISO timestamps (e.g. `1h 15m` or `12m`). */
export function formatCheckpointDuration(
  startedAt: unknown,
  endedAt: unknown,
  fallback = '',
): string {
  const started = typeof startedAt === 'string' && startedAt ? new Date(startedAt).getTime() : NaN
  const ended = typeof endedAt === 'number'
    ? endedAt
    : (typeof endedAt === 'string' && endedAt ? new Date(endedAt).getTime() : NaN)
  if (Number.isNaN(started) || Number.isNaN(ended)) return fallback
  const durationMin = Math.max(0, Math.round((ended - started) / 60000))
  return durationMin >= 60
    ? `${Math.floor(durationMin / 60)}h ${durationMin % 60}m`
    : `${durationMin}m`
}

/** Last two path segments of a checkpoint working directory, or empty string. */
export function formatCheckpointProject(cwd: unknown): string {
  if (typeof cwd !== 'string' || !cwd) return ''
  return cwd.split('/').slice(-2).join('/')
}

/**
 * Deferred wrap-up: capture sessions that ended without wrap-up from checkpoints left in
 * `<store>/sessions/`. A checkpoint of a folder that is `on` is removed only after a durable
 * capture (PlurSpec/R2CLI.lean §2, `removed_only_after_capture`); corrupt ones are renamed
 * aside; recently touched ones, or ones keyed by a live pid, are left alone.
 */
export function processDeferredWrapups(
  plur: Pick<Plur, 'capture' | 'resolveFolderPolicy'> & Partial<Pick<Plur, 'remoteOnlyFolder'>>,
  root: string,
  now: number = Date.now(),
  isAlive: (pid: number) => boolean = pidAlive,
): string | null {
  const sessionsDir = join(root, 'sessions')
  if (!existsSync(sessionsDir)) return null
  if (plur.remoteOnlyFolder?.()) return null

  const notices: string[] = []
  try {
    const files = readdirSync(sessionsDir).filter(f => f.endsWith('.checkpoint.json'))
    const staleMin = parseInt(process.env.PLUR_CHECKPOINT_STALE_MIN ?? '5', 10)
    const STALE_THRESHOLD_MS = Math.max(1, staleMin) * 60 * 1000

    for (const file of files) {
      const path = join(sessionsDir, file)
      const key = file.slice(0, -'.checkpoint.json'.length)
      let checkpoint: Record<string, unknown>
      let lastCheckpoint: number
      try {
        checkpoint = JSON.parse(readFileSync(path, 'utf8'))
        lastCheckpoint = new Date(checkpoint.last_checkpoint as string).getTime()
        if (!checkpoint || typeof checkpoint !== 'object' || Number.isNaN(lastCheckpoint)) throw new Error('corrupt')
      } catch {
        // Keep unparseable bytes out of the scan so they are not re-reported forever.
        try { renameSync(path, `${path}.corrupt`) } catch { /* leave it */ }
        continue
      }

      if (now - lastCheckpoint < STALE_THRESHOLD_MS) continue
      if (/^\d+$/.test(key) && isAlive(Number(key))) continue

      const durationStr = formatCheckpointDuration(checkpoint.started_at, lastCheckpoint, '?m')
      const project = formatCheckpointProject(checkpoint.cwd)
      const where = project ? `, ${project}` : ''
      const facts = `${durationStr}, ${checkpoint.stop_count ?? 0} responses${where}`

      // Saved only for a folder that is on; remote-only orphans are dropped so
      // their timeline is never kept on this machine.
      const from = typeof checkpoint.cwd === 'string' && checkpoint.cwd ? checkpoint.cwd : null
      let mode: string | null = null
      try { if (from) mode = plur.resolveFolderPolicy(from).mode } catch { /* not known: waits */ }
      if (mode !== 'on') {
        if (mode === 'remote-only' || now - lastCheckpoint > SESSION_FILE_MAX_AGE_MS) {
          try { unlinkSync(path) } catch { /* gone */ }
        }
        continue
      }

      // Durable FIRST: only a successful capture licenses the unlink.
      try {
        plur.capture(
          `Session ended without wrap-up (${facts}); recovered at the next session start.`,
          {
            channel: 'hook',
            agent: 'claude-code',
            session_id: typeof checkpoint.session_id === 'string' ? checkpoint.session_id : key,
            tags: ['session-end', 'deferred-wrapup'],
          },
        )
      } catch (err: unknown) {
        process.stderr.write(`[plur] deferred wrap-up: capture failed, keeping ${file}: ${(err as Error)?.message ?? err}\n`)
        continue
      }
      try { unlinkSync(path) } catch { /* captured; leftover is re-captured at worst */ }
      notices.push(`Previous session (${facts}) ended without wrap-up.`)
    }
  } catch {
    return null
  }

  if (notices.length === 0) return null
  return `[PLUR] ${notices.join(' ')}\nConsider running plur_session_end with engram_suggestions when this session ends.`
}
