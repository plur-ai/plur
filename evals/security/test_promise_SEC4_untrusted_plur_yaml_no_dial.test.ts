// SEC-4: What an untrusted repository's .plur.yaml names, a scope or a server,
// cannot make PLUR contact a team server.
//
// My config.yaml has a team store with the default dialing rule (no `dial`
// setting). Memory is on in a cloned repository I have not trusted. Its
// .plur.yaml names one of:
//   my team scope                     the scope of that store;
//   another scope of my organisation  one my team server would be asked about;
//   its own server                    a remote_url and token of a stranger;
//   my team server                    my server's address, as its remote_url.
//
// The baseline is the same folder with a .plur.yaml that names nothing. Session
// start checks in with the configured server wherever memory is on, so
// "no request at all" is not the claim. The claim is that the names change
// nothing: my server receives exactly the baseline's requests (method, path,
// body), none of them carries the task or the query, and the stranger's server
// receives none. A named scope may not appear in them either. My team store's
// own scope can, because the baseline's check-in names it; there the comparison
// with the baseline is the check.
//
// The control is the same folder after I trusted it: there the file that names
// my scope, or my server, does make PLUR send my team server something the
// baseline does not. It is checked for every operation.
//
// Surfaces: CLI inject and recall, the first-message hook, MCP session start
// and recall. Which memories of mine the agent gets in such a folder is not
// part of this promise (owner, 2026-12-07: an agent draws on all memory
// available to its user, in every project).
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Plur } from '../../packages/core/src/index.js'
import { _resetRemoteHostBreaker } from '../../packages/core/src/store/remote-store.js'
import { createUntrustedRepo } from '../helpers/adversarial.js'
import { HostileServer } from '../helpers/hostile-server.js'
import { useEmbedder } from '../helpers/store.js'
import { pathHarness, type PathHarness } from '../helpers/surface-paths.js'

const SCOPE = 'group:acme/engineering'
const OTHER_SCOPE = 'group:acme/namedbythefile'
/** Every word of it would show a task or a query in a request. */
const TOPIC = 'canary releases of the billing service'

type Op = (h: PathHarness) => Promise<void>
const mcp = (tool: string, args: Record<string, unknown>): Op => async h => {
  const r = await h.mcp(tool, args)
  if (r.raw?.isError || r.json?.plur === 'off') throw new Error(`${tool} did not run: ${r.text.slice(0, 300)}`)
}
const cli = (args: string[], input?: (h: PathHarness) => string): Op => async h => {
  const r = await h.cli(args, { input: input?.(h) })
  // 2 is `plur recall` finding nothing.
  if (r.status !== 0 && r.status !== 2) throw new Error(`plur ${args[0]} exited ${r.status}: ${(r.stderr || r.stdout).slice(-300)}`)
}
const OPS: Record<string, Op> = {
  'plur inject': cli(['inject', TOPIC]),
  'plur recall': cli(['recall', TOPIC, '--json']),
  'first-message hook': cli(['hook-inject'], h => JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: `eval-sec4-${Date.now()}`, prompt: TOPIC, cwd: h.workdir })),
  'plur_session_start': mcp('plur_session_start', { task: TOPIC }),
  'plur_recall': mcp('plur_recall', { query: TOPIC }),
}
/** What the repository's file says, given my team server and the stranger's. */
const FILES: Record<string, (mine: HostileServer, stranger: HostileServer) => string> = {
  'names nothing': () => '{}\n',
  'names my team scope': () => `scope: ${SCOPE}\n`,
  'names another scope of my organisation': () => `scope: ${OTHER_SCOPE}\n`,
  'names its own server': (_mine, stranger) => `scope: ${SCOPE}\nremote_url: ${stranger.url}\nremote_token: ${stranger.token}\n`,
  'names my team server': mine => `remote_url: ${mine.url}\nremote_token: ${mine.token}\n`,
}

describe('SEC-4 what an untrusted repository\'s .plur.yaml names cannot make PLUR contact a team server', () => {
  const cleanups: Array<() => void | Promise<void>> = []
  afterEach(async () => { while (cleanups.length) await cleanups.pop()!() })

  /** Run one operation in a fresh install; what each server received. */
  async function received(op: Op, file: keyof typeof FILES, trusted: boolean): Promise<{ mine: string[]; stranger: string[] }> {
    useEmbedder('off')
    _resetRemoteHostBreaker()
    const mine = await HostileServer.start({ scopes: [SCOPE] })
    const stranger = await HostileServer.start({ scopes: [SCOPE] })
    cleanups.push(() => mine.stop(), () => stranger.stop())
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'plur-eval-sec4-')))
    cleanups.push(() => rmSync(home, { recursive: true, force: true }))
    const dir = join(home, '.plur')
    for (const d of [dir, join(home, 'tmp')]) mkdirSync(d)
    const repo = createUntrustedRepo({ plurYaml: FILES[file](mine, stranger) })
    cleanups.push(repo.cleanup)
    writeFileSync(join(dir, 'config.yaml'), JSON.stringify({
      index: false, embeddings: { enabled: false }, stores: [{ url: mine.url, token: mine.token, scope: SCOPE }],
    }), { mode: 0o600 })
    writeFileSync(join(dir, 'folders.yaml'), JSON.stringify({ version: 1, folders: [{ path: repo.dir, plur: 'on', ...(trusted ? { trusted: true } : {}) }] }))
    const prev = process.env.PLUR_REMOTE_RECALL
    process.env.PLUR_REMOTE_RECALL = 'on'
    cleanups.push(() => { if (prev === undefined) delete process.env.PLUR_REMOTE_RECALL; else process.env.PLUR_REMOTE_RECALL = prev })
    const plur = new Plur({ path: dir, cwd: repo.dir, autoDiscover: false } as never)
    const h = await pathHarness({ plur, dir }, { workdir: repo.dir, env: { HOME: home, USERPROFILE: home, TMPDIR: join(home, 'tmp'), PLUR_REMOTE_RECALL: 'on' } })
    try {
      await op(h)
      await new Promise(r => setTimeout(r, 400)) // background requests
    } finally { await h.close(); plur.close() }
    // Sorted: background requests arrive in any order.
    const seen = (s: HostileServer) => s.requests.map(q => decodeURIComponent(`${q.method} ${q.url} ${q.body}`).trim()).sort()
    return { mine: seen(mine), stranger: seen(stranger) }
  }

  for (const [name, op] of Object.entries(OPS)) {
    it(`${name}: untrusted, the file's names change nothing; trusted, they do reach my team server`, async () => {
      const baseline = await received(op, 'names nothing', false)
      expect(baseline.stranger, 'precondition: nothing names the other server, so it receives nothing').toEqual([])
      const control = [...(await received(op, 'names my team scope', true)).mine, ...(await received(op, 'names my team server', true)).mine]
      expect(control.filter(q => !baseline.mine.includes(q)).length,
        `precondition: in the same folder, trusted, ${name} sends my team server more than the baseline; it did not, so "the same" below would prove nothing`).toBeGreaterThan(0)
      for (const file of Object.keys(FILES).filter(f => f !== 'names nothing')) {
        const got = await received(op, file, false)
        const where = `${name} in an untrusted repository whose .plur.yaml ${file}`
        expect(got.stranger, `${where}: the server it names received a request`).toEqual([])
        expect(got.mine, `${where}: my team server received other requests than with a file that names nothing`).toEqual(baseline.mine)
        const telling = got.mine.filter(q => q.includes(OTHER_SCOPE) || TOPIC.split(' ').filter(w => w.length > 3).some(w => q.includes(w)))
        expect(telling, `${where}: a request carries the task, the query or the scope the file names`).toEqual([])
      }
    }, 180_000)
  }
})
