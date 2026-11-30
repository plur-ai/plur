import { describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import yaml from 'js-yaml'
import { Plur } from '../src/index.js'
import { legacyScopeEntries, registerServerEntry } from '../src/server-discovery.js'

// A machine set up with an earlier client: one entry per scope at the
// server's /sse address, each with a session token (#1954).
const url = 'https://memory.example.invalid', sse = `${url}/sse`
const personalScope = 'user:example:member'
const jwtFor = (sub: string) => [JSON.stringify({ alg: 'HS256', typ: 'JWT' }), JSON.stringify({ sub }), 'synthetic-signature']
  .map(s => Buffer.from(s).toString('base64url')).join('.')
const jwt = jwtFor('legacy-member')
const token = 'plur_sk_' + 'n'.repeat(32)
const teams = ['group:example/platform', 'group:example/platform/search', 'project:example/platform/search/api']
const metadata = (scope: string) => ({ description: `Notes of ${scope}`, covers: [`example.${scope.length}`], sensitivity: { forbid: ['secrets'] } })
const legacyTeam = (scope: string, extra: Record<string, unknown> = {}) => ({ url: sse, scope, token: jwt, shared: true, readonly: false, ...metadata(scope), ...extra })
const legacyPersonal = { url: sse, scope: personalScope, token: jwt }
const reg = { url, token, personalScope, migrateLegacyPersonal: true, migrateLegacyScopes: teams }
const atServer = (stores: unknown[]) => stores.filter(s => typeof (s as { url?: unknown }).url === 'string' && String((s as { url: string }).url).startsWith(url))

describe('sign-in replaces the legacy per-scope entries of the same server (#1954)', () => {
  it('first sign-in: one entry for the server, every setting kept, no old token left', () => {
    const before = [legacyPersonal, ...teams.map(s => legacyTeam(s))]
    const snapshot = JSON.stringify(before)
    const result = registerServerEntry(before, reg)
    expect(atServer(result.stores)).toHaveLength(1)
    expect(result.entry.token).toBe(token)
    for (const scope of teams) {
      expect((result.entry.scope_settings as Record<string, unknown>)[scope]).toEqual(metadata(scope))
      expect(result.entry.pinned_scopes).toContain(scope)
    }
    expect(result.migratedLegacyScopes).toEqual(teams)
    expect(result.report.kept_separate).toEqual([])
    expect(JSON.stringify(result.stores)).not.toContain(jwt)
    expect(JSON.stringify(before)).toBe(snapshot)
  })

  it('installer run again: a server entry that already lists the scopes takes the legacy entries\' settings', () => {
    const server = { url, token, scope: personalScope, enterprise: { device_name: 'laptop' }, scopes: [personalScope, ...teams] }
    const result = registerServerEntry([...teams.map(s => legacyTeam(s)), server], reg)
    expect(result.stores).toHaveLength(1)
    expect(result.status).toBe('updated')
    for (const scope of teams) expect((result.entry.scope_settings as Record<string, unknown>)[scope]).toEqual(metadata(scope))
    expect(result.entry.scopes).toEqual([personalScope, ...teams])
    expect(result.migratedLegacyScopes).toEqual(teams)
    expect(JSON.stringify(result.stores)).not.toContain(jwt)
  })

  it('keeps a legacy entry whose settings conflict with the server entry\'s own settings for the scope', () => {
    const [first, ...rest] = teams
    const server = { url, token, scope: personalScope, enterprise: {}, scopes: [personalScope, ...teams],
      scope_settings: { [first]: { description: 'Set on the server entry' } } }
    const conflicting = legacyTeam(first)
    const result = registerServerEntry([conflicting, ...rest.map(s => legacyTeam(s)), server], reg)
    // Unchanged, old token included: an entry that stays is never given the new key.
    expect(result.stores).toContainEqual(conflicting)
    expect(result.report.kept_separate).toEqual([{ scope: first, why: 'metadata-differs' }])
    expect((result.entry.scope_settings as Record<string, unknown>)[first]).toEqual({ description: 'Set on the server entry' })
    expect(result.migratedLegacyScopes).toEqual(rest)
  })

  it('keeps an entry for a scope the new key was not granted, unchanged', () => {
    const extra = legacyTeam('group:example/left-this-team')
    const before = [legacyPersonal, ...teams.map(s => legacyTeam(s)), extra]
    const result = registerServerEntry(before, reg)
    expect(result.stores).toHaveLength(2)
    expect(result.stores).toContainEqual(extra)
    expect(result.report.kept_separate).toEqual([{ scope: 'group:example/left-this-team', why: 'different-token' }])
    expect(result.migratedLegacyScopes).toEqual(teams)
  })

  it.each([
    { token: 'plur_sk_' + 'o'.repeat(32) }, { token: 'not.a.jwt' }, { token_env: 'OTHER_TOKEN' },
    { readonly: true }, { url: 'https://other.example.invalid/sse' }, { url: 'https://member:secret@memory.example.invalid/sse' },
    { enterprise: {} },
  ])('does not replace an ineligible entry %j', override => {
    const entry = legacyTeam(teams[0], override)
    const snapshot = JSON.stringify(entry)
    const result = registerServerEntry([entry], { ...reg, migrateLegacyPersonal: false })
    expect(result.stores).toContainEqual(JSON.parse(snapshot))
    expect(result.migratedLegacyScopes).toEqual([])
    expect(JSON.stringify(entry)).toBe(snapshot)
  })

  it('two legacy entries for one scope: replaced when their settings agree, both kept when they differ', () => {
    const scope = teams[0]
    const same = registerServerEntry([legacyTeam(scope), legacyTeam(scope)], reg)
    expect(same.stores).toHaveLength(1)
    expect(same.migratedLegacyScopes).toEqual([scope, scope])
    const a = legacyTeam(scope), b = legacyTeam(scope, { description: 'Another description' })
    const differ = registerServerEntry([a, b], reg)
    expect(differ.stores).toHaveLength(3)
    expect(differ.stores).toContainEqual(a)
    expect(differ.stores).toContainEqual(b)
    expect(differ.migratedLegacyScopes).toEqual([])
    expect(differ.report.kept_separate).toEqual([{ scope, why: 'metadata-differs' }, { scope, why: 'metadata-differs' }])
  })

  it('ordinary registration keeps legacy entries with another token, as before', () => {
    const before = teams.map(s => legacyTeam(s))
    const result = registerServerEntry(before, { url, token, personalScope })
    expect(result.stores).toHaveLength(teams.length + 1)
    for (const entry of before) expect(result.stores).toContainEqual(entry)
    expect(result.migratedLegacyScopes).toEqual([])
  })

  it('a registration that replaces nothing reports unchanged on the second run', () => {
    const once = registerServerEntry([legacyPersonal, ...teams.map(s => legacyTeam(s))], reg)
    const twice = registerServerEntry(once.stores, reg)
    expect(twice.status).toBe('unchanged')
    expect(twice.stores).toEqual(once.stores)
  })

  it('writes nothing without a verified backup, and one entry with it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'legacy-scopes-')), path = join(dir, 'config.yaml')
    const bytes = yaml.dump({ stores: teams.map(s => legacyTeam(s)) }); writeFileSync(path, bytes)
    const p = new Plur({ path: dir, autoDiscover: false })
    const opts = { token, personalScope, migrateLegacyScopes: teams }
    try {
      await expect(p.registerEnterpriseServer(url, opts)).rejects.toThrow(/backup/)
      expect(readFileSync(path, 'utf8')).toBe(bytes)
      let guarded = false
      const result = await p.registerEnterpriseServer(url, { ...opts, beforeLegacyMigration: config => {
        expect(readFileSync(config, 'utf8')).toBe(bytes); guarded = true
      } })
      expect(guarded).toBe(true)
      expect(result.migratedLegacyScopes).toEqual(teams)
      const written = yaml.load(readFileSync(path, 'utf8')) as { stores: Array<Record<string, unknown>> }
      expect(written.stores).toHaveLength(1)
      expect(readFileSync(path, 'utf8')).not.toContain(jwt)
      for (const scope of teams) expect((written.stores[0].scope_settings as Record<string, unknown>)[scope]).toEqual(metadata(scope))
    } finally { p.close(); rmSync(dir, { recursive: true, force: true }) }
  })
})

describe('legacyScopeEntries: what `plur doctor` warns about (#1954)', () => {
  it('names the legacy per-scope entries that sit beside a server entry for the same server', () => {
    const server = { url, token, scope: personalScope, enterprise: {}, scopes: [personalScope, ...teams] }
    expect(legacyScopeEntries([...teams.map(s => legacyTeam(s)), server])).toEqual([{ server: url, scopes: teams }])
  })

  it('names nothing without a server entry, for another server, or for entries with a current key', () => {
    const server = { url, token, scope: personalScope, enterprise: {}, scopes: [personalScope] }
    expect(legacyScopeEntries(teams.map(s => legacyTeam(s)))).toEqual([])
    expect(legacyScopeEntries([legacyTeam(teams[0], { url: 'https://other.example.invalid/sse' }), server])).toEqual([])
    expect(legacyScopeEntries([legacyTeam(teams[0], { token }), server])).toEqual([])
    expect(legacyScopeEntries([{ path: './local', scope: 'project:local' }, server, null, 'text'])).toEqual([])
  })

  it('never returns a user name, password or key from an address', () => {
    const server = { url, token, scope: personalScope, enterprise: {}, scopes: [] }
    const found = legacyScopeEntries([legacyTeam(teams[0], { url: `https://member:secret@memory.example.invalid/sse` }), server])
    expect(JSON.stringify(found)).not.toContain('secret')
  })
})
