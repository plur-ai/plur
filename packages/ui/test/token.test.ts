// The viewer's access token (#1016).
import { request, type IncomingHttpHeaders } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, expect, it } from 'vitest'
import { createUiServer } from '../src/server.js'

const TOKEN = 'test-token-0123456789'
const CANARY = 'CANARY-STATEMENT-77aa'
const servers: ReturnType<typeof createUiServer>[] = []
afterEach(() => { for (const s of servers.splice(0)) s.close() })

async function boot(token?: string) {
  let loads = 0
  const server = createUiServer({
    load: async () => { loads++; return [{ id: 'ENG-2026-0814-001', statement: CANARY, scope: 'global', status: 'active', activation: { frequency: 4 } }] },
    where: '/home/someone/.plur', ...(token !== undefined ? { token } : {}),
  })
  servers.push(server)
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  const { port } = server.address() as AddressInfo
  const get = (path: string, headers: Record<string, string> = {}, method = 'GET') =>
    new Promise<{ status: number; body: string; headers: IncomingHttpHeaders }>((resolve, reject) => {
      request({ host: '127.0.0.1', port, path, method, headers }, res => {
        let body = ''
        res.on('data', c => { body += String(c) })
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }))
      }).on('error', reject).end()
    })
  return { get, loads: () => loads }
}

it('every route answers 401 without the token, and the store is not read', async () => {
  const { get, loads } = await boot(TOKEN)
  const tries: Array<[string, Record<string, string>?, string?]> = [
    ['/'], ['/?q=x'], ['/nothing'], ['/', {}, 'POST'], ['/open-store', {}, 'POST'], ['/?token='], ['/?token=wrong'], [`/?token=${TOKEN}x`],
    ['/', { cookie: 'plur_viewer=wrong' }], ['/', { cookie: 'plur_viewer=' }], ['/', { cookie: `other=${TOKEN}` }], ['/', { cookie: 'plur_viewer=%' }],
  ]
  for (const [path, headers, method] of tries) {
    const r = await get(path, headers, method)
    expect(r.status, `${method ?? 'GET'} ${path} ${JSON.stringify(headers ?? {})}`).toBe(401)
    expect(r.body).not.toMatch(/CANARY|someone|test-token/)
    expect(r.headers['set-cookie']).toBeUndefined()
  }
  expect(loads()).toBe(0)
})

it('the token in the URL opens the page and sets a cookie that opens the next ones', async () => {
  const { get } = await boot(TOKEN)
  const first = await get(`/?token=${TOKEN}`)
  expect(first.status).toBe(200)
  expect(first.body).toContain(CANARY)
  expect(first.body).not.toContain(TOKEN)
  const [cookie] = first.headers['set-cookie'] ?? []
  expect(cookie).toMatch(/; HttpOnly/)
  expect(cookie).toMatch(/; SameSite=Strict/)
  const next = await get('/?q=CANARY', { cookie: `a=b; ${cookie!.split(';')[0]}` })
  expect(next.status).toBe(200)
  expect(next.body).toContain(CANARY)
})

it('the name check still comes first', async () => {
  const { get } = await boot(TOKEN)
  expect((await get(`/?token=${TOKEN}`, { host: 'evil.example' })).status).toBe(403)
})

it('without a token option nothing changes, and an empty token is refused at start', async () => {
  const { get } = await boot()
  const r = await get('/')
  expect(r.status).toBe(200)
  expect(r.headers['set-cookie']).toBeUndefined()
  expect(() => createUiServer({ load: async () => [], where: '', token: '' })).toThrow('token')
})
