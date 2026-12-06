/**
 * The store lock is held by the kernel (#825): `withLock` / `withAsyncLock`
 * take a SQLite lock on `.<file>.lockdb`, then publish the lock file a 0.24
 * client respects. Real processes wherever two holders are involved.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { spawn, spawnSync, type ChildProcess } from 'child_process'
import {
  chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync,
} from 'fs'
import { createHash } from 'crypto'
import { createRequire } from 'module'
import { hostname, tmpdir } from 'os'
import { join } from 'path'
import { pathToFileURL } from 'url'
import { withAsyncLock } from '../src/store/async-lock.js'
import { withLock } from '../src/file-lock.js'
import { getSyncStatus } from '../src/sync.js'

const SRC = join(__dirname, '..', 'src')
const OLD = join(__dirname, 'fixtures', 'lock-0.24.1')
const TSX = pathToFileURL(createRequire(__filename).resolve('tsx')).href

let dir: string
let file: string
let lock: string
let db: string
const children: ChildProcess[] = []

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'plur-kernel-lock-'))
  file = join(dir, 'engrams.yaml')
  lock = file + '.lock'
  db = join(dir, '.engrams.yaml.lockdb')
})
afterEach(() => {
  for (const c of children.splice(0)) c.kill('SIGKILL')
  vi.restoreAllMocks()
  rmSync(dir, { recursive: true, force: true })
})

/** Run TypeScript-importing code in a process of its own. */
function run(code: string, stderr: 'inherit' | 'pipe' = 'inherit'): ChildProcess {
  const c = spawn(process.execPath, ['--import', TSX, '--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', stderr] })
  children.push(c)
  return c
}
const exited = (c: ChildProcess) => new Promise<number | null>(r => c.on('exit', r))
function line(c: ChildProcess, text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    let buf = ''
    c.stdout!.on('data', d => { buf += d; if (buf.includes(text)) resolve() })
    c.on('exit', code => reject(new Error(`exited (${code}) before "${text}": ${buf}`)))
  })
}
const imports = `
  import { withAsyncLock } from ${JSON.stringify(join(SRC, 'store', 'async-lock.ts'))}
  import { withLock } from ${JSON.stringify(join(SRC, 'file-lock.ts'))}
`
/** A process that holds the lock for `ms` (or until killed). */
const holder = (ms: number | null) => run(`${imports}
  await withAsyncLock(${JSON.stringify(file)}, async () => {
    process.stdout.write('held\\n')
    await new Promise(r => setTimeout(r, ${ms ?? 600_000}))
  })`)

describe('abandoned locks', () => {
  it('a lock whose takeover guard has 8 dead slots is acquired in under 100 ms (#1439)', async () => {
    const dead = `${hostname()}:999999:1:0`
    const key = createHash('sha256').update(dead).digest('hex').slice(0, 16)
    const plant = () => {
      writeFileSync(lock, dead)
      for (let k = 0; k < 8; k++) writeFileSync(`${lock}.guard-${key}-${k}`, `${hostname()}:99999${k}:1:0`)
    }
    await withAsyncLock(file, async () => {}) // load the module outside the measurement
    // The best of five: a busy machine slows some runs, a wait in the code slows every one.
    const fastest = async (acquire: () => unknown) => {
      const times: number[] = []
      for (let i = 0; i < 5; i++) {
        plant()
        const t0 = performance.now()
        expect(await acquire()).toBe('in')
        times.push(performance.now() - t0)
      }
      return Math.min(...times)
    }
    expect(await fastest(() => withAsyncLock(file, async () => 'in', { acquireTimeout: 2_000 }))).toBeLessThan(100)
    expect(await fastest(() => withLock(file, () => 'in', { maxRetries: 3 }))).toBeLessThan(100)
    // #1440: the dead slots go with it.
    expect(readdirSync(dir).filter(f => f.includes('.guard-'))).toEqual([])
  })

  it('guard files orphaned by a killed stealer of an earlier lock are removed by the next holder (#1440)', async () => {
    writeFileSync(`${lock}.guard-0123456789abcdef-0`, `${hostname()}:999999:1:0`)
    await withAsyncLock(file, async () => {})
    expect(readdirSync(dir).filter(f => f.includes('.guard-'))).toEqual([])
  })

  it('a holder killed with SIGKILL is replaced in under 100 ms, whatever its lock file says', async () => {
    const c = holder(null)
    await line(c, 'held')
    const gone = exited(c)
    c.kill('SIGKILL')
    await gone
    // Make the pid in the file that of a LIVE process (a reused pid): a judgement of the file would wait.
    const parts = readFileSync(lock, 'utf8').split(':')
    parts[1] = String(process.pid)
    writeFileSync(lock, parts.join(':'))
    const t0 = performance.now()
    expect(withLock(file, () => 'in', { maxRetries: 5 })).toBe('in')
    expect(performance.now() - t0).toBeLessThan(100)
  }, 30_000)

  it('the sync lock outwaits a fresh empty lock left by an older client (#1454)', () => {
    writeFileSync(lock, '')
    expect(withLock(file, () => 'in')).toBe('in')
  }, 30_000)
})

describe('waiting', () => {
  it('a sync waiter behind a 5 s holder succeeds, and sleeps instead of spinning', async () => {
    const c = holder(5_000)
    await line(c, 'held')
    const cpu = process.cpuUsage()
    const t0 = Date.now()
    expect(withLock(file, () => 'in')).toBe('in')
    expect(Date.now() - t0).toBeGreaterThan(3_500)
    const used = process.cpuUsage(cpu)
    expect((used.user + used.system) / 1_000).toBeLessThan(2_000)
  }, 30_000)
})

describe('nesting in one process', () => {
  it('a nested sync acquire of the same path throws and leaves the outer hold intact', () => {
    let inner = false
    withLock(file, () => {
      expect(() => withLock(file, () => { inner = true })).toThrow(/Failed to acquire lock/)
      expect(existsSync(lock)).toBe(true)
    })
    expect(inner).toBe(false)
    expect(existsSync(lock)).toBe(false)
    expect(withLock(file, () => 'again')).toBe('again')
  }, 30_000)

  it('a sync acquire inside an async hold of the same path throws; the hold still excludes other processes', async () => {
    await withAsyncLock(file, async () => {
      expect(() => withLock(file, () => {})).toThrow(/Failed to acquire lock/)
      const other = run(`${imports}
        try { withLock(${JSON.stringify(file)}, () => {}, { maxRetries: 1, baseDelay: 5 }); console.log('TOOK') } catch { console.log('refused') }`)
      await line(other, 'refused')
    })
  }, 30_000)

  it('different paths nest: async store hold, then the sync sibling locks (Plur.sync order)', async () => {
    const p = (n: string) => join(dir, n)
    const got = await withAsyncLock(file, async () =>
      withLock(p('tensions.yaml'), () => withLock(p('episodes.yaml'), () => withLock(p('candidates.yaml'), () => 'in'))))
    expect(got).toBe('in')
    expect(readdirSync(dir).filter(f => f.endsWith('.lock'))).toEqual([])
  })
})

describe('two holders never overlap', () => {
  /** Loop: acquire, prove to be alone with an O_EXCL marker, release. */
  const contender = (from: string, rounds: number, flavour: 'sync' | 'async', dieAt = -1) => run(`
    import { openSync, closeSync, unlinkSync, appendFileSync } from 'node:fs'
    import { withAsyncLock } from ${JSON.stringify(join(from, from === OLD ? 'async-lock.ts' : 'store/async-lock.ts'))}
    import { withLock } from ${JSON.stringify(join(from, 'file-lock.ts'))}
    const marker = ${JSON.stringify(join(dir, 'inside'))}, log = ${JSON.stringify(join(dir, 'log'))}
    let i = 0
    const body = () => {
      try { closeSync(openSync(marker, 'wx')) } catch { appendFileSync(log, 'OVERLAP\\n'); return }
      for (const e = performance.now() + 0.3; performance.now() < e;) {}
      unlinkSync(marker)
      appendFileSync(log, 'ok\\n')
      // Die holding the lock: the next holder has to take it over.
      if (i === ${dieAt}) process.kill(process.pid, 'SIGKILL')
    }
    for (; i < ${rounds}; i++) {
      ${flavour === 'async'
        ? `await withAsyncLock(${JSON.stringify(file)}, async () => body(), { baseDelay: 1 })`
        : `for (;;) { try { withLock(${JSON.stringify(file)}, body, { baseDelay: 1, maxRetries: 8 }); break } catch (e) { if (!/Failed to acquire lock/.test(e.message)) throw e } }`}
      await new Promise(r => setTimeout(r, Math.random() * 2))
    }`)

  it('0.24.1 writers and current writers on one file, over 1,000 holds, with holders killed on both sides', async () => {
    const cs = [
      contender(OLD, 170, 'sync'), contender(OLD, 170, 'async'), contender(SRC, 170, 'sync'),
      contender(SRC, 170, 'async'), contender(SRC, 170, 'async'), contender(OLD, 170, 'sync'),
      ...[10, 20, 30, 40].flatMap(n => [contender(OLD, n + 1, 'sync', n), contender(SRC, n + 1, 'async', n)]),
    ]
    const codes = await Promise.all(cs.map(exited))
    const lines = readFileSync(join(dir, 'log'), 'utf8').trim().split('\n')
    expect(lines.filter(l => l !== 'ok')).toEqual([])
    expect(lines.length).toBeGreaterThanOrEqual(1_000)
    expect(codes.slice(0, 6)).toEqual([0, 0, 0, 0, 0, 0])
  }, 180_000)

  it('a holder whose lock database is deleted under it is still waited for', async () => {
    const c = holder(1_500)
    await line(c, 'held')
    const gone = exited(c)
    unlinkSync(db)
    expect(() => withLock(file, () => {}, { maxRetries: 2, baseDelay: 10 })).toThrow(/Failed to acquire lock/)
    await gone
    expect(withLock(file, () => 'in')).toBe('in')
  }, 30_000)

  it('an older client still moving a lock aside is waited for before the hold starts', () => {
    // A live 0.24 stealer (this process) is inside its takeover guard.
    const guard = `${lock}.guard-0123456789abcdef-0`
    writeFileSync(guard, `${hostname()}:${process.pid}:1:0`)
    let ran = false
    expect(() => withLock(file, () => { ran = true }, { maxRetries: 3, baseDelay: 5 })).toThrow(/Failed to acquire lock/)
    expect(ran).toBe(false)
    expect(existsSync(lock)).toBe(false) // nothing left behind
    unlinkSync(guard)
    expect(withLock(file, () => 'in')).toBe('in')
  })
})

describe('where the kernel lock is not available', () => {
  it.each([
    ['a lock database that is not one', (p: string) => writeFileSync(p, 'not a database, just text')],
    // SQLite answers BEGIN EXCLUSIVE on a read-only file with a SHARED lock: no exclusion at all.
    ['a lock database this user may not write', (p: string) => { writeFileSync(p, ''); chmodSync(p, 0o444) }],
  ])('%s: the lock file alone is used, with one warning', (_name, plant) => {
    if (_name.includes('may not write') && process.getuid?.() === 0) return
    plant(db)
    const r = spawnSync(process.execPath, ['--import', TSX, '--input-type=module', '-e', `${imports}
      import { existsSync } from 'node:fs'
      for (let i = 0; i < 2; i++) console.log(withLock(${JSON.stringify(file)}, () => existsSync(${JSON.stringify(lock)})))
      withLock(${JSON.stringify(file)}, () => { try { withLock(${JSON.stringify(file)}, () => console.log('TWICE'), { maxRetries: 0 }) } catch { console.log('refused') } })
    `], { encoding: 'utf8' })
    expect(r.stdout.trim().split('\n')).toEqual(['true', 'true', 'refused'])
    expect(r.stderr.match(/kernel lock/g)).toHaveLength(1)
  }, 30_000)

  it('a runtime without node:sqlite: same, and processes with and without it exclude each other', async () => {
    const c = run(`process.getBuiltinModule = () => undefined
      const { withAsyncLock } = await import(${JSON.stringify(join(SRC, 'store', 'async-lock.ts'))})
      await withAsyncLock(${JSON.stringify(file)}, async () => { process.stdout.write('held\\n'); await new Promise(r => setTimeout(r, 1500)) })`, 'pipe')
    let err = ''
    c.stderr!.on('data', d => { err += d })
    await line(c, 'held')
    expect(() => withLock(file, () => {}, { maxRetries: 2, baseDelay: 10 })).toThrow(/Failed to acquire lock/)
    expect(withLock(file, () => 'in')).toBe('in')
    expect(err).toMatch(/kernel lock/)
  }, 30_000)

  it('a filesystem that answers "busy" to every lock: the lock file alone is used, with a warning', () => {
    const r = spawnSync(process.execPath, ['--import', TSX, '--input-type=module', '-e', `
      const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
      class Busy extends DatabaseSync { exec() { throw Object.assign(new Error('database is locked'), { errcode: 5 }) } }
      process.getBuiltinModule = () => ({ DatabaseSync: Busy })
      const { withLock } = await import(${JSON.stringify(join(SRC, 'file-lock.ts'))})
      console.log(withLock(${JSON.stringify(file)}, () => 'in'))`], { encoding: 'utf8' })
    expect(r.stdout.trim()).toBe('in')
    expect(r.stderr).toMatch(/no kernel lock/)
    expect(readdirSync(dir)).toEqual(['.engrams.yaml.lockdb']) // the probe cleans up
  }, 30_000)

  it('a real holder whose lock FILE was removed is still waited for', async () => {
    const c = holder(2_000)
    await line(c, 'held')
    const t0 = Date.now()
    unlinkSync(lock)
    expect(withLock(file, () => 'in')).toBe('in')
    expect(Date.now() - t0).toBeGreaterThan(1_200)
  }, 30_000)

  it('a missing folder fails as before, with ENOENT and no warning', () => {
    const warn = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(() => withLock(join(dir, 'nowhere', 'x'), () => {})).toThrow(/ENOENT/)
    expect(warn).not.toHaveBeenCalled()
  })
})

describe('side effects', () => {
  it('nothing reaches stderr, including the node:sqlite experimental warning', () => {
    const r = spawnSync(process.execPath, ['--import', TSX, '--input-type=module', '-e', `${imports}
      // A Node that still warns: emit it the way the runtime does while the module loads.
      const real = process.getBuiltinModule
      process.getBuiltinModule = id => { process.emitWarning('SQLite is an experimental feature and might change at any time', 'ExperimentalWarning'); return real.call(process, id) }
      withLock(${JSON.stringify(file)}, () => {})
      process.emitWarning('another warning still shows')
    `], { encoding: 'utf8' })
    expect(r.status).toBe(0)
    expect(r.stderr).not.toMatch(/SQLite/)
    expect(r.stderr).toMatch(/another warning still shows/)
  }, 30_000)

  it('lock databases do not make a synced store look changed, even with a .gitignore from before 0.25', () => {
    const git = (...a: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd: dir })
    git('init')
    writeFileSync(join(dir, '.gitignore'), 'config.yaml\n')
    git('add', '.gitignore')
    git('commit', '-m', 'x')
    withLock(file, () => {})
    expect(getSyncStatus(dir).dirty).toBe(false)
    writeFileSync(file, 'engrams: []\n')
    expect(getSyncStatus(dir).dirty).toBe(true)
  })

  it('the lock database stays empty, and no journal is left by a kill', async () => {
    const c = holder(null)
    await line(c, 'held')
    const gone = exited(c)
    c.kill('SIGKILL')
    await gone
    withLock(file, () => {})
    expect(readdirSync(dir)).toEqual(['.engrams.yaml.lockdb'])
    expect(statSync(db).size).toBe(0)
  }, 30_000)
})
