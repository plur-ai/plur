// `plur restore` (promise DUR-7): folder decisions, forgotten memories, the queue, history and search.
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as fs from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import * as yaml from 'js-yaml'
import { Plur, CURRENT_SCHEMA_VERSION, getSchemaVersion, setSchemaVersion } from '../src/index.js'
import { _resetBackupProcessState, maybeDailyBackup } from '../src/backup.js'
import { planRestore, restoreBackup } from '../src/restore.js'
import { emitCheckpoint } from '../src/history.js'
import { verifyChain } from '../src/verify-chain.js'

let root: string
const p = (...x: string[]) => join(root, ...x)
const store = () => p('engrams.yaml')
const open = () => new Plur({ path: root, autoDiscover: false })
const rows = () => (yaml.load(fs.readFileSync(store(), 'utf8')) as { engrams: Array<{ id: string; status: string; statement: string }> }).engrams
const snapshot = () => {
  _resetBackupProcessState()
  fs.rmSync(p('backups'), { recursive: true, force: true })
  expect(maybeDailyBackup(root, store()).taken).toBe(true)
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'plur-restore-')))
  fs.writeFileSync(p('config.yaml'), 'embeddings:\n  enabled: false\nindex: true\n')
})
afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

describe('a memory forgotten after the snapshot', () => {
  async function forgotOne() {
    const plur = open()
    const keep = await plur.learn('The deploy runs on Mondays', { scope: 'global' })
    const gone = await plur.learn('The old office is in Maribor', { scope: 'global' })
    snapshot()
    await plur.forget(gone.id, 'moved', { force: true })
    return { plur, keep, gone }
  }

  it('is listed, and stays forgotten', async () => {
    const { keep, gone } = await forgotOne()
    expect(planRestore(root, store()).forgotten).toMatchObject([{ id: gone.id, statement: 'The old office is in Maribor' }])
    restoreBackup(root, store())
    expect(rows().find(r => r.id === gone.id)?.status).toBe('retired')
    expect((await open().recall('office Maribor')).map(e => e.id)).not.toContain(gone.id)
    expect((await open().recall('deploy Mondays')).map(e => e.id)).toContain(keep.id)
  })

  it('comes back only when it is named', async () => {
    const { gone } = await forgotOne()
    restoreBackup(root, store(), { bringBack: [gone.id] })
    expect((await open().recall('office Maribor')).map(e => e.id)).toContain(gone.id)
  })

  it('stays removed when it was also compacted away, and forgotten when the current store is ruined', async () => {
    const { plur, gone } = await forgotOne()
    plur.close()
    fs.writeFileSync(store(), yaml.dump({ engrams: rows().filter(r => r.id !== gone.id) }))
    restoreBackup(root, store())
    expect(rows().some(r => r.id === gone.id)).toBe(false)
    fs.writeFileSync(store(), 'engrams: [broken\n')
    restoreBackup(root, store())
    expect(rows().find(r => r.id === gone.id)?.status).toBe('retired')
  })
})

describe('refusals', () => {
  it('from a folder where memory is off or remote-only, also with force', async () => {
    await open().learn('One fact', { scope: 'global' })
    snapshot()
    const before = fs.readFileSync(store(), 'utf8')
    fs.mkdirSync(p('work'))
    for (const plur of ['off', 'remote-only']) {
      fs.writeFileSync(p('folders.yaml'), yaml.dump({ version: 1, folders: [{ path: p('work'), plur, ...(plur === 'off' ? {} : { scope: 'group:a/b' }) }] }))
      expect(() => restoreBackup(root, store(), { cwd: p('work'), force: true })).toThrow(`memory is ${plur}`)
    }
    expect(fs.readFileSync(store(), 'utf8')).toBe(before)
    expect(fs.readdirSync(root).filter(f => f.includes('superseded'))).toEqual([])
    // A broken folder map does not block a recovery.
    fs.writeFileSync(p('folders.yaml'), 'version: 1\nfolders: [\n')
    expect(restoreBackup(root, store(), { cwd: p('work') }).restored).toBe(true)
  })

  it('a snapshot that does not match its recorded hash, unless forced', async () => {
    await open().learn('One fact', { scope: 'global' })
    snapshot()
    const file = p('backups', fs.readdirSync(p('backups')).find(f => /^engrams-.*\.yaml$/.test(f))!)
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('One fact', 'One lie'))
    expect(() => restoreBackup(root, store())).toThrow('sha256 does not match')
    expect(rows()[0].statement).toBe('One fact')
    restoreBackup(root, store(), { force: true })
    expect(rows()[0].statement).toBe('One lie')
  })
})

it('search answers from the restored store, and verify accepts the restore', async () => {
  const plur = open()
  const first = await plur.learn('Alpha release ships in spring', { scope: 'global' })
  snapshot()
  const later = await plur.learn('Beta release ships in autumn', { scope: 'global' })
  emitCheckpoint(root, store(), 'cli')
  expect(fs.existsSync(p('engrams.db'))).toBe(true)
  plur.close()
  expect(restoreBackup(root, store()).wouldLose).toEqual([later.id])
  expect((await open().recall('release ships')).map(e => e.id)).toEqual([first.id])
  expect(verifyChain(root).status).toBe('verified')
})

it('a snapshot from before an upgrade makes the migrations due again', () => {
  fs.writeFileSync(store(), 'engrams:\n  - id: ENG-2026-0105-001\n    statement: Deploy on Mondays\n    type: behavioral\n    scope: global\n    status: active\n')
  snapshot()
  setSchemaVersion(p('config.yaml'), CURRENT_SCHEMA_VERSION)
  restoreBackup(root, store())
  expect(getSchemaVersion(p('config.yaml'))).toBe(0)
})

describe('the queue snapshot', () => {
  const engram = (id: string, extra: object = {}) => ({ id, statement: `Team fact ${id}`, type: 'behavioral', scope: 'group:a/b', status: 'active', ...extra })
  const entry = (n: number) => ({ id: `ENG-2026-1201-00${n}`, op: 'push', target: { url: 'https://team.example', scope: 'group:a/b' }, key: `key-${n}`, attempt_count: 1, engram: engram(`ENG-2026-1201-00${n}`) })
  const write = (f: string, entries: object[], delivered: object[] = []) => fs.writeFileSync(f, yaml.dump({ version: 1, entries, delivered }))
  const event = (e: object) => {
    fs.mkdirSync(p('history'), { recursive: true })
    fs.appendFileSync(p('history', '2026-12.jsonl'), JSON.stringify({ timestamp: '2026-12-02T00:00:00Z', data: {}, ...e }) + '\n')
  }

  it('is offered without what was delivered, called off or is still queued', () => {
    fs.writeFileSync(store(), yaml.dump({ engrams: [] }))
    write(p('outbox.yaml'), [1, 2, 3, 4, 5, 6].map(entry))
    snapshot()
    // 1 delivered (key), 2 delivered (flush event), 3 delivered (push at save), 4 forgotten, 5 still queued, 6 lost.
    write(p('outbox.yaml'), [entry(5)], [{ key: 'key-1', at: '2026-12-02T00:00:00Z' }])
    event({ event: 'engram_created', engram_id: entry(2).id, data: { routed_to: 'remote', outbox_flush: true } })
    event({ event: 'engram_retired', engram_id: entry(4).id })
    fs.mkdirSync(p('cache'))
    fs.writeFileSync(p('cache', 'outbox-id-map.json'), JSON.stringify({ [entry(3).id]: { server_id: 'S', url: 'https://team.example', at: 1 } }))

    expect(planRestore(root, store()).queued).toEqual([{ id: entry(6).id, scope: 'group:a/b' }])
    expect(restoreBackup(root, store()).requeued).toBe(0)
    expect(restoreBackup(root, store(), { queue: true }).requeued).toBe(1)
    const queue = yaml.load(fs.readFileSync(p('outbox.yaml'), 'utf8')) as any
    expect(queue.entries.map((e: any) => [e.id, e.key])).toEqual([[entry(5).id, 'key-5'], [entry(6).id, 'key-6']])
    expect(queue.delivered).toHaveLength(1)
  })

  it('an unreadable queue file is moved aside, not overwritten', () => {
    fs.writeFileSync(store(), yaml.dump({ engrams: [] }))
    write(p('outbox.yaml'), [entry(1)])
    snapshot()
    fs.writeFileSync(p('outbox.yaml'), 'entries: [broken')
    expect(restoreBackup(root, store(), { queue: true }).requeued).toBe(1)
    const aside = fs.readdirSync(root).filter(f => f.startsWith('outbox.yaml.unreadable-'))
    expect(fs.readFileSync(p(aside[0]), 'utf8')).toBe('entries: [broken')
  })

  it('a write an older version kept queued in engrams.yaml is not sent again once delivered', () => {
    const queued = (n: number) => engram(`ENG-2026-1201-00${n}`, { structured_data: { _outbox: { target_url: 'https://team.example', target_scope: 'group:a/b', idempotency_key: `key-${n}` } } })
    fs.writeFileSync(store(), yaml.dump({ engrams: [queued(1), queued(2)] }))
    snapshot()
    fs.writeFileSync(store(), yaml.dump({ engrams: [] }))
    event({ event: 'engram_created', engram_id: queued(1).id, data: { routed_to: 'remote', outbox_flush: true } })
    restoreBackup(root, store())
    expect(rows().map(r => r.id)).toEqual([queued(2).id])
  })
})
