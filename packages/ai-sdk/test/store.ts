import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { Plur, type FolderChange } from '@plur-ai/core'
import { onTestFinished, vi } from 'vitest'

export const RULE = 'deploy with blue-green'
export const LEARNED = 'Done.\n\n---\n🧠 I learned:\n- The deploy flag is --force on this host'

/** A temporary folder that goes away with the test. */
export function tempDir(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), `plur-${name}-`))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  return dir
}

/** A temporary PLUR home whose folder map decides about `folder`; with null nobody decided. */
export function tempStore(decision: FolderChange | null = { mode: 'on' }, folder = process.cwd()) {
  const plurPath = tempDir('store')
  const plur = new Plur({ path: plurPath, autoDiscover: false })
  if (decision) plur.setFolder(folder, decision)
  return { plurPath, plur }
}

/** For this test, `plur` is on PATH, or it is not. The question about a folder is asked only when it is. */
export function plurCommand(installed: boolean): void {
  const before = process.env.PATH
  onTestFinished(() => { process.env.PATH = before })
  const bin = tempDir('bin')
  for (const name of installed ? ['plur', 'plur.cmd'] : []) writeFileSync(join(bin, name), '', { mode: 0o755 })
  process.env.PATH = installed ? `${bin}${delimiter}${before}` : bin
}

/** What a fresh PLUR reads from the store. */
export const saved = (plurPath: string) => new Plur({ path: plurPath, autoDiscover: false }).list()

/** What the adapter reports, one string per warning. */
export function warnings(): string[] {
  const said: string[] = []
  const spy = vi.spyOn(console, 'warn').mockImplementation((...args) => { said.push(args.join(' ')) })
  onTestFinished(() => spy.mockRestore())
  return said
}

/** Make every read and write of PLUR fail. */
export function breakStore(): void {
  for (const name of ['injectHybrid', 'recallHybridWithMeta', 'learnRouted'] as const) {
    const spy = vi.spyOn(Plur.prototype, name).mockRejectedValue(new Error('disk is gone'))
    onTestFinished(() => spy.mockRestore())
  }
}

export const count = (text: string, part: string) => text.split(part).length - 1
