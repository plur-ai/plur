/**
 * `npx @plur-ai/plur init` (or `npx @plur-ai/mcp init`) runs from npx's cache,
 * which npm may rewrite or clean. No editor may depend on a server file there,
 * and the hooks fall back to npx once the cached copy is gone.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'fs'
import { dirname, join } from 'path'
import { tmpdir } from 'os'
import { spawnSync } from 'child_process'
import { runCli } from './helpers/spawn.js'
import { builtCliPath } from './helpers/built-cli.js'
import { isolatedHomeEnv } from './helpers/isolated-env.js'
import { CLI_VERSION } from '../src/version.js'

const packages = dirname(dirname(dirname(builtCliPath(join(__dirname, '..')))))
let root: string, home: string, cached: string
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'plur-npx-')))
  home = join(root, 'home'); mkdirSync(home)
  // The published layout, cli/ beside mcp/, inside an npx cache folder.
  cached = join(root, '_npx', 'abc', 'node_modules', '@plur-ai', 'plur')
  for (const p of ['cli', 'mcp']) {
    cpSync(join(packages, p, 'dist'), join(cached, p, 'dist'), { recursive: true })
    cpSync(join(packages, p, 'package.json'), join(cached, p, 'package.json'))
    symlinkSync(join(packages, p, 'node_modules'), join(cached, p, 'node_modules'), 'junction')
  }
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

describe.skipIf(process.platform === 'win32')('plur init run through npx', { timeout: 120_000 }, () => {
  const bin = () => join(home, '.plur', 'bin')
  const init = () => runCli(process.execPath, [join(cached, 'cli', 'dist', 'index.js'), 'init', '--claude', '--no-desktop', '--no-opencode', '--no-prompt'],
    { encoding: 'utf8', input: '', cwd: home, env: { ...isolatedHomeEnv(home), PLUR_DISABLE_EMBEDDINGS: '1' } })
  const server = () => JSON.parse(readFileSync(join(home, '.claude.json'), 'utf8')).mcpServers.plur

  it('editors get the pinned npx entry, and a launcher whose server is gone is removed', () => {
    mkdirSync(bin(), { recursive: true })
    writeFileSync(join(bin(), 'plur-mcp'), '#!/bin/sh\n')
    writeFileSync(join(bin(), 'plur-mcp.meta.json'), JSON.stringify({ entrypoint: '/gone/mcp/dist/index.js' }))
    expect(init().status).toBe(0)
    expect(server()).toEqual({ command: '/bin/sh', args: ['-lc', `exec npx -y @plur-ai/mcp@${CLI_VERSION}`] })
    expect(existsSync(join(bin(), 'plur-mcp'))).toBe(false)
  })

  it('an installed server that is already recorded stays in use', () => {
    const installed = join(root, 'installed.js')
    writeFileSync(installed, '')
    mkdirSync(bin(), { recursive: true })
    writeFileSync(join(bin(), 'plur-mcp'), '#!/bin/sh\n')
    writeFileSync(join(bin(), 'plur-mcp.meta.json'), JSON.stringify({ entrypoint: installed }))
    init()
    expect(server()).toEqual({ command: join(bin(), 'plur-mcp'), args: [] })
  })

  it('a hook still runs after the cache was cleaned', () => {
    init()
    const hook = join(bin(), 'plur-hook')
    expect(spawnSync(hook, ['--version'], { encoding: 'utf8' }).stdout.trim()).toBe(CLI_VERSION)
    rmSync(join(root, '_npx'), { recursive: true })
    const fake = join(root, 'bin'); mkdirSync(fake)
    writeFileSync(join(fake, 'npx'), '#!/bin/sh\necho "npx $*"\n', { mode: 0o755 })
    expect(spawnSync(hook, ['hook-inject'], { encoding: 'utf8', env: { ...process.env, PATH: `${fake}:${process.env.PATH}` } }).stdout.trim())
      .toBe(`npx -y @plur-ai/cli@${CLI_VERSION} hook-inject`)
  })
})
