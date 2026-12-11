/**
 * `plur-mcp packs …` delegates to the sibling `plur packs` CLI, just like
 * `plur-mcp init` delegates to `plur init`.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { spawnSync } from 'child_process'

const MCP = join(__dirname, '..', 'dist', 'index.js')
let home: string

function run(args: string[]) {
  return spawnSync(process.execPath, [MCP, 'packs', ...args], {
    encoding: 'utf-8',
    cwd: home,
    timeout: 60_000,
    input: '',
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      PLUR_PATH: join(home, '.plur'),
      PLUR_DISABLE_EMBEDDINGS: '1',
    },
  })
}

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'plur-mcp-packs-')))
  mkdirSync(join(home, '.plur'), { recursive: true })
})

afterEach(() => rmSync(home, { recursive: true, force: true }))

describe('plur-mcp packs delegates to plur packs', { timeout: 120_000 }, () => {
  it('list returns an empty pack list on an empty store and exits 0', () => {
    const r = run(['list'])
    expect(r.status, r.stderr).toBe(0)
    expect(JSON.parse(r.stdout)).toEqual({ packs: [], count: 0 })
  })

  it.each([
    ['install with no path', ['install'], 'Usage: plur packs install'],
    ['uninstall with no name', ['uninstall'], 'Usage: plur packs uninstall'],
    ['unknown subcommand', ['frobnicate'], 'Unknown packs subcommand: "frobnicate"'],
  ])('%s exits 1 with stderr output', (_label, args, expected) => {
    const r = run(args)
    expect(r.status).toBe(1)
    expect(r.stderr).toContain(expected)
    expect(r.stdout).toBe('')
  })
})
