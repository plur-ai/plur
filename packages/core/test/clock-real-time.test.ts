/**
 * What the `now` option does not drive: locks and backups keep real time.
 *
 * A test clock is usually frozen far from today. If the lock code or the
 * backup line read it, a lock taken a moment ago would look ten years old (or
 * ten years early) and a snapshot written today would be named for another
 * decade and rotated out. Each case runs with the clock ten years in the past
 * and ten years in the future.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, existsSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Plur } from '../src/index.js'
import { withAsyncLock } from '../src/store/async-lock.js'
import { listBackups, maybeDailyBackup, _resetBackupProcessState } from '../src/backup.js'

const TEN_YEARS_MS = 10 * 365 * 86_400_000
const CLOCKS: Array<[string, () => Date]> = [
  ['ten years in the past', () => new Date(Date.now() - TEN_YEARS_MS)],
  ['ten years in the future', () => new Date(Date.now() + TEN_YEARS_MS)],
]

/** The key `Plur` locks on for a write (see concurrency-write-path.test.ts). */
function lockKey(p: Plur): string {
  const loc = p.primaryStore.location
  if (loc === null) throw new Error('this test needs a store with a filesystem location')
  return loc
}

const realDay = (): string => new Date().toISOString().slice(0, 10)

describe.each(CLOCKS)('with the clock frozen %s', (_name, frozenAt) => {
  let dir: string
  let plur: Plur
  let clockDay: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'plur-clock-real-'))
    _resetBackupProcessState()
    const at = frozenAt()
    clockDay = at.toISOString().slice(0, 10)
    plur = new Plur({ path: dir, now: at })
  })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

  it('two concurrent saves both land, stamped by the clock', async () => {
    const [a, b] = await Promise.all([
      plur.learn('The deploy runbook lives in the ops wiki', { scope: 'global' }),
      plur.learn('The staging database lives on host bravo', { scope: 'global' }),
    ])
    expect(a.id).not.toBe(b.id)
    const stored = await plur.list()
    expect(stored.map(e => e.id).sort()).toEqual([a.id, b.id].sort())
    for (const e of stored) expect(e.created_at!.slice(0, 10)).toBe(clockDay)
  })

  it('a lock taken now is waited for, not judged stale and stolen', async () => {
    let holderDone = false
    let saved = false
    const holding = withAsyncLock(lockKey(plur), async () => {
      await new Promise(r => setTimeout(r, 400))
      // Still ours: the save has not run behind the lock's back.
      expect(saved).toBe(false)
      holderDone = true
    })
    // Let the holder publish its lock file before the save contends for it.
    await new Promise(r => setTimeout(r, 50))
    expect(existsSync(lockKey(plur) + '.lock')).toBe(true)
    const saving = plur.learn('The deploy runbook lives in the ops wiki', { scope: 'global' }).then(e => { saved = true; return e })

    await holding
    expect(holderDone).toBe(true)
    const engram = await saving
    expect((await plur.getById(engram.id))?.statement).toBe('The deploy runbook lives in the ops wiki')
  })

  it("today's backup is named for the real day and is not rotated out as old", async () => {
    // A store with a full line of real, older snapshots: one per day for the
    // last 20 real days, each of a store that grew by one memory.
    const seed = new Plur({ path: dir })
    const DAY_MS = 86_400_000
    for (let back = 20; back >= 1; back--) {
      await seed.learn(`Seed fact number ${back} about the billing system`, { scope: 'global' })
      _resetBackupProcessState()
      maybeDailyBackup(dir, join(dir, 'engrams.yaml'), new Date(Date.now() - back * DAY_MS))
    }
    const before = realDay()
    // The seeding writes took today's snapshot themselves. Remove it, so the
    // frozen-clock write below is the one that has to take it.
    for (const b of listBackups(dir).filter(x => x.stamp >= before)) {
      rmSync(b.path, { force: true })
      rmSync(`${b.path}.sha256`, { force: true })
    }
    expect(listBackups(dir).map(b => b.stamp)).not.toContain(before)
    _resetBackupProcessState()

    // A write through the frozen-clock instance takes the daily snapshot.
    await plur.learn('The deploy runbook lives in the ops wiki', { scope: 'global' })
    const after = realDay()

    const stamps = listBackups(dir).map(b => b.stamp)
    expect([before, after]).toContain(stamps[0])
    expect(stamps).not.toContain(clockDay)
    // And it survives the next write's rotation.
    _resetBackupProcessState()
    await plur.learn('The staging database lives on host bravo', { scope: 'global' })
    expect([before, after]).toContain(listBackups(dir).map(b => b.stamp)[0])
  })
})
