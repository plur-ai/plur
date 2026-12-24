/**
 * #2093: plur_doctor reports a pack folder with no registry row (not loaded)
 * and fails its 'pack registry' check when the registry cannot be read.
 */
import { describe, it, expect, afterEach } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { Client } from '@modelcontextprotocol/client'
import { InMemoryTransport } from '@modelcontextprotocol/server'
import { Plur } from '@plur-ai/core'
import { createServer } from '../src/server.js'

const dirs: string[] = []
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }) })

function placePack(store: string, name: string): void {
  const p = join(store, 'packs', name)
  mkdirSync(p, { recursive: true })
  writeFileSync(join(p, 'SKILL.md'), `---\nname: ${name}\nversion: "1.0.0"\n---\n`)
  writeFileSync(join(p, 'engrams.yaml'), `engrams:\n  - id: ENG-2026-1224-001\n    statement: A rule from ${name}\n    type: behavioral\n    scope: global\n    status: active\n`)
}

async function doctorChecks(store: string): Promise<Array<{ check: string; ok: boolean; detail?: string }>> {
  const plur = new Plur({ path: store, autoDiscover: false })
  const server = await createServer(plur, { profile: 'full' })
  const [ct, st] = InMemoryTransport.createLinkedPair()
  await server.connect(st)
  const client = new Client({ name: 'doctor-2093', version: '1.0.0' })
  await client.connect(ct)
  const res = JSON.parse(((await client.callTool({ name: 'plur_doctor', arguments: {} })).content as any)[0].text)
  await client.close()
  plur.close()
  return res.checks
}

describe('plur_doctor and unregistered pack folders (#2093)', () => {
  it('names the unregistered folder; a readable registry passes its check', async () => {
    const store = mkdtempSync(join(tmpdir(), 'plur-mcp-2093-'))
    dirs.push(store)
    writeFileSync(join(store, 'config.yaml'), 'embeddings:\n  enabled: false\nindex: false\n')
    placePack(store, 'hand-pack')
    const checks = await doctorChecks(store)
    const unregistered = checks.find(c => c.check === 'unregistered packs')
    expect(unregistered?.detail).toContain('hand-pack')
    expect(checks.find(c => c.check === 'pack registry')).toBeUndefined()
  }, 60_000)

  it('an unreadable registry fails the pack registry check', async () => {
    const store = mkdtempSync(join(tmpdir(), 'plur-mcp-2093-'))
    dirs.push(store)
    writeFileSync(join(store, 'config.yaml'), 'embeddings:\n  enabled: false\nindex: false\n')
    placePack(store, 'hand-pack')
    writeFileSync(join(store, 'packs', 'registry.yaml'), 'packs: [unterminated\n')
    const checks = await doctorChecks(store)
    const registry = checks.find(c => c.check === 'pack registry')
    expect(registry?.ok).toBe(false)
    expect(registry?.detail).toMatch(/no pack is loaded/)
  }, 60_000)
})
