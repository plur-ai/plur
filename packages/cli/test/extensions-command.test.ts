/**
 * `plur extensions`: installing runs none of the package's code, the approval
 * question shows what is being approved, and only the owner changes anything.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { load } from 'js-yaml'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { extensionRecords, extensionsDir, FileAppendLog, inspectExtensions, packageDir, resolveNpmCli } from '@plur-ai/core'
import { run } from '../src/commands/extensions.js'
import { NPM_INSTALL_ARGS, npmTooOld, packageSpec } from '../src/lib/extension-install.js'
import { askOwner, type AskOwner } from '../src/lib/extension-owner.js'
import { builtCliPath } from './helpers/built-cli.js'
import { isolatedHomeEnv } from './helpers/isolated-env.js'
import { runCli } from './helpers/spawn.js'

// Node 22 ships npm 10, which PLUR refuses here: the installs below need a newer one.
const NPM = resolveNpmCli()
const NPM_VERSION = NPM ? spawnSync(process.execPath, [NPM, '--version'], { encoding: 'utf8' }).stdout.trim() : ''
const npmOk = npmTooOld(NPM_VERSION) === null

let base: string
let home: string
let printed: string[]
const asked: Array<{ what: string; question?: string }> = []
const yes: AskOwner = async request => { asked.push(request); return { ok: true } }
const no: AskOwner = async request => { asked.push(request); return { ok: false, message: 'refused here' } }
const canary = () => join(base, 'code-ran')

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'plur-ext-cli-'))
  home = join(base, '.plur')
  mkdirSync(home)
  asked.length = 0
  printed = []
  vi.spyOn(console, 'log').mockImplementation((...a) => { printed.push(a.join(' ')) })
  vi.spyOn(process.stdout, 'write').mockImplementation(((t: string) => { printed.push(String(t)); return true }) as never)
  vi.spyOn(process.stderr, 'write').mockImplementation(((t: string) => { printed.push(String(t)); return true }) as never)
  vi.spyOn(console, 'error').mockImplementation((...a) => { printed.push(a.join(' ')) })
  vi.spyOn(process, 'exit').mockImplementation(((code: number) => { throw new Error(`exit ${code}`) }) as never)
})
afterEach(() => { vi.restoreAllMocks(); rmSync(base, { recursive: true, force: true }) })

const plur = (args: string[], ask: AskOwner = yes) => run(args, { path: home, json: true }, ask)
const output = () => printed.join('\n')

/** A package whose scripts and code all leave a mark, with a dependency that does too. */
function writePackage(extension: Record<string, unknown> = {}, more: Record<string, unknown> = {}, dir = join(base, 'router-src')): string {
  const mark = `node -e "require('fs').writeFileSync(${JSON.stringify(canary()).replaceAll('"', "'")}, 'script')"`
  const scripts = Object.fromEntries(['preinstall', 'install', 'postinstall', 'prepare', 'prepack', 'postpack', 'prepublish'].map(s => [s, mark]))
  const code = `require('fs').writeFileSync(${JSON.stringify(canary())}, 'code')\n`
  const files: Record<string, string> = {
    'package.json': JSON.stringify({ name: 'plur-router', version: '0.1.0', main: 'index.js', scripts, plur: { extension }, dependencies: { dep: `file:${join(dir, 'dep')}` }, ...more }),
    'index.js': `${code}module.exports = { apiVersion: 1, name: 'plur-router', version: '0.1.0' }\n`,
    'dep/package.json': JSON.stringify({ name: 'dep', version: '1.0.0', main: 'index.js', scripts }),
    'dep/index.js': code,
  }
  for (const [rel, text] of Object.entries(files)) { mkdirSync(dirname(join(dir, rel)), { recursive: true }); writeFileSync(join(dir, rel), text) }
  return dir
}

describe('add', () => {
  it('refuses an npm that can run package code during an install, and installs nothing', async () => {
    for (const old of ['10.9.2', '9.0.0', '11.8.1', '', 'nonsense']) expect(npmTooOld(old), old).toMatch(/before you approved it.*11\.9/)
    for (const fine of ['11.9.0', '11.19.1', '12.0.0']) expect(npmTooOld(fine), fine).toBeNull()
    // With a stand-in npm that answers as version 10 and leaves a mark for anything else.
    const fake = join(base, 'npm-cli.js')
    writeFileSync(fake, `if (process.argv[2] === '--version') console.log('10.9.2'); else require('fs').writeFileSync(${JSON.stringify(canary())}, 'npm ran')\n`)
    vi.stubEnv('npm_execpath', fake)
    try { await expect(plur(['add', writePackage()])).rejects.toThrow(/before you approved it/) } finally { vi.unstubAllEnvs() }
    expect(existsSync(canary())).toBe(false)
    expect(inspectExtensions(home)).toEqual([])
  })

  it.runIf(npmOk)('installs the package and its dependency with npm, runs no script and no code, and leaves it unapproved', async () => {
    await plur(['add', writePackage()])
    const dir = packageDir(home, 'plur-router')
    expect(existsSync(join(dir, 'node_modules/plur-router/index.js'))).toBe(true)
    expect(existsSync(join(dir, 'node_modules/dep/index.js')) || existsSync(join(dir, 'node_modules/plur-router/node_modules/dep/index.js'))).toBe(true)
    expect(inspectExtensions(home)).toMatchObject([{ name: 'plur-router', state: 'not-approved' }])
    expect(existsSync(canary())).toBe(false)
    expect(readdirSync(join(extensionsDir(home), '.packages'))).toEqual(['plur-router'])
  }, 120_000)

  it.runIf(npmOk)('a peer dependency on PLUR is not looked up, and no second copy of it is installed', async () => {
    await plur(['add', writePackage({}, { peerDependencies: { '@plur-ai/core': '>=999.0.0' } })])
    const files = readdirSync(packageDir(home, 'plur-router'), { recursive: true }).map(String)
    expect(files.some(f => f.includes('dep'))).toBe(true)
    expect(files.filter(f => f.includes('@plur-ai'))).toEqual([])
  }, 120_000)

  it.runIf(npmOk)('another package cannot take the name of an installed one', async () => {
    await plur(['add', writePackage()])
    const other = writePackage({ name: 'plur-router' }, { name: 'lookalike', dependencies: {} }, join(base, 'other'))
    await expect(plur(['add', other])).rejects.toThrow(/already installed from the package plur-router/)
  }, 120_000)

  it('takes a package name, a folder or a .tgz, and no address or git source', () => {
    expect(NPM_INSTALL_ARGS).toEqual(expect.arrayContaining(['--ignore-scripts', '--allow-git=none', '--no-bin-links', '--install-links']))
    for (const ok of ['plur-router', 'plur-router@1.2.0', '@me/router@^1.0.0']) expect(packageSpec(ok, base)).toBe(ok)
    expect(packageSpec('.', base)).toBe(base)
    for (const bad of ['git+https://x/y.git', 'github:me/router', 'me/router', 'https://x/y.tgz', 'file:../x', 'x@npm:y@1', '--global', 'x y', 'git@host:x/y.tgz']) {
      expect(() => packageSpec(bad, base), bad).toThrow()
    }
  })
})

describe('approve', () => {
  it.runIf(npmOk)('shows name, version, source, permissions, network and memory text, and that PLUR does not enforce them', async () => {
    await plur(['add', writePackage({ permissions: ['network'], hooks: ['afterServe'] })])
    await plur(['approve', 'plur-router'])
    const { question } = asked.at(-1)!
    for (const part of ['plur-router', '0.1.0', join(base, 'router-src'), 'uses the network', 'reads the text of your memories', 'PLUR does not enforce', 'Type yes']) expect(question).toContain(part)
    expect(inspectExtensions(home)).toMatchObject([{ state: 'approved' }])
    expect(existsSync(canary())).toBe(false)
  }, 120_000)

  it.runIf(npmOk)('policies a package ships switched off start off, the question says so, and an update leaves the entry alone', async () => {
    const entry = () => (load(readFileSync(join(home, 'config.yaml'), 'utf8')) as { extensions: unknown[] }).extensions
    const decisions = async () => { await plur(['approve', 'plur-router']); return asked.at(-1)!.question!.split('\n').find(l => l.startsWith('Decisions:')) }
    const hooks = ['beforeWrite', 'filterServed', 'afterServe']
    await plur(['add', writePackage({ hooks, defaultPolicies: [] })])
    expect(entry()).toEqual([{ name: 'plur-router', policies: [] }])
    expect(await decisions()).toMatch(/^Decisions: +none on; available but off: beforeWrite, filterServed /)
    await plur(['add', writePackage({ hooks, defaultPolicies: ['beforeWrite'] }, { version: '0.2.0' })])
    expect(entry()).toEqual([{ name: 'plur-router', policies: [] }])
    expect(await decisions()).toMatch(/none on/)
    writeFileSync(join(home, 'config.yaml'), 'extensions:\n  - name: plur-router\n    policies: [filterServed]\n')
    await plur(['add', writePackage({ hooks, defaultPolicies: [] }, { version: '0.3.0' })])
    expect(await decisions()).toMatch(/filterServed on; available but off: beforeWrite /)
    writeFileSync(join(home, 'config.yaml'), 'extensions:\n  - name: plur-router\n')
    await plur(['add', writePackage({ hooks, defaultPolicies: [] }, { version: '0.4.0' })])
    expect(entry()).toEqual([{ name: 'plur-router' }])
    expect(await decisions()).toMatch(/beforeWrite, filterServed on$/)
  }, 240_000)

  it.runIf(npmOk)('without a default of its own, every declared policy is on', async () => {
    await plur(['add', writePackage({ hooks: ['beforeWrite', 'beforeServe'] })])
    expect(readFileSync(join(home, 'config.yaml'), 'utf8')).not.toContain('policies')
    await plur(['approve', 'plur-router'])
    expect(asked.at(-1)!.question).toMatch(/^Decisions: +beforeWrite on$/m)
  }, 120_000)

  it.runIf(npmOk)('after an upgrade that adds a permission, it is not approved and the question marks what is new', async () => {
    await plur(['add', writePackage({ permissions: ['network'] })])
    await plur(['approve', 'plur-router'])
    await plur(['add', writePackage({ permissions: ['network', 'model-calls'] }, { version: '0.2.0' })])
    expect(inspectExtensions(home)).toMatchObject([{ state: 'changed' }])
    await expect(plur(['approve', 'plur-router'], no)).rejects.toThrow('exit 1')
    expect(inspectExtensions(home)).toMatchObject([{ state: 'changed' }])
    const lines = asked.at(-1)!.question!.split('\n')
    expect(lines.find(l => l.includes('sends text to an AI model'))).toContain('NEW')
    expect(lines.find(l => l.includes('uses the network'))).not.toContain('NEW')
  }, 120_000)
})

describe('only the owner changes anything', () => {
  it.each([['add', '/anything'], ['approve', 'router'], ['disable', 'router'], ['enable', 'router'], ['remove', 'router'], ['purge', 'router']])('%s is refused, with nothing changed, when the owner check does not pass', async (sub, target) => {
    const dir = packageDir(home, 'router')
    mkdirSync(join(dir, 'node_modules/router'), { recursive: true })
    writeFileSync(join(dir, 'package.json'), '{"plur":{"package":"router"}}')
    writeFileSync(join(dir, 'node_modules/router/package.json'), '{"name":"router","version":"1.0.0"}')
    writeFileSync(join(home, 'config.yaml'), 'extensions:\n  - name: router\n')
    if (sub === 'purge') {
      rmSync(dir, { recursive: true }); writeFileSync(join(home, 'config.yaml'), '')
      await extensionRecords(new FileAppendLog(extensionsDir(home)), 'router').append('k', 1)
    }
    const before = [readFileSync(join(home, 'config.yaml'), 'utf8'), existsSync(dir), existsSync(join(home, 'extensions/router'))]
    await expect(plur([sub, target], no)).rejects.toThrow('exit 1')
    expect(output()).toContain('refused here')
    expect([readFileSync(join(home, 'config.yaml'), 'utf8'), existsSync(dir), existsSync(join(home, 'extensions/router'))]).toEqual(before)
    expect(existsSync(join(home, 'extensions-approved.yaml'))).toBe(false)
  })

  it('the adapter refuses when core has no owner check, and passes on what core\'s answers', async () => {
    expect(await askOwner({ what: 'x' }, {})).toMatchObject({ ok: false })
    const checkOwnerTerminal = () => ({ ok: false as const, message: 'no terminal' })
    const answers = [{ confirmed: true as const }, { confirmed: false as const, reason: 'declined' as const }, { confirmed: false as const, reason: 'refused' as const, refusal: { message: 'no terminal' } }]
    const results = []
    for (const a of answers) results.push(await askOwner({ what: 'x', question: 'q' }, { checkOwnerTerminal, confirmOwner: async () => a }))
    expect(results).toEqual([{ ok: true }, { ok: false, message: 'x: not confirmed, nothing changed.' }, { ok: false, message: 'no terminal' }])
    expect(await askOwner({ what: 'x' }, { checkOwnerTerminal, confirmOwner: async () => answers[0] })).toEqual({ ok: false, message: 'no terminal' })
  })

  it('the built command, run without a terminal as an agent or a hook would, approves nothing', () => {
    const r = runCli('node', [builtCliPath(join(__dirname, '..')), 'extensions', 'remove', 'router', '--json'], { env: isolatedHomeEnv(base), cwd: base, encoding: 'utf8', input: 'yes\n' })
    expect(r.status).toBe(1)
    expect(r.stdout).toContain('is refused')
  })
})

describe('without loading it', () => {
  it('an extension that hangs at load is listed, switched off, removed and purged, after a list of what goes', async () => {
    const dir = packageDir(home, 'stuck')
    mkdirSync(join(dir, 'node_modules/stuck'), { recursive: true })
    writeFileSync(join(dir, 'package.json'), '{"plur":{"package":"stuck"}}')
    writeFileSync(join(dir, 'plur-entry.mjs'), 'for (;;) {}')
    writeFileSync(join(dir, 'node_modules/stuck/package.json'), '{"name":"stuck","version":"1.0.0"}')
    writeFileSync(join(home, 'config.yaml'), 'extensions:\n  - name: stuck\n    options: { a: 1 }\n')
    await extensionRecords(new FileAppendLog(extensionsDir(home)), 'stuck').append('choices', { tier: 'fast' })

    await plur(['approve', 'stuck'])
    await plur(['list'])
    expect(output()).toContain('"approved"')
    await plur(['disable', 'stuck'])
    expect(readFileSync(join(home, 'config.yaml'), 'utf8')).toMatch(/enabled: false/)
    await plur(['enable', 'stuck'])
    expect(readFileSync(join(home, 'config.yaml'), 'utf8')).not.toMatch(/enabled/)
    await expect(plur(['purge', 'stuck'])).rejects.toThrow('exit 1')
    await plur(['remove', 'stuck'])
    expect(existsSync(dir)).toBe(false)
    printed = []
    await plur(['records', 'stuck', '--kind', 'choices'])
    expect(output()).toContain('fast')

    writeFileSync(join(home, 'engrams.yaml'), 'engrams:\n  - { id: ENG-2026-1201-001, version: 2, status: active, type: behavioral, scope: global, statement: kept, structured_data: { stuck: { n: 1 } } }\n')
    await plur(['purge', 'stuck'])
    expect(asked.at(-1)!.question).toContain('choices')
    expect(asked.at(-1)!.question).toContain('structured_data.stuck on 1 memory')
    expect(existsSync(join(home, 'extensions/stuck'))).toBe(false)
    expect(readFileSync(join(home, 'engrams.yaml'), 'utf8')).toContain('kept')
    expect(readFileSync(join(home, 'engrams.yaml'), 'utf8')).not.toContain('stuck')
  })

  it.each(['../x', 'a/b', 'CON', 'con', '.packages', '..'])('a name such as %j reaches no file', async name => {
    for (const sub of ['approve', 'disable', 'enable', 'remove', 'purge', 'records']) await expect(plur([sub, name])).rejects.toThrow('exit 1')
    expect(asked).toEqual([])
  })
})
