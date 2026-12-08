import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AIMessage } from '@langchain/core/messages'
import { fakeModel } from '@langchain/core/testing'
import { Plur, type FolderChange } from '@plur-ai/core'
import { onTestFinished, vi } from 'vitest'

/**
 * A temporary PLUR home whose folder map decides about the folder the tests
 * run in. With null, the test runs in a folder nobody decided about (the test
 * setup starts in one that a marker file turns on).
 */
export function tempStore(decision: FolderChange | null = { mode: 'on' }) {
  const plurPath = mkdtempSync(join(tmpdir(), 'plur-langchain-'))
  onTestFinished(() => rmSync(plurPath, { recursive: true, force: true }))
  const plur = new Plur({ path: plurPath, autoDiscover: false })
  if (decision) plur.setFolder(process.cwd(), decision)
  else {
    const before = process.cwd()
    const undecided = mkdtempSync(join(tmpdir(), 'plur-langchain-undecided-'))
    process.chdir(undecided)
    onTestFinished(() => { process.chdir(before); rmSync(undecided, { recursive: true, force: true }) })
  }
  return { plurPath, plur }
}

/** What the adapter reports, one string per warning. */
export function warnings(): string[] {
  const said: string[] = []
  const spy = vi.spyOn(console, 'warn').mockImplementation((...args) => { said.push(args.join(' ')) })
  onTestFinished(() => spy.mockRestore())
  return said
}

/** A chat model that gives these replies in order. */
export function replies(...texts: string[]) {
  const model = fakeModel()
  for (const text of texts) model.respond(new AIMessage(text))
  return model
}

/** The system text of each call a fake model got. */
export const systems = (model: ReturnType<typeof fakeModel>) =>
  model.calls.map(c => c.messages.filter(m => m.type === 'system').map(m => m.text).join(''))

export const ask = (content = 'how do I deploy?') => ({ messages: [{ role: 'user' as const, content }] })
