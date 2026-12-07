/**
 * The owner check (core's owner-gate.ts) passes at the owner's terminal or
 * with a nonce the folder question issued. The MCP server has neither: it
 * runs inside the agent's session, with pipes for stdin and stdout. So no
 * MCP tool may reach an owner-confirmed state: none acts as the owner, none
 * writes a folder decision or a trust grant, and none calls the check.
 *
 * `plur-mcp desktop` (desktop.ts) is the one owner path in this package: it
 * is the Claude Desktop extension's launcher, configured by the person in
 * the extension's settings, and no tool call reaches it.
 */
import { describe, expect, it } from 'vitest'
import { readdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { checkOwnerTerminal } from '@plur-ai/core'
import { getToolDefinitions } from '../src/tools.js'

const SRC = join(__dirname, '..', 'src')
const sources = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(e =>
  e.isDirectory() ? sources(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : [])
const code = (file: string) => readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '')

describe('no MCP tool path reaches an owner-confirmed state', () => {
  const files = sources(SRC).filter(f => !f.endsWith(join('src', 'desktop.ts')))

  it.each([
    ['acts as the owner', /actor:\s*['"]owner['"]/],
    ['writes a folder decision', /\.setFolder\(|\.removeFolder\(|\bsetFolderEntry\(|\bremoveFolderEntry\(/],
    ['grants trust', /\.trustDirectory\(|\btrustDirectory\(/],
    ['calls the owner check', /\b(requireOwnerTerminal|checkOwnerTerminal|confirmOwner)\(/],
  ])('no tool source %s', (_what, pattern) => {
    expect(files.filter(f => pattern.test(code(f))).map(f => f.slice(SRC.length + 1))).toEqual([])
  })

  it('the patterns do find the one owner path, the Claude Desktop launcher', () => {
    const desktop = code(join(SRC, 'desktop.ts'))
    expect(desktop).toMatch(/actor:\s*['"]owner['"]/)
    expect(desktop).toMatch(/\.setFolder\(/)
  })

  it('no tool is named for a folder decision, a trust grant or a confirmation', () => {
    const names = getToolDefinitions('full').map(t => t.name)
    expect(names.length).toBeGreaterThan(10)
    expect(names.filter(n => /folders?_(set|rm|remove)|(^|_)trust($|_)|confirm|approve/.test(n))).toEqual([])
  })

  it('the check itself refuses the MCP server\'s own situation: pipes on stdin and stdout', () => {
    const r = checkOwnerTerminal({ what: 'An MCP tool call', io: { stdinIsTTY: false, stdoutIsTTY: false, env: {} } })
    expect(r).toMatchObject({ ok: false, reason: 'no-terminal' })
  })
})
