/**
 * One config reader (#1220, #1934).
 *
 * config.yaml is read block by block: a top-level block that cannot be read
 * falls back on its own and is recorded as a config issue, and every other
 * block loads, the stores list first of all. An ignored value is recorded
 * with its key path, a reason and the value's type, never the value. A file
 * that cannot be read at all loads no store and turns automatic scope routing
 * off; a missing file is a fresh install, not a problem.
 *
 * What must break for these to fail: a whole-file parse (one bad block drops
 * every store); a fallback that swallows a value without recording it; a
 * routing gate that stays open when the file cannot be read.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { chmodSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import yaml from 'js-yaml'
import { Plur, loadConfig, pinDecision, readConfig } from '../src/index.js'
import { PlurConfigSchema } from '../src/schemas/config.js'

const dirs: string[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function home(text?: string): { dir: string; file: string } {
  const dir = mkdtempSync(join(tmpdir(), 'plur-config-reader-'))
  dirs.push(dir)
  const file = join(dir, 'config.yaml')
  if (text !== undefined) writeFileSync(file, text)
  return { dir, file }
}

/** Every `[plur:config]` line written to stderr while `fn` runs. */
function configLines(): string[] {
  const lines: string[] = []
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    const line = args.map(String).join(' ')
    if (line.includes('[plur:config]')) lines.push(line)
  })
  return lines
}

const STORES = [
  { path: '/tmp/plur-config-reader-team.yaml', scope: 'project:reader-a' },
  { url: 'https://plur.example.com', token: 't', scope: 'group:acme/eng', shared: true },
]
const SCOPES = STORES.map(s => s.scope)

const SHAPE = PlurConfigSchema.shape as Record<string, { safeParse(v: unknown): { success: boolean } }>
const BLOCKS = Object.keys(SHAPE)

/** A value of the wrong type for this block, by the block's own schema. */
function wrongType(block: string): unknown {
  for (const candidate of ['wrong-type', 42]) if (!SHAPE[block]!.safeParse(candidate).success) return candidate
  throw new Error(`no wrong-typed value found for ${block}`)
}

describe('one bad block does not take the stores with it (#1934)', () => {
  it('the list of blocks comes from the schema and is not empty', () => {
    expect(BLOCKS.length).toBeGreaterThan(20)
    expect(BLOCKS).toContain('stores')
    expect(BLOCKS).toContain('pinning')
    expect(BLOCKS).toContain('scope_routing')
  })

  for (const block of BLOCKS.filter(b => b !== 'stores')) {
    it(`${block} of the wrong type: every store loads and one issue names ${block}`, () => {
      const { file } = home(yaml.dump({ stores: STORES, [block]: wrongType(block) }))
      configLines()
      expect((loadConfig(file).stores ?? []).map(s => s.scope)).toEqual(SCOPES)
      const read = readConfig(file)
      expect(read.status).toBe('ok')
      expect((read.config.stores ?? []).map(s => s.scope)).toEqual(SCOPES)
      expect(read.issues.map(i => i.key)).toEqual([block])
    })
  }

  it('stores of the wrong type: no store, one issue names stores, and the other settings load', () => {
    const { file } = home(yaml.dump({ stores: 'wrong-type', unscoped_default: 'local', dismissed_scopes: ['group:a/b'] }))
    configLines()
    const config = loadConfig(file)
    expect(config.unscoped_default).toBe('local')
    expect(config.dismissed_scopes).toEqual(['group:a/b'])
    expect(config.stores ?? []).toEqual([])
    expect(readConfig(file).issues.map(i => i.key)).toEqual(['stores'])
  })

  for (const [name, pinning] of [['pinning: deny', 'pinning: deny\n'], ['an empty pinning:', 'pinning:\n']] as const) {
    it(`${name} leaves every store loaded, and the pin policy fails safe`, async () => {
      const { dir, file } = home(`${pinning}index: false\n${yaml.dump({ stores: STORES })}`)
      const lines = configLines()
      expect((loadConfig(file).stores ?? []).map(s => s.scope)).toEqual(SCOPES)
      const plur = new Plur({ path: dir, autoDiscover: false })
      // The first row is the primary store; the configured ones follow.
      expect((await plur.listStores()).slice(1).map(s => s.scope)).toEqual(SCOPES)
      // The owner meant to restrict pinning: the block that cannot be read is `request`, never `allow`.
      expect(pinDecision(loadConfig(file), 'agent')).toBe('request')
      expect(plur.configIssues().map(i => i.key)).toEqual(['pinning'])
      expect(lines.some(l => l.includes('pinning'))).toBe(true)
    })
  }

  it('an invalid key inside a block is ignored alone: the rest of the block loads', () => {
    const { file } = home(yaml.dump({ stores: STORES, dedup: { mode: 'cosine', threshold: 5 } }))
    configLines()
    const read = readConfig(file)
    expect(read.config.dedup).toEqual({ mode: 'cosine' })
    expect(read.issues.map(i => i.key)).toEqual(['dedup.threshold'])
    expect((read.config.stores ?? []).map(s => s.scope)).toEqual(SCOPES)
  })

  it('auto_route_scope that cannot be read turns routing off, not on (the only reason to set it)', () => {
    const { file } = home('auto_route_scope: off\n')
    configLines()
    expect(loadConfig(file).auto_route_scope).toBe(false)
  })
})

describe('an ignored value is recorded, not swallowed (#1220)', () => {
  it('scope_routing.match_threshold: 2 is logged by key, once, and listed as a config issue', () => {
    const { dir } = home(yaml.dump({ index: false, stores: STORES, scope_routing: { match_threshold: 2, weight_tag: 0.7 } }))
    const lines = configLines()
    const plur = new Plur({ path: dir, autoDiscover: false })
    // More loads of the same file: the issue is said once per instance.
    plur.getScopeRoutingConfig()
    const { atime } = statSync(join(dir, 'config.yaml'))
    utimesSync(join(dir, 'config.yaml'), atime, new Date(Date.now() + 5_000))
    expect(plur.reloadConfigIfChanged()).toBe(true)

    expect(lines.filter(l => l.includes('scope_routing.match_threshold'))).toHaveLength(1)
    const issues = plur.configIssues()
    expect(issues.map(i => i.key)).toEqual(['scope_routing.match_threshold'])
    expect(issues[0]).toMatchObject({ key: 'scope_routing.match_threshold', value_type: 'number' })
    expect(issues[0]!.reason).toMatch(/at most 1/)
    // The valid neighbour is kept; the invalid one falls back to the default.
    expect(plur.getScopeRoutingConfig()).toEqual({ weight_tag: 0.7 })
  })

  it('an issue carries the type of the value, never the value', () => {
    const SECRET = 'hunter2-not-for-logs'
    const { dir } = home(yaml.dump({
      index: false,
      registry_url: SECRET,
      postgres: { max_connections: SECRET },
      stores: [{ url: 'https://plur.example.com', token: SECRET, scope: 42 }],
    }))
    const lines = configLines()
    const plur = new Plur({ path: dir, autoDiscover: false })
    const issues = plur.configIssues()
    expect(issues.map(i => i.key).sort()).toEqual(['postgres.max_connections', 'registry_url', 'stores[0]'])
    expect(issues.every(i => typeof i.reason === 'string' && i.reason.length > 0)).toBe(true)
    expect(issues.find(i => i.key === 'registry_url')!.value_type).toBe('string')
    expect(JSON.stringify(issues)).not.toContain(SECRET)
    expect(lines.length).toBeGreaterThan(0)
    expect(lines.join('\n')).not.toContain(SECRET)
  })

  it('a config with nothing wrong has no issue and logs nothing', () => {
    const { dir } = home(yaml.dump({ index: false, stores: STORES, scope_routing: { match_threshold: 0.8 }, pinning: { agents: 'deny' } }))
    const lines = configLines()
    const plur = new Plur({ path: dir, autoDiscover: false })
    expect(plur.configIssues()).toEqual([])
    expect(plur.configStatus()).toBe('ok')
    expect(lines).toEqual([])
  })
})

describe('a config.yaml that cannot be read at all (C3)', () => {
  const routed = (dir: string) => ({ path: join(dir, 'core-store.yaml'), scope: 'user:plur-core', description: 'Core', covers: ['plur.*', 'embeddings', 'core'] })
  const good = (dir: string) => yaml.dump({ index: false, embeddings: { enabled: false }, stores: [routed(dir)] })
  // A different statement each time: a repeated one is answered from the engram already stored.
  let n = 0
  const save = (plur: Plur) => plur.learn(`the embeddings index for the core engine, note ${++n}`, { domain: 'plur.core.embeddings', tags: ['embeddings'] }) as
    Promise<{ scope: string; structured_data?: { _routed?: unknown } }>
  const touch = (file: string) => utimesSync(file, new Date(), new Date(Date.now() + 5_000))

  it('broken YAML: no store, the unscoped save is not routed, and the warning says "0 stores loaded" and names the file', async () => {
    const { dir, file } = home()
    const GOOD = good(dir)
    writeFileSync(file, GOOD)
    const lines = configLines()
    const plur = new Plur({ path: dir, autoDiscover: false })
    // Precondition: with the file readable, this save is routed to the store.
    expect((await save(plur)).scope).toBe('user:plur-core')
    expect(lines).toEqual([])

    writeFileSync(file, `${GOOD}oops: [unclosed\n`)
    touch(file)
    const unrouted = await save(plur)
    expect(unrouted.scope).toBe('global')
    expect(unrouted.structured_data?._routed).toBeUndefined()
    expect((await plur.listStores()).slice(1)).toEqual([])
    expect(plur.configStatus()).toBe('unreadable')
    expect(plur.configIssues().map(i => i.key)).toEqual(['(file)'])
    const warning = lines.find(l => l.includes('0 stores loaded'))
    expect(warning).toBeDefined()
    expect(warning).toContain(file)
    expect(warning).toMatch(/routing (is )?off/)

    // Repaired: the same save is routed again, and the issue is gone.
    writeFileSync(file, GOOD)
    utimesSync(file, new Date(), new Date(Date.now() + 10_000))
    expect((await save(plur)).scope).toBe('user:plur-core')
    expect(plur.configIssues()).toEqual([])
  })

  it('the routing gate itself is closed: stores still in memory are not routed to while the file is unreadable', async () => {
    const { dir, file } = home()
    const GOOD = good(dir)
    writeFileSync(file, GOOD)
    configLines()
    const plur = new Plur({ path: dir, autoDiscover: false })
    writeFileSync(file, `${GOOD}oops: [unclosed\n`)
    touch(file)
    expect(plur.reloadConfigIfChanged()).toBe(true)
    // What a stale in-memory list would look like: the store is back, the file is still unreadable.
    const internals = plur as unknown as { config: Record<string, unknown> }
    internals.config = { ...internals.config, stores: [{ ...routed(dir), shared: false, readonly: false }] }
    expect(plur.previewAutoRoute({ statement: 'the embeddings index for the core engine', domain: 'plur.core.embeddings', tags: ['embeddings'] }).action).toBe('no-match')
    expect((await save(plur)).scope).toBe('global')
  })

  it('a file that is a list, not a mapping, is unreadable too', () => {
    const { file } = home('- stores\n- pinning\n')
    const lines = configLines()
    const read = readConfig(file)
    expect(read.status).toBe('unreadable')
    expect(read.config.stores ?? []).toEqual([])
    expect(read.config.auto_route_scope).toBe(false)
    loadConfig(file)
    expect(lines.some(l => l.includes('0 stores loaded') && l.includes(file))).toBe(true)
  })

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('a file without read permission: no store, routing off, "0 stores loaded"', () => {
    const { dir, file } = home()
    writeFileSync(file, good(dir))
    const lines = configLines()
    chmodSync(file, 0o000)
    try {
      const read = readConfig(file)
      expect(read.status).toBe('unreadable')
      expect(read.config.auto_route_scope).toBe(false)
      expect(read.issues.map(i => i.key)).toEqual(['(file)'])
      loadConfig(file)
      expect(lines.some(l => l.includes('0 stores loaded') && l.includes(file))).toBe(true)
    } finally {
      chmodSync(file, 0o600)
    }
  })

  it('the warning for broken YAML does not quote the file', () => {
    const SECRET = 'plur_sk_broken-yaml-secret'
    const { file } = home(`stores:\n  - url: https://plur.example.com\n    token: ${SECRET}\n    scope: [unclosed\n`)
    const lines = configLines()
    loadConfig(file)
    expect(lines.some(l => l.includes('0 stores loaded'))).toBe(true)
    expect(lines.join('\n')).not.toContain(SECRET)
    expect(JSON.stringify(readConfig(file).issues)).not.toContain(SECRET)
  })
})

describe('a missing config.yaml is a fresh install', () => {
  it('no issue, the defaults, no warning', () => {
    const { dir, file } = home()
    const lines = configLines()
    const read = readConfig(file)
    expect(read).toEqual({ config: PlurConfigSchema.parse({}), issues: [], status: 'missing' })
    expect(loadConfig(file)).toEqual(PlurConfigSchema.parse({}))
    const plur = new Plur({ path: dir, autoDiscover: false })
    expect(plur.configIssues()).toEqual([])
    expect(plur.configStatus()).toBe('missing')
    expect(lines).toEqual([])
  })

  it('an empty file is an empty config, not a problem', () => {
    const { file } = home('# nothing set yet\n')
    const lines = configLines()
    expect(readConfig(file)).toEqual({ config: PlurConfigSchema.parse({}), issues: [], status: 'ok' })
    expect(lines).toEqual([])
  })
})
