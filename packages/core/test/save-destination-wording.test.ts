/** What a save's answer and the session line say about where saves go (#1704, #1714, #1706, #1683). */
import { afterEach, beforeEach, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { formatServerSessionLine, Plur } from '../src/index.js'
import { remoteOnlyUnservedNotice } from '../src/remote-only.js'

let root: string, plur: Plur
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'plur-wording-')); plur = new Plur({ path: root, autoDiscover: false }) })
afterEach(() => { plur.close(); rmSync(root, { recursive: true, force: true }) })
const bind = (reason: 'no-remote' | 'untrusted-origin') =>
  plur.bindFolderPolicy(root, { mode: 'on', remoteAllowed: false, source: 'default', git: { kind: 'local', reason } } as never)

it('a save is explained by the folder it was made in, not the one bound since', async () => {
  bind('no-remote')
  const saved = await plur.learnRouted('A fact saved in the first folder')
  bind('untrusted-origin')
  expect(plur.deliveryOf(saved)).toMatchObject({ destination: expect.stringContaining('no origin remote'), explained: true })
})

it('folders that save to different places: names them and asks for a scope', () => {
  const line = formatServerSessionLine({ host: 'https://plur.example.com', status: 'ok', keyExpiresAt: null,
    target: { kind: 'unknown', reason: 'disagreeing-roots', choices: ['group:a/b', 'this laptop'] } })
  expect(line).toMatch(/group:a\/b, this laptop/)
  expect(line).toMatch(/name a scope/)
  expect(line).not.toMatch(/two scopes claim|laptop only/)
})

it('with several servers each line names its own, without user name, password or path', () => {
  const of = (host: string) => formatServerSessionLine({ host, named: true, status: 'ok', keyExpiresAt: null, target: null })
  expect(of('https://me:pw@one.example.com/sse')).toMatch(/^PLUR → one\.example\.com · /)
  expect(of('http://127.0.0.1:8080')).toMatch(/^PLUR → 127\.0\.0\.1:8080 · /)
  expect(of('')).toMatch(/^PLUR → server · /)
})

it('remote recall that is turned off is not called unreachable', () => {
  const line = remoteOnlyUnservedNotice({ reason: 'disabled', scope: 'group:a/b', host: 'x' } as never)
  expect(line).toMatch(/remote recall is turned off/)
  expect(line).toMatch(/PLUR_REMOTE_RECALL/)
  expect(line).not.toMatch(/could not be reached/)
})
