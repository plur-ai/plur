// OFF-2: Starting PLUR in a folder where memory is off does not touch memory at all.
//
// today: broken (issue 1523). The MCP server is started the way an editor
// starts it: the process's folder is a project folder marked `off` in my
// folder map, and that folder holds its own `.plur/engrams.yaml`. Starting
// the engine and the server, and letting startup work settle, must change no
// file in my PLUR home and none in the project's store.
//
// The server also asks npm for the latest version in a child process and may
// write what it hears long after start. The second test runs the server as its
// own process with a stand-in npm (helpers/npm-stub.ts), waits until npm has
// answered and the write would have happened, and only then compares. Its
// control is the same start in a folder where memory is on, where that write
// does appear.
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Plur } from '../../packages/core/src/index.js'
import { setEmbeddingsEnabled } from '../../packages/core/src/embeddings.js'
import { REPO, tsxLoader } from '../helpers/agent-tools-hooks-cli.js'
import { npmStub } from '../helpers/npm-stub.js'
import { connectMcp, offlineFetch, snapshotTree, treeChanges, writeFolderMap } from '../helpers/privacy-folders-team-mcp.js'

const PROJECT_ENGRAMS = `engrams:
  - id: ENG-2026-01-01-001
    version: 2
    status: active
    consolidated: false
    type: behavioral
    scope: project:offsite
    visibility: private
    statement: the offsite project keeps its build cache on the scratch disk
    activation: { retrieval_strength: 0.7, storage_strength: 1, frequency: 0, last_accessed: '2026-01-01' }
    feedback_signals: { positive: 0, negative: 0, neutral: 0 }
    knowledge_anchors: []
    associations: []
    derivation_count: 1
    pack: null
    abstract: null
    derived_from: null
    polarity: null
`

describe('OFF-2 starting PLUR in an off folder does not touch memory', () => {
  const dirs: string[] = []
  let net: ReturnType<typeof offlineFetch> | undefined
  let close: (() => Promise<void>) | undefined
  afterEach(async () => {
    await close?.(); close = undefined
    net?.restore(); net = undefined
    vi.restoreAllMocks()
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })

  it('engine and MCP server start in an off folder that has its own store', async () => {
    net = offlineFetch()
    setEmbeddingsEnabled(false, 'eval: embeddings off')
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'plur-eval-off2-home-')))
    const project = realpathSync(mkdtempSync(join(tmpdir(), 'plur-eval-off2-project-')))
    dirs.push(home, project)
    writeFileSync(join(home, 'config.yaml'), 'embeddings:\n  enabled: false\n')
    writeFileSync(join(home, 'engrams.yaml'), 'engrams: []\n')
    mkdirSync(join(project, '.plur'))
    writeFileSync(join(project, '.plur', 'engrams.yaml'), PROJECT_ENGRAMS)
    writeFolderMap(home, [{ path: project, plur: 'off' }])
    vi.spyOn(process, 'cwd').mockReturnValue(project)

    const homeBefore = snapshotTree(home)
    const projectBefore = snapshotTree(project)
    expect(Object.keys(projectBefore), 'precondition: the off folder holds a PLUR store').toContain(join('.plur', 'engrams.yaml'))

    // Start the engine and the server as the MCP entry point does.
    const plur = new Plur({ path: home })
    const conn = await connectMcp(plur)
    close = conn.close
    await plur.ready().catch(() => {})
    await plur.waitForIndex().catch(() => {})
    await new Promise(r => setTimeout(r, 300))

    const homeChanges = treeChanges(homeBefore, snapshotTree(home))
    const projectChanges = treeChanges(projectBefore, snapshotTree(project))
    expect(homeChanges, `expected starting PLUR in an off folder to change nothing in my PLUR home; it did: ${homeChanges.join(', ')}`).toEqual([])
    expect(projectChanges, `expected starting PLUR in an off folder to change nothing in that folder's store; it did: ${projectChanges.join(', ')}`).toEqual([])
  })

  it('the server process, once its update check has finished', async () => {
    const changes: Record<'on' | 'off', string[]> = { on: [], off: [] }
    for (const plur of ['on', 'off'] as const) {
      const root = realpathSync(mkdtempSync(join(tmpdir(), `plur-eval-off2-${plur}-`)))
      dirs.push(root)
      const home = join(root, '.plur'), project = join(root, 'project')
      for (const d of [home, project, join(root, 'tmp')]) mkdirSync(d)
      writeFileSync(join(home, 'config.yaml'), 'embeddings:\n  enabled: false\n')
      writeFileSync(join(home, 'engrams.yaml'), 'engrams: []\n')
      writeFolderMap(home, [{ path: project, plur }])
      const before = snapshotTree(home)
      const npm = npmStub('99.0.0')
      const env: NodeJS.ProcessEnv = { ...process.env, ...npm.env, HOME: root, USERPROFILE: root, TMPDIR: join(root, 'tmp'), XDG_CONFIG_HOME: join(root, '.config'), PLUR_PATH: home, PLUR_TELEMETRY: '', PLUR_DISABLE_EMBEDDINGS: '1' }
      for (const k of ['PLUR_NO_UPDATE_CHECK', 'NO_UPDATE_NOTIFIER', 'PLUR_OFFLINE', 'HF_HUB_OFFLINE', 'TRANSFORMERS_OFFLINE', 'CI']) delete env[k]
      const server = spawn(process.execPath, ['--import', tsxLoader(), join(REPO, 'packages', 'mcp', 'src', 'index.ts')], { env, cwd: project, stdio: ['pipe', 'pipe', 'pipe'] })
      let said = ''
      server.stderr.on('data', d => { said += String(d) })
      server.stdout.on('data', d => { said += String(d) })
      try {
        server.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'eval', version: '1' } } }) + '\n')
        const end = Date.now() + 30_000
        while (Date.now() < end && !(said.includes('"serverInfo"') && npm.answered() > 0)) await new Promise(r => setTimeout(r, 50))
        expect(said, `precondition: the MCP server started in a folder where memory is ${plur}; it said ${said.slice(0, 400)}`).toContain('"serverInfo"')
        await npm.settle(1500)
        // server.pid holds the server's process id and nothing of my memory; the
        // promise is about memory. (The owner may decide otherwise.)
        changes[plur] = treeChanges(before, snapshotTree(home)).filter(c => c !== 'created server.pid')
      } finally {
        await new Promise<void>(r => { server.once('close', () => r()); server.kill('SIGKILL') })
        npm.restore()
      }
    }
    expect(changes.on.some(c => c.includes('update-check')), `precondition: where memory is on, this eval sees the update check's late write; it saw ${JSON.stringify(changes.on)}`).toBe(true)
    expect(changes.off, `expected starting the server in an off folder to change nothing in my PLUR home; once its update check had finished it had: ${changes.off.join(', ')}`).toEqual([])
  }, 120_000)
})
