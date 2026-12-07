/**
 * Extensions from config.yaml: nothing of one runs before the owner approved
 * exactly those files.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { approvalRequest, approveExtension, extensionRecords, FileAppendLog, inspectExtensions, packageDir, Plur, removeExtension, setExtensionEnabled, setFolderEntry, type PlurExtension } from '../../src/index.js'
import { updateConfigFile } from '../../src/config.js'
import { approvalsPath, readApprovals } from '../../src/extensions/approvals.js'
import type { HookRunner } from '../../src/extensions/runner.js'
import { approveFake, extensionCode, installFake, ran } from './installed-fixture.js'
import { writeOf } from './events.js'

let home: string
let folder: string
const engram = { id: 'ENG-1', statement: 's' } as never
const posix = process.platform !== 'win32'

const decide = (mode: 'on' | 'off' | 'ask', trusted?: boolean) =>
  setFolderEntry(home, folder, { mode, ...(trusted ? { trusted } : {}) }, { configuredScopes: [] })

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'plur-ext-load-'))
  folder = mkdtempSync(join(tmpdir(), 'plur-ext-work-'))
  decide('on')
  ran().length = 0
  vi.stubEnv('PLUR_EXTENSIONS', '')
})
afterEach(() => {
  vi.unstubAllEnvs()
  for (const d of [home, folder]) rmSync(d, { recursive: true, force: true })
})

type Internals = { _extensionHooks(dir?: string): Promise<HookRunner | null> }
const open = (options: ConstructorParameters<typeof Plur>[0] = { configExtensions: true }) => {
  const plur = new Plur({ path: home, autoDiscover: false, ...options })
  return Object.assign(plur, { hooks: (dir = folder) => (plur as unknown as Internals)._extensionHooks(dir) })
}
const names = (runner: HookRunner | null) => runner?._registered.map(r => r.extension.name) ?? null

describe('approval comes before any code', () => {
  it('an installed extension does not run until approved, and then it does', async () => {
    installFake(home, { name: 'router' })
    const plur = open()
    expect(await plur.hooks()).toBeNull()
    expect(ran()).toEqual([])
    expect(plur.extensionProblems()[0]).toContain('plur extensions approve router')
    approveFake(home, 'router')
    expect(ran()).toEqual([])
    expect(names(await plur.hooks())).toEqual(['router'])
    expect(ran()).toEqual(['router'])
  })

  it.each([
    ['a byte of a dependency', (dir: string) => appendFileSync(join(dir, 'node_modules/dep/index.js'), ' ')],
    ['a byte of its package.json', (dir: string) => appendFileSync(join(dir, 'node_modules/router/package.json'), ' ')],
    ['a new file', (dir: string) => writeFileSync(join(dir, 'node_modules/dep/extra.js'), '')],
    ['a missing file', (dir: string) => rmSync(join(dir, 'node_modules/dep/data.json'))],
  ])('changing %s after approval means it is not loaded until approved again', async (_what, change) => {
    const dir = installFake(home, {
      name: 'router', code: `import 'dep'\n${extensionCode('router')}`,
      files: { 'node_modules/dep/package.json': '{"name":"dep","type":"module","exports":"./index.js"}', 'node_modules/dep/index.js': 'export default 1', 'node_modules/dep/data.json': '{}' },
    })
    approveFake(home, 'router')
    change(dir)
    expect(await open().hooks()).toBeNull()
    expect(ran()).toEqual([])
    expect(inspectExtensions(home)[0]).toMatchObject({ state: 'changed' })
    approveFake(home, 'router')
    expect(names(await open().hooks())).toEqual(['router'])
  })

  it('an approval is for what was shown, not for what is installed by the time of the yes', () => {
    const dir = installFake(home, { name: 'router' })
    const shown = approvalRequest(home, 'router')
    appendFileSync(join(dir, 'node_modules/router/index.js'), '// more')
    approveExtension(home, shown, new Date())
    expect(inspectExtensions(home)[0].state).toBe('changed')
  })

  it.runIf(posix)('a package with a link in it can neither be approved nor loaded', async () => {
    const dir = installFake(home, { name: 'router' })
    approveFake(home, 'router')
    symlinkSync(folder, join(dir, 'node_modules/elsewhere'))
    expect(() => approvalRequest(home, 'router')).toThrow(/link/)
    expect(await open().hooks()).toBeNull()
    expect(ran()).toEqual([])
  })

  it('an upgrade that adds a permission shows it as new and needs a new yes', () => {
    installFake(home, { name: 'router' })
    approveFake(home, 'router')
    installFake(home, { name: 'router', version: '1.1.0', declares: { permissions: ['network'] } })
    const request = approvalRequest(home, 'router')
    expect(inspectExtensions(home)[0].state).toBe('changed')
    expect(request.manifest.permissions).toEqual(['network'])
    expect(request.previous).toMatchObject({ version: '1.0.0', permissions: [] })
  })

  it('hooks that see memory text count as that permission, declared or not', () => {
    installFake(home, { name: 'router', declares: { hooks: ['afterServe'] } })
    expect(approvalRequest(home, 'router').manifest.permissions).toEqual(['memory-text'])
  })
})

describe('the bytes that were hashed are the bytes that run', () => {
  const later = `setup(ctx) { globalThis.later = { own: () => import('./later.js'), outside: p => import(p), added: () => import('./added.js'), cjs: () => import('cjs') } },`
  const callLater = () => (globalThis as unknown as { later: Record<'own' | 'outside' | 'added' | 'cjs', (p?: string) => Promise<{ default: unknown }>> }).later
  const files = {
    'node_modules/router/later.js': 'export default "approved"',
    'node_modules/cjs/package.json': '{"name":"cjs","main":"main.js"}',
    'node_modules/cjs/main.js': 'module.exports = [require("./part.js"), require("./part.json")]',
    'node_modules/cjs/part.js': 'module.exports = "part"',
    'node_modules/cjs/part.json': '{"a":1}',
  }

  it('a module changed, added or outside the folder is refused when it is imported later', async () => {
    const dir = installFake(home, { name: 'router', code: extensionCode('router', '1.0.0', later), files })
    approveFake(home, 'router')
    await (await open().hooks())!._ready()
    expect((await callLater().cjs()).default).toEqual(['part', { a: 1 }])
    writeFileSync(join(dir, 'node_modules/router/later.js'), 'globalThis.ranExtensions.push("swapped"); export default "swapped"')
    writeFileSync(join(dir, 'node_modules/router/added.js'), 'globalThis.ranExtensions.push("added")')
    writeFileSync(join(folder, 'outside.mjs'), 'globalThis.ranExtensions.push("outside")')
    await expect(callLater().own()).rejects.toThrow(/not the file that was approved/)
    await expect(callLater().added()).rejects.toThrow(/not the file that was approved/)
    await expect(callLater().outside(join(folder, 'outside.mjs'))).rejects.toThrow(/outside the approved extension/)
    expect(ran()).toEqual(['router'])
  })

  it('a dependency that is not in the extension\'s folder is refused, even where Node would find one above it', async () => {
    installFake(home, { name: 'router', code: `import 'stray'\n${extensionCode('router')}` })
    mkdirSync(join(home, 'node_modules/stray'), { recursive: true })
    writeFileSync(join(home, 'node_modules/stray/index.js'), 'globalThis.ranExtensions.push("stray")')
    approveFake(home, 'router')
    const plur = open()
    expect(await plur.hooks()).toBeNull()
    expect(plur.extensionProblems()[0]).toContain('outside the approved extension')
    expect(ran()).toEqual([])
  })

  it('a process that loaded one version does not run another one', async () => {
    installFake(home, { name: 'router' })
    approveFake(home, 'router')
    const plur = open()
    await plur.hooks()
    installFake(home, { name: 'router', version: '2.0.0' })
    approveFake(home, 'router')
    expect(await plur.hooks()).toBeNull()
    expect(plur.extensionProblems()[0]).toContain('restart')
  })
})

describe('who can add, configure or approve one', () => {
  it('a library caller or a server does not load from config.yaml', async () => {
    installFake(home, { name: 'router' })
    approveFake(home, 'router')
    expect(await open({}).hooks()).toBeNull()
    expect(ran()).toEqual([])
  })

  it('a repository\'s .plur.yaml, config.yaml or approvals change nothing', async () => {
    installFake(home, { name: 'router' })
    decide('on', true)
    const block = 'extensions:\n  - name: router\n'
    writeFileSync(join(folder, '.plur.yaml'), `${block}extensions_approved: [router]\n`)
    mkdirSync(join(folder, '.plur'))
    writeFileSync(join(folder, '.plur/config.yaml'), block)
    writeFileSync(join(folder, '.plur/extensions-approved.yaml'), 'approved: [{ name: router }]\n')
    rmSync(join(home, 'config.yaml'))
    const plur = new Plur({ path: home, cwd: folder, autoDiscover: true, configExtensions: true })
    expect(await (plur as unknown as Internals)._extensionHooks(folder)).toBeNull()
    expect(inspectExtensions(home)).toEqual([])
    expect(ran()).toEqual([])
  })

  it('an approvals file tracked by a git repository does not count', async () => {
    installFake(home, { name: 'router' })
    approveFake(home, 'router')
    const git = (...args: string[]) => execFileSync('git', args, { cwd: home, stdio: 'ignore' })
    git('init')
    expect(inspectExtensions(home)[0].state).toBe('approved')
    git('add', '-f', 'extensions-approved.yaml')
    expect(inspectExtensions(home)[0]).toMatchObject({ state: 'approvals-unusable', reason: expect.stringContaining('git') })
  })

  it('an approval copied from another PLUR home does not count', () => {
    installFake(home, { name: 'router' })
    approveFake(home, 'router')
    writeFileSync(approvalsPath(home), readFileSync(approvalsPath(home), 'utf8').replace(/home: .*/, 'home: /somewhere/else'))
    expect(inspectExtensions(home)[0].state).toBe('changed')
  })

  it.runIf(posix)('an approvals file others can write, or that is a link, does not count', () => {
    installFake(home, { name: 'router' })
    approveFake(home, 'router')
    expect(readApprovals(home).status).toBe('ok')
    chmodSync(approvalsPath(home), 0o622)
    expect(readApprovals(home)).toMatchObject({ status: 'unusable', problem: expect.stringContaining('other accounts') })
    const copy = join(folder, 'copy.yaml')
    writeFileSync(copy, readFileSync(approvalsPath(home)), { mode: 0o600 })
    rmSync(approvalsPath(home))
    symlinkSync(copy, approvalsPath(home))
    expect(readApprovals(home)).toMatchObject({ status: 'unusable', problem: expect.stringContaining('plain file') })
  })
})

describe('where memory is off or undecided, nothing is loaded', () => {
  it.each(['off', 'ask'] as const)('a folder set to %s', async mode => {
    installFake(home, { name: 'router' })
    approveFake(home, 'router')
    decide(mode)
    expect(await open().hooks()).toBeNull()
    expect(ran()).toEqual([])
  })

  it('a folder nobody decided about', async () => {
    installFake(home, { name: 'router' })
    approveFake(home, 'router')
    const undecided = mkdtempSync(join(tmpdir(), 'plur-ext-undecided-'))
    try { expect(await open().hooks(undecided)).toBeNull() } finally { rmSync(undecided, { recursive: true, force: true }) }
    expect(ran()).toEqual([])
  })
})

describe('switching off', () => {
  it('PLUR_EXTENSIONS=off runs none, from config or from code', async () => {
    installFake(home, { name: 'router' })
    approveFake(home, 'router')
    vi.stubEnv('PLUR_EXTENSIONS', 'off')
    expect(await open().hooks()).toBeNull()
    const inCode: PlurExtension = { apiVersion: 1, name: 'in-code', version: '1.0.0', setup() { ran().push('in-code') } }
    expect(await open({ extensions: [inCode] }).hooks()).toBeNull()
    expect(ran()).toEqual([])
  })

  it('disable and remove work without loading it, and a running process notices', async () => {
    installFake(home, { name: 'router', code: 'globalThis.ranExtensions.push("loaded"); throw new Error("broken at load")' })
    approveFake(home, 'router')
    const plur = open()
    await plur.hooks()
    expect(plur.extensionProblems()[0]).toContain('broken at load')
    ran().length = 0
    expect(setExtensionEnabled(home, 'router', false)).toBe(true)
    await plur.hooks()
    expect(plur.extensionProblems()).toEqual([])
    expect(removeExtension(home, 'router')).toBe(true)
    expect(inspectExtensions(home)).toEqual([])
    expect(readApprovals(home)).toEqual({ status: 'ok', approvals: [] })
    expect(() => readFileSync(join(packageDir(home, 'router'), 'package.json'))).toThrow()
    expect(ran()).toEqual([])
  })
})

describe('a policy extension that is approved but cannot run', () => {
  const declares = { hooks: ['beforeWrite', 'filterServed'] }
  const policy = extensionCode('guard', '1.0.0', 'hooks: { beforeWrite: () => ({ allow: true }), filterServed: () => ({}) }')
  const refuses = async (plur: ReturnType<typeof open>) => {
    const runner = await plur.hooks()
    const write = await runner!.begin({ operation: 'learn' }).beforeWrite(writeOf(engram))
    expect(write).toMatchObject({ decision: 'refuse', extension: 'guard', reason: expect.stringContaining('plur extensions disable guard') })
    const serve = await runner!.begin({ operation: 'recall' }).beforeServe({ operation: 'recall', task: 't' })
    expect(serve.refused).toMatchObject({ extension: 'guard', reason: expect.stringContaining('plur extensions disable guard') })
  }

  it.each([
    ['it throws at load', 'throw new Error("no")', () => {}],
    ['it never finishes loading', 'await new Promise(() => {})', () => {}],
    ['its files changed', policy, (dir: string) => appendFileSync(join(dir, 'node_modules/guard/index.js'), ' ')],
    ['its files are gone', policy, (dir: string) => rmSync(dir, { recursive: true })],
    ['config.yaml cannot be read', policy, () => writeFileSync(join(home, 'config.yaml'), 'extensions: [')],
    ['the approvals file is damaged', policy, () => writeFileSync(approvalsPath(home), 'nonsense')],
  ])('refuses what it polices, naming it and the way out: %s', async (_what, code, change) => {
    const dir = installFake(home, { name: 'guard', declares, code })
    approveFake(home, 'guard')
    change(dir)
    await refuses(open())
  }, 30_000)

  it('its setup fails, also for one passed in code', async () => {
    const guard: PlurExtension = { apiVersion: 1, name: 'guard', version: '1.0.0', setup() { throw new Error('bad options') }, hooks: { beforeWrite: () => ({ allow: true }), filterServed: () => ({}) } }
    await refuses(open({ extensions: [guard] }))
  })

  it('switched off by the owner, or not approved yet, it refuses nothing', async () => {
    installFake(home, { name: 'guard', declares, code: 'throw new Error("no")' })
    expect(await open().hooks()).toBeNull()
    approveFake(home, 'guard')
    setExtensionEnabled(home, 'guard', false)
    expect(await open().hooks()).toBeNull()
  })

  it('changed files: the refusal names the command to approve it again', async () => {
    const dir = installFake(home, { name: 'guard', declares, code: policy })
    approveFake(home, 'guard')
    appendFileSync(join(dir, 'node_modules/guard/index.js'), ' ')
    const runner = await open().hooks()
    expect(await runner!.begin({ operation: 'learn' }).beforeWrite(writeOf(engram)))
      .toMatchObject({ decision: 'refuse', reason: expect.stringMatching(/plur extensions approve guard.*plur extensions disable guard.*files changed/) })
  })

  it.each([
    [undefined, true, true], [[], false, false], [['beforeWrite'], true, false], [['filterServed'], false, true],
  ])('with `policies: %j` in its config entry, a policy left out neither runs nor blocks', async (policies, write, serve) => {
    const dir = installFake(home, {
      name: 'guard', declares: { hooks: ['beforeWrite', 'filterServed', 'afterWrite'] },
      code: extensionCode('guard', '1.0.0', "hooks: { beforeWrite: () => ({ allow: false, reason: 'ran' }), filterServed: items => ({ remove: items.map(i => i.id) }), afterWrite() {} }"),
    })
    updateConfigFile(join(home, 'config.yaml'), doc => { if (policies) (doc.extensions as Array<Record<string, unknown>>)[0].policies = policies; return true })
    approveFake(home, 'guard')
    const decided = async () => {
      const runner = await open().hooks()
      const item = { id: 'a', statement: 's', kind: 'behavioral', store: 'primary', score: 1 }
      const op = runner?.begin({ operation: 'recall' })
      return [
        (await runner?.begin({ operation: 'learn' }).beforeWrite(writeOf(engram)))?.decision === 'refuse',
        (await op?.beforeServe({ operation: 'recall', task: 't' }))?.refused !== undefined || (await op?.filterServed([item]))?.length === 0,
      ]
    }
    expect(await decided()).toEqual([write, serve])
    expect((await open().hooks())!.has(['afterWrite'])).toBe(true)
    appendFileSync(join(dir, 'node_modules/guard/index.js'), ' ')
    expect(await decided()).toEqual([write, serve])
  })

  it.each([['not a list', 'x'], ['a hook it does not declare', ['beforeWrite']], ['a hook that decides nothing', ['afterWrite']], ['a beforeServe that is no policy', ['beforeServe']]])('defaultPolicies with %s makes the package unusable', (_what, defaultPolicies) => {
    installFake(home, { name: 'guard', declares: { hooks: ['filterServed', 'beforeServe', 'afterWrite'], defaultPolicies } })
    expect(inspectExtensions(home)[0]).toMatchObject({ state: 'unusable', reason: expect.stringContaining('defaultPolicies') })
  })

  it('the default in a package counts only when it is added: without it in the entry, all its policies are on', async () => {
    const dir = installFake(home, { name: 'guard', declares: { ...declares, defaultPolicies: [] }, code: policy })
    approveFake(home, 'guard')
    appendFileSync(join(dir, 'node_modules/guard/index.js'), ' ')
    await refuses(open())
  })

  it('an ordinary extension that fails to load only warns', async () => {
    installFake(home, { name: 'router', declares: { hooks: ['afterServe'] }, code: 'throw new Error("no")' })
    approveFake(home, 'router')
    const plur = open()
    expect(await plur.hooks()).toBeNull()
    expect(plur.extensionProblems()).toHaveLength(1)
  })
})

it('an extension whose code registers more than its package declared is not loaded', async () => {
  installFake(home, { name: 'router', declares: { hooks: ['rank'] }, code: extensionCode('router', '1.0.0', 'hooks: { afterServe() {} }') })
  approveFake(home, 'router')
  const plur = open()
  expect(await plur.hooks()).toBeNull()
  expect(plur.extensionProblems()[0]).toContain('afterServe')
})

describe('migrate', () => {
  const at = (version: string, log: string[], fail = false): PlurExtension => ({
    apiVersion: 1, name: 'ledger', version,
    async migrate(from, ctx) {
      log.push(`${from} to ${version}`)
      if (fail) throw new Error('cannot')
      await ctx.records.update('k', all => all.map(r => ({ ...r, data: { v: r.data } })))
    },
    setup() { log.push(`setup ${version}`) },
    hooks: { afterWrite: (_e, ctx) => ctx.records.append('k', 1).then(() => undefined) },
  })
  const start = async (ext: PlurExtension) => { const r = (await open({ extensions: [ext] }).hooks())!; await r._ready(); return r }

  it('runs once when the version changed, before setup, on the extension\'s own records', async () => {
    const log: string[] = []
    await (await start(at('1.0.0', log))).begin({ operation: 'learn' }).afterWrite(writeOf(engram))
    await start(at('2.0.0', log))
    await start(at('2.0.0', log))
    expect(log).toEqual(['setup 1.0.0', '1.0.0 to 2.0.0', 'setup 2.0.0', 'setup 2.0.0'])
    const records = extensionRecords(new FileAppendLog(join(home, 'extensions')), 'ledger')
    expect((await records.list('k')).map(r => r.data)).toEqual([{ v: 1 }])
  })

  it('one that fails leaves the extension out, and runs again from the same version', async () => {
    const log: string[] = []
    await start(at('1.0.0', log))
    const r = await start(at('2.0.0', log, true))
    expect(r._eligible('afterWrite', false)).toEqual([])
    await start(at('2.0.0', log))
    expect(log).toEqual(['setup 1.0.0', '1.0.0 to 2.0.0', '1.0.0 to 2.0.0', 'setup 2.0.0'])
  })
})
