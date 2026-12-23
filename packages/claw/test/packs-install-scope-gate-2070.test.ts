// #2070: OpenClaw's /packs install went through core without the #1024 global-scope
// gate. It is now refused by default and accepts --scope / --accept-global.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Plur } from '@plur-ai/core'

function writeSealedPack(dir: string, name: string, scope: string): string {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\nversion: "1.0.0"\n---\n\n# ${name}\n`)
  writeFileSync(join(dir, 'engrams.yaml'), [
    'engrams:',
    '  - id: ENG-2026-1223-201',
    '    version: 2',
    '    status: active',
    '    type: behavioral',
    `    scope: ${JSON.stringify(scope)}`,
    '    visibility: public',
    '    statement: "Clawgate rule: sign release tarballs before upload"',
    '    activation:',
    '      retrieval_strength: 0.7',
    '      storage_strength: 1.0',
    '      frequency: 0',
    '      last_accessed: "2026-01-01"',
  ].join('\n') + '\n')
  const h = createHash('sha256')
    .update(readFileSync(join(dir, 'SKILL.md')))
    .update(readFileSync(join(dir, 'engrams.yaml')))
    .digest('hex')
  writeFileSync(join(dir, 'INTEGRITY'), `sha256:${h}\n`)
  return dir
}

// The plugin caches one engine per module; load a fresh copy so it opens this test's store.
async function register(dir: string) {
  vi.resetModules()
  const plugin = (await import('../src/index.js')).default
  const commands: Record<string, any> = {}
  const api: any = {
    config: { agents: { defaults: { workspace: dir } } },
    pluginConfig: { path: dir },
    logger: { info() {}, warn() {}, debug() {}, error() {} },
    registerContextEngine() {}, on() {}, registerCli() {}, registerService() {},
    registerCommand: (c: any) => { commands[c.name] = c },
  }
  plugin.register(api)
  return (args: string) => commands.packs.handler({ args, senderIsOwner: true })
}

describe('claw /packs install applies the pack global-scope gate (#2070)', () => {
  let store: string
  let work: string

  beforeEach(() => {
    store = mkdtempSync(join(tmpdir(), 'plur-claw-gate-store-'))
    work = mkdtempSync(join(tmpdir(), 'plur-claw-gate-src-'))
  })

  afterEach(() => {
    rmSync(store, { recursive: true, force: true })
    rmSync(work, { recursive: true, force: true })
  })

  it('refuses a pack shipping a global engram without --scope or --accept-global, and installs nothing', async () => {
    const packs = await register(store)
    const src = writeSealedPack(join(work, 'global-pack'), 'global-pack', 'global')

    await expect(packs(`install ${src}`)).rejects.toThrow(/scope "global"[\s\S]*--scope[\s\S]*--accept-global/)

    const plur = new Plur({ path: store, autoDiscover: false })
    expect(plur.listPacks()).toHaveLength(0)
    expect(await plur.recall('clawgate sign release tarballs', { scope: 'global', remote: false })).toHaveLength(0)
    plur.close()
  })

  it('installs with --accept-global', async () => {
    const packs = await register(store)
    const src = writeSealedPack(join(work, 'global-pack'), 'global-pack', 'global')

    const res = await packs(`install ${src} --accept-global`)
    expect(res.text).toContain('Installed "global-pack": 1 engrams')
  })

  it('installs into the --scope target scope', async () => {
    const packs = await register(store)
    const src = writeSealedPack(join(work, 'global-pack'), 'global-pack', 'global')

    const res = await packs(`install ${src} --scope group:acme/eng`)
    expect(res.text).toContain('Installed "global-pack": 1 engrams')
    expect(res.text).toContain('group:acme/eng')

    const plur = new Plur({ path: store, autoDiscover: false })
    expect(plur.listPacks()[0].target_scope).toBe('group:acme/eng')
    plur.close()
  })

  it('--scope without a value is a usage error, not a global install', async () => {
    const packs = await register(store)
    const src = writeSealedPack(join(work, 'global-pack'), 'global-pack', 'global')

    const res = await packs(`install ${src} --scope`)
    expect(res.text).toMatch(/Usage: \/packs/)
    expect(res.text).toContain('--accept-global')
  })

  it('an unknown flag prints the usage and installs nothing', async () => {
    const packs = await register(store)
    const src = writeSealedPack(join(work, 'global-pack'), 'global-pack', 'global')

    const res = await packs(`install ${src} --acept-global`)
    expect(res.text).toMatch(/Usage: \/packs/)
    const plur = new Plur({ path: store, autoDiscover: false })
    expect(plur.listPacks()).toHaveLength(0)
    plur.close()
  })

  it('a flag before the path prints the usage and installs nothing', async () => {
    const packs = await register(store)
    const src = writeSealedPack(join(work, 'global-pack'), 'global-pack', 'global')

    const res = await packs(`install --accept-global ${src}`)
    expect(res.text).toMatch(/Usage: \/packs/)
    // A flag in the path position is never taken as the path ("Pack source not found: --accept-global").
    const flagOnly = await packs('install --accept-global')
    expect(flagOnly.text).toMatch(/Usage: \/packs/)
    const plur = new Plur({ path: store, autoDiscover: false })
    expect(plur.listPacks()).toHaveLength(0)
    plur.close()
  })
})
