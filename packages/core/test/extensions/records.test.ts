/** An extension's own records: owner-only files, apart per extension, partition and kind (design section 7, L6). */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FileAppendLog, MemoryAppendLog, Plur, extensionRecords, extensionsDir, recordStreams, type AppendLog, type ExtensionRecords, type PlurExtension } from '../../src/index.js'
import { partitionFolder, partitionKey } from '../../src/extensions/names.js'
import type { HookRunner } from '../../src/extensions/runner.js'

let home: string
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'plur-ext-records-')) })
afterEach(() => { rmSync(home, { recursive: true, force: true }) })
const fileLog = (): AppendLog => new FileAppendLog(extensionsDir(home))
const posix = process.platform !== 'win32'

describe.each([['file', fileLog], ['memory', () => new MemoryAppendLog()]] as const)('%s records', (_label, make) => {
  it('one extension, partition or kind never sees another\'s records', async () => {
    const log = make()
    const a = extensionRecords(log, 'alpha')
    const b = extensionRecords(log, 'beta')
    await a.append('choices', 'a')
    await b.append('choices', 'b')
    await a.partition('agent-1').append('choices', 'one')
    await a.partition('Agent-1').append('choices', 'capital')
    const data = async (r: ExtensionRecords, kind = 'choices') => (await r.list(kind)).map(x => x.data)
    expect(await data(a)).toEqual(['a'])
    expect(await data(b)).toEqual(['b'])
    expect(await data(a.partition('agent-1'))).toEqual(['one'])
    expect(await data(a.partition('Agent-1'))).toEqual(['capital'])
    expect(await data(b.partition('agent-1'))).toEqual([])
    expect(await data(a, 'other')).toEqual([])
  })

  it('list gives the newest records within a limit and since a date, oldest first', async () => {
    let at = new Date('2026-01-30T00:00:00Z')
    const r = extensionRecords(make(), 'alpha', { now: () => at })
    for (const day of ['2026-01-30', '2026-02-02', '2026-02-03']) { at = new Date(`${day}T00:00:00Z`); await r.append('k', day) }
    expect((await r.list('k', { limit: 2 })).map(x => x.data)).toEqual(['2026-02-02', '2026-02-03'])
    expect((await r.list('k', { since: '2026-02-03' })).map(x => x.data)).toEqual(['2026-02-03'])
  })

  it('update reads everything under a lock: no append made meanwhile is lost', async () => {
    const r = extensionRecords(make(), 'alpha')
    await r.append('n', 1)
    await Promise.all([
      r.update('n', async all => { await new Promise(done => setTimeout(done, 50)); return all.map(x => ({ ...x, data: (x.data as number) * 10 })) }),
      r.append('n', 2),
      r.append('n', 3),
    ])
    const left = (await r.list('n')).map(x => x.data as number).sort((x, y) => x - y)
    expect(left).toHaveLength(3)
    expect(left).toContain(10)
  })

  it.each(['..', '.', '', 'a/b', 'a\\b', '../x', 'Upper', 'con', 'nul.txt', 'com1', 'dot.', '@agent', '.packages', 'a\0b', 'x'.repeat(65)])('refuses %j as an extension name and as a kind', async bad => {
    const log = make()
    expect(() => extensionRecords(log, bad)).toThrow(/not usable/)
    await expect(extensionRecords(log, 'alpha').append(bad, 1)).rejects.toThrow(/not usable/)
    await expect(extensionRecords(log, 'alpha').list(bad)).rejects.toThrow(/not usable/)
  })
})

it('a partition key of any text is one folder name that reads back, also where case is ignored', () => {
  const keys = ['a', 'A', '..', '../x', 'a/b', 'con', 'č', 'agent:main', '%41', '@']
  const folders = keys.map(partitionFolder)
  expect(new Set(folders.map(f => f.toLowerCase())).size).toBe(keys.length)
  expect(folders.every(f => /^@[a-z0-9_%-]+$/.test(f))).toBe(true)
  expect(folders.map(partitionKey)).toEqual(keys)
  expect(() => partitionFolder('')).toThrow()
  expect(() => partitionFolder('x'.repeat(81))).toThrow()
})

describe('record files', () => {
  it('are monthly, in the documented place, and readable by the owner only', async () => {
    const r = extensionRecords(fileLog(), 'alpha', { now: () => new Date('2026-03-05T00:00:00Z') })
    await r.append('choices', { tier: 'fast' })
    await r.partition('agent-1').append('choices', 1)
    const file = join(home, 'extensions', 'alpha', 'choices', '2026-03.jsonl')
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ timestamp: '2026-03-05T00:00:00.000Z', data: { tier: 'fast' } })
    expect(recordStreams(home, 'alpha')).toEqual([{ partition: 'agent-1', kind: 'choices' }, { kind: 'choices' }])
    if (!posix) return
    expect(statSync(file).mode & 0o777).toBe(0o600)
    for (const d of ['extensions', 'extensions/alpha', 'extensions/alpha/choices']) expect(statSync(join(home, d)).mode & 0o777).toBe(0o700)
  })

  it('a line cut short by a crash spoils only itself', async () => {
    const r = extensionRecords(fileLog(), 'alpha', { now: () => new Date('2026-03-05T00:00:00Z') })
    await r.append('k', 1)
    appendFileSync(join(home, 'extensions/alpha/k/2026-03.jsonl'), '{"timest')
    await r.append('k', 2)
    expect((await r.list('k')).map(x => x.data)).toEqual([1, 2])
  })

  it.runIf(posix)('a symbolic link in place of a folder or a file is refused, for writing and reading', async () => {
    const outside = join(home, 'outside')
    mkdirSync(outside)
    mkdirSync(join(home, 'extensions'))
    symlinkSync(outside, join(home, 'extensions', 'alpha'))
    const r = extensionRecords(fileLog(), 'alpha', { now: () => new Date('2026-03-05T00:00:00Z') })
    await expect(r.append('k', 1)).rejects.toThrow(/not a plain folder/)
    await expect(r.list('k')).rejects.toThrow(/not a plain folder/)
    expect(readdirSync(outside)).toEqual([])

    mkdirSync(join(home, 'extensions/beta/k'), { recursive: true })
    symlinkSync(join(outside, 'target'), join(home, 'extensions/beta/k/2026-03.jsonl'))
    await expect(extensionRecords(fileLog(), 'beta', { now: () => new Date('2026-03-05T00:00:00Z') }).append('k', 1)).rejects.toThrow()
    expect(readdirSync(outside)).toEqual([])
  })
})

describe('in a remote-only folder', () => {
  const observer = (seen: boolean[]): PlurExtension => ({
    apiVersion: 1, name: 'observer', version: '1.0.0',
    hooks: {
      async afterWrite(_event, ctx) {
        seen.push(ctx.remoteOnly)
        await ctx.records.append('seen', 'text from the folder')
        await ctx.records.partition('a').append('seen', 'text from the folder')
        await ctx.records.update('seen', () => [{ timestamp: '2026-01-01T00:00:00Z', data: 'x' }])
      },
    },
  })
  const engram = { id: 'ENG-1', statement: 's' } as never

  it('append, a partition\'s append and update write nothing; elsewhere they do', async () => {
    const seen: boolean[] = []
    const plur = new Plur({ path: home, autoDiscover: false, extensions: [observer(seen)] })
    const hooks = (plur as unknown as { _hooks: HookRunner })._hooks
    await hooks.begin({ operation: 'learn', remoteOnly: true }).afterWrite({ operation: 'learn', engram })
    expect(seen).toEqual([true])
    expect(existsSync(join(home, 'extensions', 'observer'))).toBe(false)
    await hooks.begin({ operation: 'learn' }).afterWrite({ operation: 'learn', engram })
    expect(existsSync(join(home, 'extensions', 'observer', 'seen'))).toBe(true)
  })

  it('the engine\'s own folder binding is enough, when the operation did not say so', async () => {
    const plur = new Plur({ path: home, autoDiscover: false, extensions: [observer([])] })
    ;(plur as unknown as { _boundFolder: unknown })._boundFolder = { scope: 'group:team/x' }
    await (plur as unknown as { _hooks: HookRunner })._hooks.begin({ operation: 'learn' }).afterWrite({ operation: 'learn', engram })
    expect(existsSync(join(home, 'extensions', 'observer'))).toBe(false)
  })

  it('an extension that needs local records does not run there; a policy one refuses instead', async () => {
    const calls: string[] = []
    const plur = new Plur({
      path: home, autoDiscover: false, extensions: [
        { apiVersion: 1, name: 'ledger', version: '1.0.0', needsLocalRecords: true, hooks: { afterWrite() { calls.push('ledger') } } },
        { apiVersion: 1, name: 'guard', version: '1.0.0', needsLocalRecords: true, hooks: { beforeWrite() { calls.push('guard'); return { allow: true } } } },
      ],
    })
    const op = (plur as unknown as { _hooks: HookRunner })._hooks.begin({ operation: 'learn', remoteOnly: true })
    await op.afterWrite({ operation: 'learn', engram })
    expect(await op.beforeWrite({ operation: 'learn', engram })).toMatchObject({ decision: 'refuse', extension: 'guard', reason: expect.stringContaining('plur extensions disable guard') })
    expect(calls).toEqual([])
  })
})

it('a host can pass its own sink, and then nothing is written under the PLUR home', async () => {
  const log = new MemoryAppendLog()
  const plur = new Plur({
    path: home, autoDiscover: false, extensionRecords: log,
    extensions: [{ apiVersion: 1, name: 'observer', version: '1.0.0', hooks: { afterWrite: (_e, ctx) => ctx.records.append('seen', 1).then(() => undefined) } }],
  })
  await (plur as unknown as { _hooks: HookRunner })._hooks.begin({ operation: 'learn' }).afterWrite({ operation: 'learn', engram: { id: 'ENG-1' } as never })
  expect((await log.read(['observer', 'seen'])).map(r => r.data)).toEqual([1])
  expect(existsSync(join(home, 'extensions', 'observer'))).toBe(false)
})
