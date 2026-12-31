import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Plur } from '@plur-ai/core'
import { packTools } from '../src/tools/packs.js'

function writeSealedPack(dir: string, name: string, version: string, engrams: Array<{ id: string; statement: string; scope?: string }>): string {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\nversion: "${version}"\n---\n\n# ${name}\n`)
  const lines = ['engrams:']
  for (const e of engrams) {
    lines.push(
      `  - id: ${e.id}`,
      '    version: 2',
      '    status: active',
      '    type: behavioral',
      `    scope: ${JSON.stringify(e.scope ?? 'global')}`,
      '    visibility: public',
      `    statement: ${JSON.stringify(e.statement)}`,
      '    activation:',
      '      retrieval_strength: 0.7',
      '      storage_strength: 1.0',
      '      frequency: 0',
      '      last_accessed: "2026-01-01"',
    )
  }
  writeFileSync(join(dir, 'engrams.yaml'), lines.join('\n') + '\n')
  const h = createHash('sha256')
    .update(readFileSync(join(dir, 'SKILL.md')))
    .update(readFileSync(join(dir, 'engrams.yaml')))
    .digest('hex')
  writeFileSync(join(dir, 'INTEGRITY'), `sha256:${h}\n`)
  return dir
}

describe('MCP pack scope gate and plur_packs_update (#1024, #1026)', () => {
  let root: string
  let srcRoot: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'plur-mcp-pack-root-'))
    srcRoot = mkdtempSync(join(tmpdir(), 'plur-mcp-pack-src-'))
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
    rmSync(srcRoot, { recursive: true, force: true })
  })

  it('refuses global pack without scope or accept_global, installs with scope, and updates with diff', async () => {
    const tools = new Map(packTools().map(t => [t.name, t]))
    const installTool = tools.get('plur_packs_install')!
    const updateTool = tools.get('plur_packs_update')!
    expect(installTool).toBeDefined()
    expect(updateTool).toBeDefined()
    expect(installTool.description).toMatch(/Ask the user/i)
    // A-04: MCP plur_packs_update must NOT expose allow_modified (PCK-2 parity with plur_packs_install)
    expect((updateTool.inputSchema.properties as Record<string, unknown>).allow_modified).toBeUndefined()

    const packDir = writeSealedPack(join(srcRoot, 'team-pack'), 'Team Pack', '1.0.0', [
      { id: 'ENG-2026-0101-301', statement: 'Run smoke checks before tagging a release', scope: 'global' },
    ])

    const plur = new Plur({ path: root, autoDiscover: false })

    await expect(installTool.handler({ source: packDir }, plur)).rejects.toThrow(/scope "global"/)

    await plur.learn('A person started this scope here', { scope: 'group:acme/release' })
    const installed = await installTool.handler({ source: packDir, scope: 'group:acme/release' }, plur) as Record<string, unknown>
    expect(installed.success).toBe(true)
    expect(installed.target_scope).toBe('group:acme/release')

    const pid = (installed.projection as { added: string[] }).added[0]
    expect(pid).toBeDefined()
    await plur.feedback(pid, 'positive')

    writeSealedPack(packDir, 'Team Pack', '1.1.0', [
      { id: 'ENG-2026-0101-301', statement: 'Run smoke checks and verify tarballs before tagging a release', scope: 'global' },
      { id: 'ENG-2026-0101-302', statement: 'Sign release notes with changelog links', scope: 'global' },
    ])

    const updated = await updateTool.handler({ name: 'team-pack' }, plur) as Record<string, unknown>
    expect(updated.success).toBe(true)
    expect(updated.from_version).toBe('1.0.0')
    expect(updated.to_version).toBe('1.1.0')
    expect(updated.modified).toEqual([pid])
    expect((updated.added as string[]).length).toBe(1)
    expect((await plur.getById(pid))?.feedback_signals.positive).toBe(1)

    plur.close()
  })
})
