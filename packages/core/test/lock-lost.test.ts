/**
 * A holder stalled for over a minute can lose its lock FILE to a 0.24 client on
 * another machine or in another container, which can only judge it by age. The
 * stalled holder notices before it replaces the file it protects, so the other
 * client's save survives. Two real processes; the 0.24 lock code is the release's.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { spawn, type ChildProcess } from 'child_process'
import { mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'fs'
import { createRequire } from 'module'
import { tmpdir } from 'os'
import { join } from 'path'
import { pathToFileURL } from 'url'
import { atomicWrite } from '../src/atomic-write.js'
import { withLock } from '../src/file-lock.js'
import { Plur } from '../src/index.js'
import { LockLostError, withAsyncLock } from '../src/store/async-lock.js'

const SRC = join(__dirname, '..', 'src')
const TSX = pathToFileURL(createRequire(__filename).resolve('tsx')).href
let dir: string, file: string
let child: ChildProcess | undefined
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'plur-lock-lost-')); file = join(dir, 'f.yaml'); writeFileSync(file, 'start\n') })
afterEach(() => { child?.kill('SIGKILL'); child = undefined; rmSync(dir, { recursive: true, force: true }) })

describe.skipIf(process.platform === 'win32')('a 0.24 client takes the lock of a stalled 0.25 holder by age', () => {
  it.each([true, false])('its save is kept (the stalled one tries again: %s)', async retryIfLost => {
    const c = child = spawn(process.execPath, ['--import', TSX, '--input-type=module', '-e', `
      import os from 'node:os'; import { syncBuiltinESMExports } from 'node:module'; import { readFileSync } from 'node:fs'
      os.hostname = () => 'container-a'; syncBuiltinESMExports()
      const { withAsyncLock } = await import(${JSON.stringify(join(SRC, 'store/async-lock.ts'))})
      const { atomicWrite } = await import(${JSON.stringify(join(SRC, 'atomic-write.ts'))})
      const go = new Promise(r => process.once('SIGUSR2', r)), alive = setInterval(() => {}, 1000)
      await withAsyncLock(${JSON.stringify(file)}, async () => {
        const seen = readFileSync(${JSON.stringify(file)}, 'utf8')
        console.log('held'); await go
        try { atomicWrite(${JSON.stringify(file)}, seen + 'new client\\n') } catch (err) { console.log(err.name); throw err }
      }, { retryIfLost: ${retryIfLost} }).then(() => console.log('saved'), () => console.log('refused'))
      clearInterval(alive)
    `], { stdio: ['ignore', 'pipe', 'inherit'] })
    let out = ''; c.stdout!.on('data', d => { out += d })
    const until = async (text: string) => { while (!out.includes(text)) await new Promise(r => setTimeout(r, 10)) }
    await until('held')
    c.kill('SIGSTOP')
    const old = new Date(Date.now() - 61_000); utimesSync(file + '.lock', old, old)
    const v024 = await import('./fixtures/lock-0.24.1/async-lock.js')
    await v024.withAsyncLock(file, async () => {
      const seen = readFileSync(file, 'utf8')
      c.kill('SIGCONT'); c.kill('SIGUSR2')
      await until('LockLostError')
      writeFileSync(file, seen + 'old client\n')
    }, { acquireTimeout: 5_000 })
    await until(retryIfLost ? 'saved' : 'refused')
    expect(readFileSync(file, 'utf8')).toBe(retryIfLost ? 'start\nold client\nnew client\n' : 'start\nold client\n')
  }, 40_000)
})

describe('losing the lock file', () => {
  it('stops a write under either lock, and one of another file goes through', async () => {
    const other = join(dir, 'other.yaml')
    const lose = () => { unlinkSync(file + '.lock'); atomicWrite(other, 'x'); atomicWrite(file, 'lost\n') }
    expect(() => withLock(file, lose)).toThrow(LockLostError)
    await expect(withAsyncLock(file, async () => lose())).rejects.toThrow(LockLostError)
    expect(readFileSync(file, 'utf8')).toBe('start\n')
    expect(readFileSync(other, 'utf8')).toBe('x')
  })

  it('the check refreshes the lock, so a waiter judging by age starts again', () => {
    withLock(file, () => {
      const old = new Date(Date.now() - 59_000); utimesSync(file + '.lock', old, old)
      atomicWrite(file, 'next\n')
      expect(Date.now() - statSync(file + '.lock').mtimeMs).toBeLessThan(10_000)
    })
  })

  it('a save that loses it once is made again, and is there once', async () => {
    writeFileSync(join(dir, 'config.yaml'), JSON.stringify({ index: false, embeddings: { enabled: false } }))
    const plur = new Plur({ path: dir, autoDiscover: false })
    await plur.learn('First', { scope: 'global' })
    const save = (plur as any)._queuedStore.save.bind((plur as any)._queuedStore)
    let lost = false
    ;(plur as any)._queuedStore.save = async (...args: unknown[]) => {
      if (!lost) { lost = true; unlinkSync(join(dir, 'engrams.yaml.lock')) }
      return save(...args)
    }
    await plur.learn('Second', { scope: 'global' })
    expect(lost).toBe(true)
    expect((await plur.list()).map(e => e.statement)).toEqual(['First', 'Second'])
    plur.close()
  })
})
