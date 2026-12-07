import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { credentialFileMode, registerClaudeUserMcp, writeWithBackup } from '../src/index.js'

const KEY = ['plur', 'sk', 'q'.repeat(24)].join('_')
const withKey = JSON.stringify({ mcpServers: { other: { env: { TEAM_TOKEN: KEY } } } })
const plain = JSON.stringify({ mcpServers: { other: { command: 'x', env: { TEAM_TOKEN: '${TEAM_TOKEN}' } } } })
let dir: string
let file: string
const modes = () => readdirSync(dir).map(f => statSync(join(dir, f)).mode & 0o777)
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'plur-credmode-')); file = join(dir, 'mcp.json') })
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe.skipIf(process.platform === 'win32')('a tool config that holds a key is owner-only', () => {
  it('new, and existing with its backup', () => {
    writeWithBackup(file, withKey, null)
    expect(modes()).toEqual([0o600])
    writeFileSync(join(dir, 'b.json'), withKey, { mode: 0o644 })
    writeWithBackup(join(dir, 'b.json'), plain, withKey)
    expect(modes()).toEqual([0o600, 0o600, 0o600])
  })

  it('~/.claude.json is tightened on the next write', () => {
    writeFileSync(file, withKey, { mode: 0o644 })
    const r = registerClaudeUserMcp({ userPath: file, entry: () => ({ command: 'plur-mcp' }), rerunCommand: 'x' } as never)
    expect(r.ok).toBe(true)
    expect(modes().every(m => m === 0o600)).toBe(true)
  })

  it('a file without a key keeps its mode', () => {
    writeFileSync(file, plain, { mode: 0o644 })
    expect(credentialFileMode(file, plain)).toBeUndefined()
    expect(modes()).toEqual([0o644])
  })
})
