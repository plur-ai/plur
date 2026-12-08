/**
 * Removing a token from text works at any length (#1500), a token no server
 * issues is refused before it is sent, and what a server writes in its /me
 * error is not repeated (#1288).
 */
import { createServer, type Server } from 'http'
import type { AddressInfo } from 'net'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { Plur, redactToken } from '../src/index.js'

let root: string, server: Server, url: string, status: number, body: string, asked: number, plur: Plur
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'plur-redact-'))
  asked = 0
  server = createServer((_q, r) => { asked++; r.statusCode = status; r.end(body) })
  await new Promise<void>(ok => server.listen(0, '127.0.0.1', ok))
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  plur = new Plur({ path: root, autoDiscover: false })
})
afterEach(async () => { plur.close(); server.closeAllConnections(); await new Promise(ok => server.close(ok)); rmSync(root, { recursive: true, force: true }) })
const refusal = (token: string) => plur.addRemoteStore({ url, token, scope: 'group:x/y' }).then(() => { throw new Error('registered') }, e => e as Error & { code: string })

it('a very long token, and one that is not valid text, are removed', () => {
  const long = 'a+/='.repeat(300_000)
  expect(redactToken(`x ${long} y`, long)).toBe('x [redacted] y')
  expect(redactToken(`x ${encodeURIComponent(long).toLowerCase()} y`, long)).toBe('x [redacted] y')
  expect(redactToken('x a\ud800b y', 'a\ud800b')).toBe('x [redacted] y')
})

it('percent-escapes match in either case, the rest of the token exactly', () => {
  expect(redactToken('k%2bQ%2Fz K%2BQ%2FZ', 'k+Q/z')).toBe('[redacted] K%2BQ%2FZ')
})

it('a token over 8 KiB is refused before it is sent, without being shown', async () => {
  const token = 'q7'.repeat(5_000)
  const e = await refusal(token)
  expect(e.message).toMatch(/too long/)
  expect(e.message).not.toContain('q7q7')
  expect(asked).toBe(0)
})

it('the /me error names the status, not the server\'s words', async () => {
  const token = ['tok', 'abcdefgh', '1234567890'].join('-')
  status = 500; body = `401 for ${token.slice(0, 12)} ${Buffer.from('x' + token).toString('base64')}`
  let e = await refusal(token)
  expect(e).toMatchObject({ code: 'unreachable' })
  expect(e.message).toMatch(/500/)
  expect(e.message).not.toMatch(/401 for|tok-abcdefgh/)
  expect(e.message).not.toContain(Buffer.from('x' + token).toString('base64').slice(0, 16))
  status = 401
  e = await refusal(token)
  expect(e).toMatchObject({ code: 'auth_rejected' })
  expect(e.message).not.toMatch(/tok-abcdefgh/)
})
