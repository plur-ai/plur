// PRV-9: In a repository whose git origin is not one listed for a team store,
// PLUR sends no request to that team server, even when the store is set to
// always connect.
//
// Two real git repositories with the same team store configured (dial: always,
// for the entry and for its scope): one whose origin the store lists, one whose
// origin it does not. Every operation is first run in the LISTED repository as
// the control (some request must arrive, or "none" below would mean nothing),
// then the same list in the unlisted one, where the server must receive nothing
// at all: no search, no save, no identity check. "Nothing" is every request of
// any route (HostileServer.requests).
//
// Surfaces: the MCP server (the repository is the editor's workspace folder),
// the CLI and the first-message hook, each started in the repository.
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Plur } from '../../packages/core/src/index.js'
import { HostileServer } from '../helpers/hostile-server.js'
import { useEmbedder } from '../helpers/store.js'
import { pathHarness, type PathHarness } from '../helpers/surface-paths.js'
import { isolateGit } from '../helpers/sync-packs-durability-history-git.js'

const SCOPE = 'project:example/team/app'
const TOPIC = 'canary releases of the billing service'

type Op = (h: PathHarness) => Promise<string>
const mcp = (tool: string, args: Record<string, unknown>): Op => async h => {
  const r = await h.mcp(tool, args)
  if (r.raw?.isError) throw new Error(`${tool} failed: ${r.text.slice(0, 300)}`)
  return r.text
}
const cli = (args: string[], input?: (h: PathHarness) => string): Op => async h => {
  const r = await h.cli(args, { input: input?.(h) })
  // 2 is `plur recall` finding nothing.
  if (r.status !== 0 && r.status !== 2) throw new Error(`plur ${args[0]} exited ${r.status}: ${(r.stderr || r.stdout).slice(-300)}`)
  return r.stdout
}
const SURFACES: Record<string, Record<string, Op>> = {
  'MCP server': {
    'plur_session_start': mcp('plur_session_start', { task: TOPIC }),
    'plur_recall': mcp('plur_recall', { query: TOPIC }),
    'plur_recall, asking for my global memories': mcp('plur_recall', { query: TOPIC, scope: 'global' }),
    'plur_inject_hybrid': mcp('plur_inject_hybrid', { task: TOPIC }),
    'plur_learn': mcp('plur_learn', { statement: 'canary releases bake for an hour' }),
  },
  CLI: {
    'plur recall': cli(['recall', TOPIC, '--json']),
    'plur inject': cli(['inject', TOPIC]),
    'plur learn': cli(['learn', 'canary releases bake for two hours', '--json']),
  },
  'first-message hook': {
    'plur hook-inject': cli(['hook-inject'], h => JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: `eval-prv9-${h.workdir.length}-${Date.now()}`, prompt: TOPIC, cwd: h.workdir })),
  },
}

describe('PRV-9 in a repository the team store does not list, its server receives no request, even set to always connect', () => {
  const cleanups: Array<() => void | Promise<void>> = []
  afterEach(async () => { while (cleanups.length) await cleanups.pop()!() })

  async function fixture() {
    isolateGit()
    useEmbedder('off')
    const server = await HostileServer.start({ scopes: [SCOPE] })
    cleanups.push(() => server.stop())
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'plur-eval-prv9-')))
    cleanups.push(() => rmSync(home, { recursive: true, force: true }))
    const dir = join(home, '.plur')
    const repos = { listed: join(home, 'listed'), unlisted: join(home, 'unlisted') }
    for (const d of [dir, join(home, 'tmp'), ...Object.values(repos)]) mkdirSync(d)
    for (const [repo, path] of [[repos.listed, 'team/app'], [repos.unlisted, 'someone/else']]) {
      execFileSync('git', ['init', '-q', repo])
      execFileSync('git', ['-C', repo, 'remote', 'add', 'origin', `https://git.example.test/${path}.git`])
    }
    server.stub.setMe({ username: 'eval-user', org_id: 'example', scopes: [SCOPE], scopes_status: 'ok', gitlab_host: 'git.example.test', project_paths: { [SCOPE]: 'team/app' } } as never)
    writeFileSync(join(dir, 'config.yaml'), JSON.stringify({
      index: false, embeddings: { enabled: false },
      stores: [{
        url: server.url, token: server.token, scope: SCOPE, scopes: [SCOPE], dial: 'always', enterprise: {},
        scope_settings: { [SCOPE]: { dial: 'always' } },
        discovery: { status: 'ok', username: 'eval-user', key_expires_at: null, discovered_at: new Date().toISOString(), checked_at: new Date().toISOString(), gitlab_host: 'git.example.test', project_paths: { [SCOPE]: 'team/app' } },
      }],
    }), { mode: 0o600 })
    writeFileSync(join(dir, 'folders.yaml'), JSON.stringify({ version: 1, folders: Object.values(repos).map(path => ({ path, plur: 'on', trusted: true })) }))
    const prev = process.env.PLUR_REMOTE_RECALL
    process.env.PLUR_REMOTE_RECALL = 'on'
    cleanups.push(() => { process.env.PLUR_REMOTE_RECALL = prev })
    return { server, dir, repos, home }
  }

  for (const [surface, ops] of Object.entries(SURFACES)) {
    it(`${surface}`, async () => {
      const f = await fixture()
      const reached: Record<'listed' | 'unlisted', Record<string, string[]>> = { listed: {}, unlisted: {} }
      for (const which of ['listed', 'unlisted'] as const) {
        const plur = new Plur({ path: f.dir, cwd: f.repos[which], autoDiscover: false } as never)
        const h = await pathHarness({ plur, dir: f.dir }, { workdir: f.repos[which], env: { HOME: f.home, USERPROFILE: f.home, TMPDIR: join(f.home, 'tmp'), PLUR_REMOTE_RECALL: 'on' } })
        try {
          for (const [name, op] of Object.entries(ops)) {
            const before = f.server.requests.length
            await op(h)
            await new Promise(r => setTimeout(r, 250)) // background sends
            reached[which][name] = f.server.log().slice(before)
          }
        } finally { await h.close(); plur.close() }
      }
      expect(Object.values(reached.listed).flat().length,
        `precondition: in the repository the team store lists, ${surface} reaches the server; it received nothing, so "nothing" in the other repository would prove nothing`).toBeGreaterThan(0)
      const leaks = Object.entries(reached.unlisted).filter(([, r]) => r.length > 0)
      expect(leaks, 'in a repository whose git origin the team store does not list, the team server must receive no request; it received: ' +
        leaks.map(([name, r]) => `${name}: ${r.join(', ')}`).join(' | ')).toEqual([])
    }, 180_000)
  }
})
