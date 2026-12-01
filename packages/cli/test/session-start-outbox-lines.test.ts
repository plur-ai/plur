/**
 * #1969: the CLI session-start hooks (Claude Code, Cursor, Codex) print the
 * same outbox lines as plur_session_start: writes that will not deliver get
 * one line per reason with the resolving step, and writes waiting on an
 * unreachable server keep the retry wording. All three hooks build their
 * status lines with cachedServerLines.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Plur, type FolderPolicy } from '@plur-ai/core'
import { cachedServerLines } from '../src/lib/server-session.js'

const SCOPE = 'group:example/team'
// Nothing listens on port 9: the push fails at once and the write is queued.
const STORE = { url: 'http://127.0.0.1:9/sse', token: 'fixture-token', scope: SCOPE, shared: true, readonly: false }
const policy = { mode: 'on' } as FolderPolicy

let dir: string
let plur: Plur | undefined
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'plur-cli-outbox-lines-')) })
afterEach(() => { plur?.close(); plur = undefined; rmSync(dir, { recursive: true, force: true }) })

function config(stores: unknown[]): void {
  writeFileSync(join(dir, 'config.yaml'), JSON.stringify({ index: false, embeddings: { enabled: false }, stores }))
}

async function queueWrites(n: number): Promise<void> {
  config([STORE])
  const p = new Plur({ path: dir, autoDiscover: false })
  for (let i = 0; i < n; i++) await p.learnRouted(`team fact ${i}`, { scope: SCOPE, type: 'behavioral' })
  const until = Date.now() + 10_000
  while ((await p.listOutbox()).filter(e => e.attempt_count >= 1).length < n) {
    if (Date.now() > until) throw new Error('writes were not queued')
    await new Promise(r => setTimeout(r, 20))
  }
  p.close()
}

describe('session-start hook outbox lines (#1969)', () => {
  it('writes for a scope with no writable store: will not deliver, the step once, no retry claim', async () => {
    await queueWrites(3)
    config([]) // the store for that scope is gone
    plur = new Plur({ path: dir, autoDiscover: false })
    const text = (await cachedServerLines(plur, dir, policy)).join('\n')
    expect(text).toMatch(/will not deliver/)
    expect(text).toContain('no writable store is registered')
    expect(text.match(/register a writable store/g)).toHaveLength(1)
    expect(text).not.toMatch(/retried/)
    expect(text).not.toMatch(/ENG-/)
  })

  it('writes waiting on an unreachable server keep the retry wording', async () => {
    await queueWrites(2)
    plur = new Plur({ path: dir, autoDiscover: false })
    const text = (await cachedServerLines(plur, dir, policy)).join('\n')
    expect(text).toMatch(/2 queued team write\(s\) could not be sent yet; they are retried on the next session start or `plur outbox --flush`/)
    expect(text).not.toMatch(/will not deliver/)
  })

  it('an empty outbox adds nothing', async () => {
    config([])
    plur = new Plur({ path: dir, autoDiscover: false })
    expect(await cachedServerLines(plur, dir, policy)).toEqual([])
  })
})
