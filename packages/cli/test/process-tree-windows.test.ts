// On Windows a stopped launcher takes the processes it started with it (#1911).
import { afterEach, expect, it, vi } from 'vitest'
import { spawn, type ChildProcess } from 'child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { stopProcessTree } from '../../gateway/src/process-tree.js'

const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) })
const fake = (over: object = {}) => ({ pid: 4242, exitCode: null, signalCode: null, stdin: null, kill: vi.fn(() => true), ...over }) as unknown as ChildProcess & { kill: ReturnType<typeof vi.fn> }

it('ends the tree with the system\'s own taskkill, by absolute path, before the launcher itself', () => {
  const proc = fake()
  const run = vi.fn(() => { expect(proc.kill).not.toHaveBeenCalled() })
  stopProcessTree(proc, 1000, { platform: 'win32', env: { SystemRoot: 'C:\\Windows' }, run })
  expect(run).toHaveBeenCalledExactlyOnceWith('C:\\Windows\\System32\\taskkill.exe', ['/PID', '4242', '/T', '/F'])
  expect(proc.kill).toHaveBeenCalled()
})

it('does not run taskkill for a process that has ended (its number may be another\'s), or without a trusted SystemRoot', () => {
  const run = vi.fn()
  stopProcessTree(fake({ exitCode: 0 }), 1000, { platform: 'win32', env: { SystemRoot: 'C:\\Windows' }, run })
  stopProcessTree(fake(), 1000, { platform: 'win32', env: { SystemRoot: 'C:\\evil' }, run })
  expect(run).not.toHaveBeenCalled()
})

it.skipIf(process.platform !== 'win32')('a process started by a .cmd launcher is gone, and its folder can be removed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'plur-tree-')); dirs.push(dir)
  writeFileSync(join(dir, 'child.mjs'), "import { writeFileSync } from 'fs'\nwriteFileSync('pid', String(process.pid))\nsetInterval(() => {}, 1000)\n")
  writeFileSync(join(dir, 'launch.cmd'), `@"${process.execPath}" child.mjs\r\n`)
  const proc = spawn(process.env.ComSpec ?? 'cmd.exe', ['/d', '/c', 'launch.cmd'], { cwd: dir, stdio: 'ignore' })
  await vi.waitFor(() => expect(existsSync(join(dir, 'pid')) && readFileSync(join(dir, 'pid'), 'utf8')).toBeTruthy(), { timeout: 20_000 })
  const pid = Number(readFileSync(join(dir, 'pid'), 'utf8'))
  stopProcessTree(proc)
  await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 10_000 })
}, 40_000)
