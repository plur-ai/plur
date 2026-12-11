import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, realpathSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import yaml from 'js-yaml'
import {
  FEEDBACK_SOURCE_CAPABILITY,
  Plur,
  PlurError,
  RemoteOnlyWriteError,
  type FolderPolicy,
} from '../src/index.js'
import { StubServer } from './helpers/stub-server.js'
import { backgroundPushesSettled } from './helpers/background-pushes.js'

const TOKEN = 'for-folder-view-token'
const TEAM = 'group:acme/team'

let server: StubServer
let url: string
let base: string
let home: string
let root: string
let roDir: string
let onDir: string
let offDir: string
let prevHome: string | undefined

beforeAll(async () => {
  server = new StubServer(TOKEN)
  url = (await server.start()).url
})

afterAll(async () => {
  await server.stop()
})

beforeEach(() => {
  server.reset()
  base = realpathSync(mkdtempSync(join(tmpdir(), 'plur-for-folder-')))
  home = join(base, 'home')
  root = join(home, '.plur')
  roDir = join(home, 'team-ro')
  onDir = join(home, 'ordinary')
  offDir = join(home, 'disabled')
  for (const d of [root, roDir, onDir, offDir]) mkdirSync(d, { recursive: true })
  prevHome = process.env.HOME
  process.env.HOME = home
  writeFileSync(join(root, 'config.yaml'), yaml.dump({
    index: false,
    embeddings: { enabled: false },
    stores: [{ url, token: TOKEN, scope: TEAM, shared: true, readonly: false }],
  }))
  writeFileSync(join(root, 'folders.yaml'), yaml.dump({
    version: 1,
    folders: [
      { path: roDir, plur: 'remote-only', scope: TEAM },
      { path: onDir, plur: 'on' },
      { path: offDir, plur: 'off' },
    ],
  }))
})

afterEach(async () => {
  await backgroundPushesSettled(root).catch(() => {})
  process.env.HOME = prevHome
  rmSync(base, { recursive: true, force: true })
})

describe('plur.forFolder() immutable scoped views', () => {
  it('leaves parent Plur binding state completely unmutated', () => {
    const plur = new Plur({ path: root, autoDiscover: false })
    expect(plur.remoteOnlyFolder()).toBeNull()
    expect(plur.folderBinding).toBeNull()
    expect(plur._boundFolder).toBeNull()
    expect(plur._boundMode).toBeUndefined()
    expect(plur._boundWithheld).toBeUndefined()

    const roView = plur.forFolder(roDir)
    const onView = plur.forFolder(onDir)
    const offView = plur.forFolder(offDir)

    // Parent stays completely untouched
    expect(plur.remoteOnlyFolder()).toBeNull()
    expect(plur.folderBinding).toBeNull()
    expect(plur._boundFolder).toBeNull()
    expect(plur._boundMode).toBeUndefined()
    expect(plur._boundWithheld).toBeUndefined()

    // Each view has its own frozen binding
    expect(roView.remoteOnlyFolder()).toEqual({ folder: roDir, scope: TEAM })
    expect(roView.folderBinding?.mode).toBe('remote-only')
    expect(roView._folderMode()).toBe('remote-only')

    expect(onView.remoteOnlyFolder()).toBeNull()
    expect(onView.folderBinding?.mode).toBe('on')
    expect(onView._folderMode()).toBe('on')

    expect(offView.remoteOnlyFolder()).toBeNull()
    expect(offView.folderBinding?.mode).toBe('off')
    expect(offView._folderMode()).toBe('off')

    // Deriving another view from a view stays flat off root and does not mutate either view
    const nested = roView.forFolder(onDir)
    expect(nested.remoteOnlyFolder()).toBeNull()
    expect(nested.folderBinding?.mode).toBe('on')
    expect(roView.remoteOnlyFolder()).toEqual({ folder: roDir, scope: TEAM })
    expect(Object.getPrototypeOf(nested)).toBe(plur)
  })

  it('interleaves concurrent remote-only and on views across learn/recall/inject/status with zero cross-contamination', async () => {
    const plur = new Plur({ path: root, autoDiscover: false })
    // Seed a personal memory on the parent and a team memory on the stub server
    await plur.learn('personal dentist reminder PERSONAL_SECRET_TOKEN_111', { scope: 'global' })
    await plur.learnRouted('team deployment checklist TEAM_SHARED_TOKEN_222', { scope: TEAM })
    await plur.warmRemoteCaches()

    const roView = plur.forFolder(roDir)
    const onView = plur.forFolder(onDir)
    const withheldPolicy: FolderPolicy = {
      mode: 'on',
      remoteAllowed: false,
      source: 'plur-yaml',
      withheld: { servers: 'all', certain: true },
    }
    const withheldView = plur.forFolderPolicy(onDir, withheldPolicy)

    // Interleave concurrent async operations across all views simultaneously
    const [
      roPersonalLearnErr,
      onLearnResult,
      roTeamLearnResult,
      roRecall,
      onRecall,
      roInject,
      onInject,
      roStatus,
      onStatus,
    ] = await Promise.all([
      roView.learn('cannot save personal here', { scope: 'global' }).then(() => null, e => e as Error),
      onView.learn('ordinary folder personal note ON_VIEW_TOKEN_333', { scope: 'global' }),
      roView.learnRouted('team note from ro view RO_VIEW_TOKEN_444'),
      roView.recall('PERSONAL_SECRET_TOKEN_111', { limit: 20 }),
      onView.recall('PERSONAL_SECRET_TOKEN_111', { limit: 20 }),
      roView.injectHybrid('dentist PERSONAL_SECRET_TOKEN_111 checklist TEAM_SHARED_TOKEN_222'),
      onView.injectHybrid('dentist PERSONAL_SECRET_TOKEN_111'),
      roView.status(),
      onView.status(),
    ])

    // 1. Remote-only view refused personal write; on view saved locally; ro view routed to team scope
    expect(roPersonalLearnErr).toBeInstanceOf(RemoteOnlyWriteError)
    expect(onLearnResult.scope).toBe('global')
    expect(roTeamLearnResult.scope).toBe(TEAM)

    // 2. Remote-only recall & inject NEVER see personal memories while concurrent on-view DOES
    expect(JSON.stringify(roRecall)).not.toContain('PERSONAL_SECRET_TOKEN_111')
    expect(JSON.stringify(onRecall)).toContain('PERSONAL_SECRET_TOKEN_111')
    expect(JSON.stringify(roInject)).not.toContain('PERSONAL_SECRET_TOKEN_111')
    expect(JSON.stringify(onInject)).toContain('PERSONAL_SECRET_TOKEN_111')

    // 3. Status reflects each view's corpus independently (on-view sees personal rows; ro-view does not)
    expect(onStatus.engram_count).toBeGreaterThan(roStatus.engram_count)

    // 4. Server withholding stays isolated per view
    expect(withheldView._withholdsServer(url)).toBe(true)
    expect(withheldView._withholdsServer(url, { certain: true })).toBe(true)
    expect(onView._withholdsServer(url)).toBe(false)
    expect(roView._withholdsServer(url)).toBe(false)
    expect(plur._withholdsServer(url)).toBe(false)

    // 5. Parent instance was still never bound
    expect(plur.remoteOnlyFolder()).toBeNull()
    expect(plur._boundFolder).toBeNull()
  })

  it('shares one EngineRuntime across parent and all views (stores, remote pool, capabilities, session scopes, config)', async () => {
    const plur = new Plur({ path: root, autoDiscover: false })
    const viewA = plur.forFolder(roDir)
    const viewB = plur.forFolder(onDir)

    expect(viewA._runtime).toBe(plur._runtime)
    expect(viewB._runtime).toBe(plur._runtime)
    expect(viewA._remoteStores).toBe(plur._remoteStores)
    expect(viewB._remoteStores).toBe(plur._remoteStores)
    expect(viewA._runtime.remoteCapabilities).toBe(plur._runtime.remoteCapabilities)
    expect(viewA._sessionScopes).toBe(plur._sessionScopes)
    expect(viewA.primaryStore).toBe(plur.primaryStore)

    // Mutating session scopes via one view is reflected through shared runtime
    viewA.setSessionScope('project:shared-runtime', { session: 'sess-1' })
    expect(viewB.getSessionScope({ session: 'sess-1' })).toBe('project:shared-runtime')
    expect(plur.getSessionScope({ session: 'sess-1' })).toBe('project:shared-runtime')

    // Reloading config on a view updates EngineRuntime.config (no shadowing on view)
    writeFileSync(join(root, 'config.yaml'), yaml.dump({
      index: false,
      embeddings: { enabled: false },
      injection_budget: 7777,
      stores: [{ url, token: TOKEN, scope: TEAM, shared: true, readonly: false }],
    }))
    // Bump stamp difference if written within the same ms
    plur.configStamp = 'stale'
    expect(viewA.reloadConfigIfChanged()).toBe(true)
    expect(viewA.injectionBudget()).toBe(7777)
    expect(viewB.injectionBudget()).toBe(7777)
    expect(plur.injectionBudget()).toBe(7777)

    // Client runtime attribution via Plur.withRuntime(root, ...) flows into scoped views
    const saved = await Plur.withRuntime(plur, { name: 'mcp-host', version: '2.0.0' }, async () => {
      return await viewB.learn('client runtime propagates into views', { scope: 'global' })
    })
    expect(saved.attribution?.runtime).toEqual({ name: 'mcp-host', version: '2.0.0' })
  })

  it('fails closed with PlurError when mutating folder binding on a fixed view', () => {
    const plur = new Plur({ path: root, autoDiscover: false })
    const view = plur.forFolder(roDir)

    for (const call of [
      () => view.bindFolder(onDir),
      () => view.bindFolderPolicy(onDir, { mode: 'on', remoteAllowed: false, source: 'map' }),
      () => view.bindFolderUnresolved(onDir, 'boom'),
    ]) {
      let caught: unknown
      try {
        call()
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(PlurError)
      expect((caught as PlurError).code).toBe('fixed_folder_binding')
    }

    // Binding on the view remained intact and root bindFolder still works
    expect(view.remoteOnlyFolder()).toEqual({ folder: roDir, scope: TEAM })
    plur.bindFolder(roDir)
    expect(plur.remoteOnlyFolder()).toEqual({ folder: roDir, scope: TEAM })
    plur.bindFolder(onDir)
    expect(plur.remoteOnlyFolder()).toBeNull()
  })

  it('isolates remote capability caches across separate Plur instances while sharing within one runtime', async () => {
    server.setMe({ scopes: [TEAM], capabilities: [FEEDBACK_SOURCE_CAPABILITY] })

    const engineA = new Plur({ path: root, autoDiscover: false })
    const engineAView = engineA.forFolder(onDir)
    const engineB = new Plur({ path: root, autoDiscover: false })

    // Engine A fetches /me and caches FEEDBACK_SOURCE_CAPABILITY in engineA._runtime
    const driverA = engineA._getRemoteDriver({ url, token: TOKEN, scope: TEAM })
    expect(await driverA.hasCapability(FEEDBACK_SOURCE_CAPABILITY)).toBe(true)
    expect(driverA.knownCapability(FEEDBACK_SOURCE_CAPABILITY)).toBe(true)

    // Server changes advertised capabilities to empty
    server.setMe({ scopes: [TEAM], capabilities: [] })

    // Engine A's scoped view shares engineA's runtime capability cache (still cached true, no new /me)
    const driverAView = engineAView._getRemoteDriver({ url, token: TOKEN, scope: TEAM })
    expect(driverAView).toBe(driverA)
    expect(driverAView.knownCapability(FEEDBACK_SOURCE_CAPABILITY)).toBe(true)
    expect(await driverAView.hasCapability(FEEDBACK_SOURCE_CAPABILITY)).toBe(true)

    // Separate Engine B has an isolated capability cache — it knows nothing yet and queries /me fresh
    const driverB = engineB._getRemoteDriver({ url, token: TOKEN, scope: TEAM })
    expect(driverB).not.toBe(driverA)
    expect(driverB.knownCapability(FEEDBACK_SOURCE_CAPABILITY)).toBe(false)
    expect(await driverB.hasCapability(FEEDBACK_SOURCE_CAPABILITY)).toBe(false)

    // Engine A's cache was NOT affected by Engine B
    expect(engineA._runtime.remoteCapabilities).not.toBe(engineB._runtime.remoteCapabilities)
    expect(driverA.knownCapability(FEEDBACK_SOURCE_CAPABILITY)).toBe(true)
  })
})
