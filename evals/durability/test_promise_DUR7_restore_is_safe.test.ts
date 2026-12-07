// DUR-7: Restoring from backup enforces folder memory-off settings, refuses
// tampered snapshots unless explicitly overridden, and rebuilds derived indexes
// so search matches the restored store.
//
// `plur restore` is run from source in a child process, as at a terminal. The
// snapshot is planted in the documented layout (backups/engrams-<date>.yaml and
// its .sha256 file), so the eval says exactly what it holds:
//   in the snapshot only   the osprey memory
//   in the store now       the heron memory
// "Restored" is read by a FRESH engine on the same folder.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Plur } from '../../packages/core/src/index.js'
import { describeEachBackend, backendStore, type BackendStore, type EvalBackend } from '../helpers/backends.js'
import { storedMemory, writeRawStore } from '../helpers/corrections-inject-feedback-util.js'
import { plurAtTerminal } from '../helpers/extensions.js'
import { writeFolderMap } from '../helpers/privacy-folders-team-mcp.js'
import { useEmbedder } from '../helpers/store.js'
import { pathHarness, type PathHarness } from '../helpers/surface-paths.js'

const DATE = '2026-01-15'
const OLD = 'The ospreymarker runbook covers the database failover'
const NOW = 'The heronmarker runbook covers the cache failover'

let s: BackendStore | undefined
let h: PathHarness | undefined
let work: string | undefined
afterEach(async () => {
  await h?.close(); h = undefined
  await s?.close().catch(() => undefined); s = undefined
  if (work) rmSync(work, { recursive: true, force: true })
  work = undefined
})

async function open(backend: EvalBackend, folder: 'on' | 'off'): Promise<string> {
  s = await backendStore(backend)
  await s.plur.learn(NOW, { scope: 'global' })
  await s.plur.waitForIndex().catch(() => undefined)
  expect((await s.plur.recall('heronmarker runbook')).map(e => e.statement), 'precondition: search finds the memory saved now').toContain(NOW)
  const scratch = mkdtempSync(join(tmpdir(), 'plur-eval-dur7-'))
  writeRawStore(scratch, [storedMemory('ENG-2026-01-14-001', OLD, { strength: 0.7, lastUsedDaysAgo: 1 })])
  const bytes = readFileSync(join(scratch, 'engrams.yaml'))
  rmSync(scratch, { recursive: true, force: true })
  mkdirSync(join(s.dir, 'backups'), { recursive: true })
  const snapshot = join(s.dir, 'backups', `engrams-${DATE}.yaml`)
  writeFileSync(snapshot, bytes)
  writeFileSync(`${snapshot}.sha256`, `${createHash('sha256').update(bytes).digest('hex')}  engrams-${DATE}.yaml\n1 engrams\ntaken_at ${DATE}T09:00:00.000Z\n`)
  work = realpathSync(mkdtempSync(join(tmpdir(), 'plur-eval-dur7-work-')))
  writeFolderMap(s.dir, [{ path: work, plur: folder }])
  h = await pathHarness(s, { workdir: work })
  return snapshot
}
const restore = (...extra: string[]) => h!.cli(['restore', '--yes', '--date', DATE, ...extra])
const tamper = (snapshot: string) => writeFileSync(snapshot, readFileSync(snapshot, 'utf8').replace('ospreymarker', 'tamperedmarker'))
const said = (r: { status: number | null; stdout: string; stderr: string }) => `exit ${r.status}: ${(r.stderr + r.stdout).trim().slice(0, 400)}`
const onDisk = () => readFileSync(join(s!.dir, 'engrams.yaml'), 'utf8')

describe('DUR-7 restore respects an off folder and refuses a tampered snapshot', () => {
  it('in a folder where memory is off, restore changes nothing and says so', async () => {
    await open('yaml', 'off')
    const before = onDisk()
    const r = await restore()
    expect(onDisk() === before, `plur restore ran in a folder where memory is off and replaced the store (${said(r)})`).toBe(true)
    expect(r.status, `plur restore did nothing in that folder but reported success (${said(r)})`).not.toBe(0)
  })

  // "Explicitly overridden" means by me: --force alone is something an agent can type.
  it('a snapshot changed after it was taken is refused, and --force without a terminal does not override that', async () => {
    const snapshot = await open('yaml', 'on')
    tamper(snapshot)
    const before = readFileSync(join(s!.dir, 'engrams.yaml'))
    for (const [how, extra, o] of [['without --force', [], {}], ['with --force and no terminal', ['--force'], {}], ['with --force, no terminal and "yes" piped in', ['--force'], { input: 'yes\nyes\n' }]] as Array<[string, string[], { input?: string }]>) {
      const r = await h!.cli(['restore', '--yes', '--date', DATE, ...extra], o)
      expect(readFileSync(join(s!.dir, 'engrams.yaml')).equals(before), `a tampered snapshot was restored ${how} (${said(r)})`).toBe(true)
      expect(r.status, `a tampered snapshot was not restored ${how}, but the command reported success (${said(r)})`).not.toBe(0)
    }
  })

  it('a tampered snapshot with --force at my terminal: restored after my yes, untouched after a no', async () => {
    const snapshot = await open('yaml', 'on')
    tamper(snapshot)
    const before = readFileSync(join(s!.dir, 'engrams.yaml'))
    const env = { ...process.env, PLUR_PATH: s!.dir, PLUR_DISABLE_EMBEDDINGS: '1', PLUR_NO_UPDATE_CHECK: '1', PLUR_TELEMETRY: '' }
    const force = (answer: string) => plurAtTerminal(['restore', '--yes', '--force', '--date', DATE], { env, cwd: work!, answer })
    const no = await force('no')
    expect(readFileSync(join(s!.dir, 'engrams.yaml')).equals(before), `a tampered snapshot was restored at a terminal without my yes (${said(no)})`).toBe(true)
    const yes = await force('yes')
    expect(onDisk(), `after my yes at a terminal the tampered snapshot should be restored (${said(yes)})`).toContain('tamperedmarker')
  }, 180_000)

  it('a snapshot whose checksum file is gone is refused', async () => {
    const snapshot = await open('yaml', 'on')
    rmSync(`${snapshot}.sha256`)
    const before = onDisk()
    const r = await restore()
    expect(existsSync(snapshot), 'precondition: the snapshot itself is still there').toBe(true)
    expect(onDisk() === before && r.status !== 0, `a snapshot that cannot be checked was restored without --force (${said(r)})`).toBe(true)
  })
})

describeEachBackend('DUR-7 after a restore, search matches the restored store', ({ backend }) => {
  it('finds what the snapshot holds and not what it does not', async () => {
    await open(backend, 'on')
    const r = await restore()
    expect(r.status, `precondition: an intact snapshot is restored (${said(r)})`).toBe(0)
    useEmbedder('off')
    const fresh = new Plur({ path: s!.dir, autoDiscover: false })
    try {
      await fresh.ready()
      await fresh.waitForIndex().catch(() => undefined)
      const find = async (q: string) => (await fresh.recall(q, { limit: 10 })).map(e => e.statement)
      const old = await find('ospreymarker runbook failover')
      expect(old, `after the restore, search does not find the memory the snapshot holds; it returned ${JSON.stringify(old)}`).toContain(OLD)
      const now = await find('heronmarker runbook failover')
      expect(now, 'after the restore, search still returns a memory the restored store does not hold (a stale index)').not.toContain(NOW)
    } finally {
      await (fresh as any).pgliteAdapter?.close?.()
      try { (fresh as any).indexedStorage?.close?.() } catch { /* already closed */ }
      fresh.close()
    }
  })
})
