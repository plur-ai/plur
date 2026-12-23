// #2070: the #1024 global-scope gate is the default for every pack install, not
// something each caller has to ask for. `acceptGlobal: true` is the only opt-out.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { existsSync, mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Plur } from '../src/index.js'
import { computePackIntegrity, installPack } from '../src/packs.js'

function writePack(parent: string, dirName: string, name: string, version: string, scopes: string[]): string {
  const dir = join(parent, dirName)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\nversion: "${version}"\n---\n\n# ${name}\n`)
  const body = ['engrams:']
  scopes.forEach((scope, i) => {
    body.push(
      `  - id: ENG-2026-1223-${String(100 + i).padStart(3, '0')}`,
      '    version: 2',
      '    status: active',
      '    type: behavioral',
      `    scope: ${JSON.stringify(scope)}`,
      '    visibility: public',
      `    statement: ${JSON.stringify(`Gatecheck rule ${i} keeps release tarballs reproducible`)}`,
      '    tags: []',
      '    activation:',
      '      retrieval_strength: 0.7',
      '      storage_strength: 1.0',
      '      frequency: 0',
      '      last_accessed: "2026-01-01"',
    )
  })
  writeFileSync(join(dir, 'engrams.yaml'), body.join('\n') + '\n')
  writeFileSync(join(dir, 'INTEGRITY'), `${computePackIntegrity(dir)}\n`)
  return dir
}

const GATE_ERROR = /scope "global"[\s\S]*--scope[\s\S]*--accept-global/

describe('pack global-scope gate is on by default (#2070)', () => {
  let root: string
  let work: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'plur-gate-2070-root-'))
    work = mkdtempSync(join(tmpdir(), 'plur-gate-2070-src-'))
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
    rmSync(work, { recursive: true, force: true })
  })

  it('Plur.installPack with no options refuses a pack shipping a global engram, and nothing reaches recall', async () => {
    const src = writePack(work, 'global-pack', 'Global Pack', '1.0.0', ['global'])
    const plur = new Plur({ path: root, autoDiscover: false })

    await expect(plur.installPack(src)).rejects.toThrow(GATE_ERROR)

    expect(plur.listPacks()).toHaveLength(0)
    const recalled = await plur.recall('gatecheck release tarballs reproducible', { scope: 'global', remote: false })
    expect(recalled).toHaveLength(0)
    plur.close()
  })

  it('the low-level installPack(packsDir, source) refuses too, before writing the pack or the registry', async () => {
    const src = writePack(work, 'global-pack', 'Global Pack', '1.0.0', ['global'])
    const packsDir = join(root, 'packs')

    await expect(installPack(packsDir, src)).rejects.toThrow(GATE_ERROR)

    const left = existsSync(packsDir) ? readdirSync(packsDir) : []
    expect(left.filter(n => !n.startsWith('.'))).toEqual([])
  })

  it('requireScope: false no longer turns the gate off (deprecated, ignored)', async () => {
    const src = writePack(work, 'global-pack', 'Global Pack', '1.0.0', ['global'])
    const plur = new Plur({ path: root, autoDiscover: false })

    await expect(plur.installPack(src, { requireScope: false })).rejects.toThrow(GATE_ERROR)
    expect(plur.listPacks()).toHaveLength(0)
    plur.close()
  })

  it('a pack mixing a shared scope with one global engram is still refused by default', async () => {
    const src = writePack(work, 'mixed-pack', 'Mixed Pack', '1.0.0', ['project:infra', 'global'])
    const plur = new Plur({ path: root, autoDiscover: false })

    await expect(plur.installPack(src)).rejects.toThrow(GATE_ERROR)
    plur.close()
  })

  it('acceptGlobal: true is the opt-out, and a shared target scope installs without it', async () => {
    const plur = new Plur({ path: root, autoDiscover: false })

    const accepted = await plur.installPack(writePack(work, 'ok-global', 'Ok Global', '1.0.0', ['global']), { acceptGlobal: true })
    expect(accepted.installed).toBe(1)

    const scoped = await plur.installPack(writePack(work, 'ok-scoped', 'Ok Scoped', '1.0.0', ['global']), { scope: 'group:acme/eng' })
    expect(scoped.target_scope).toBe('group:acme/eng')
    plur.close()
  })

  it('a pack with only shared-scope engrams installs with no options', async () => {
    const src = writePack(work, 'project-pack', 'Project Pack', '1.0.0', ['project:infra'])
    const plur = new Plur({ path: root, autoDiscover: false })

    const res = await plur.installPack(src)
    expect(res.installed).toBe(1)
    plur.close()
  })

  it('updatePack with no options refuses a new version that adds a global engram', async () => {
    const src = writePack(work, 'escalating', 'Escalating', '1.0.0', ['project:infra'])
    const plur = new Plur({ path: root, autoDiscover: false })
    await plur.installPack(src)

    writePack(work, 'escalating', 'Escalating', '1.1.0', ['project:infra', 'global'])
    await expect(plur.updatePack('escalating')).rejects.toThrow(GATE_ERROR)
    expect(plur.listPacks()[0].manifest?.version).toBe('1.0.0')

    const ok = await plur.updatePack('escalating', { acceptGlobal: true })
    expect(ok.to_version).toBe('1.1.0')
    plur.close()
  })
})
