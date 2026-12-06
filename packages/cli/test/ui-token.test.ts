// `plur ui` asks for a token whenever the viewer can be reached under a network name (#1016).
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'

const CLI = join(import.meta.dirname, '..', 'dist', 'index.js')

const freePort = () => new Promise<number>(resolve => {
  const s = createServer().listen(0, '127.0.0.1', () => {
    const { port } = s.address() as AddressInfo
    s.close(() => resolve(port))
  })
})

/** Run `plur ui` until it printed its URL; gives the URL and the rest of the output. */
async function viewer(args: string[], use: (url: string, out: () => string) => Promise<void>) {
  const home = mkdtempSync(join(tmpdir(), 'plur-ui-token-'))
  const port = await freePort()
  const child = spawn(process.execPath, [CLI, 'ui', '--no-open', '--port', String(port), '--path', home, ...args], {
    cwd: home, env: { ...process.env, HOME: home, USERPROFILE: home, PLUR_DISABLE_EMBEDDINGS: '1' },
  })
  let out = ''
  child.stdout.on('data', d => { out += String(d) })
  child.stderr.on('data', d => { out += String(d) })
  const ended = new Promise<void>(resolve => child.once('exit', () => resolve()))
  try {
    await expect.poll(() => out, { timeout: 45_000 }).toMatch(/Ctrl-C to stop/)
    await use(/http:\/\/\S+/.exec(out)![0], () => out)
  } finally {
    child.kill('SIGKILL')
    await ended
    rmSync(home, { recursive: true, force: true })
  }
}

it.each([
  ['an all-interfaces bind', ['--host', '0.0.0.0']],
  ['a loopback bind that answers to a network name', ['--allow-host', 'memory.example']],
])('%s: 401 without the printed token, 200 with it', async (_name, args) => {
  await viewer(args, async (url, out) => {
    const token = new URL(url).searchParams.get('token')
    expect(token).toMatch(/^[\w-]{43}$/)
    expect((await fetch(new URL('/', url))).status).toBe(401)
    expect((await fetch(url)).status).toBe(200)
    expect(out()).not.toContain('no authentication')
  })
}, 60_000)

it('on loopback the URL has no token and the page opens as before', async () => {
  await viewer([], async url => {
    expect(new URL(url).search).toBe('')
    expect((await fetch(url)).status).toBe(200)
  })
}, 60_000)
