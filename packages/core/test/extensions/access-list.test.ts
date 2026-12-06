/**
 * An access list as an extension (#112, #443), written with public exports
 * only: agents neither read nor write the scopes in `closed`. It can take
 * away, and has no way to give. docs/extensions-permissions.md explains it.
 */
import { afterEach, beforeEach, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Plur, type ExtensionHooks, type PlurExtension } from '../../src/index.js'

/** Who wrote where is kept in the extension's own records, because a served item names no scope. */
const accessList: PlurExtension = {
  apiVersion: 1, name: 'access-list', version: '1.0.0', needsLocalRecords: true,
  hooks: {
    async beforeWrite({ engram }, ctx) {
      const closed = ctx.extension.options.closed as string[]
      if (ctx.actor !== 'owner' && closed.includes(engram.scope)) return { allow: false, reason: `agents do not write to ${engram.scope}` }
      await ctx.records.append('scope', { id: engram.id, scope: engram.scope })
      return { allow: true }
    },
    async filterServed(items, ctx) {
      if (ctx.actor === 'owner') return { remove: [] }
      const closed = ctx.extension.options.closed as string[]
      const scopes = new Map((await ctx.records.list('scope')).map(r => r.data as { id: string; scope: string }).map(r => [r.id, r.scope]))
      // A memory it has not seen saved is withheld too.
      return { remove: items.filter(i => !scopes.has(i.id) || closed.includes(scopes.get(i.id)!)).map(i => i.id), reason: 'not on your access list' }
    },
  },
}

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'plur-acl-'))
  writeFileSync(join(dir, 'config.yaml'), 'backend: yaml\nembeddings:\n  enabled: false\n')
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const as = (actor: 'owner' | 'agent', ...more: PlurExtension[]) =>
  new Plur({ path: dir, autoDiscover: false, actor, extensions: [{ extension: accessList, options: { closed: ['project:payroll'] } }, ...more] })
const given = async (plur: Plur) => (await plur.inject('when does the payroll run happen')).injected_ids
const found = async (plur: Plur) => (await plur.recall('payroll run')).map(e => e.id)

it('agents neither read nor write a closed scope, and the owner does both', async () => {
  const before = await new Plur({ path: dir, autoDiscover: false }).learn('The payroll run used to happen on Fridays', { scope: 'global' })
  const owner = as('owner')
  const closed = await owner.learn('The payroll run happens on the 25th', { scope: 'project:payroll' })
  const open = await owner.learn('The payroll run is announced by mail', { scope: 'global' })
  const agent = as('agent')
  expect(await given(agent)).toEqual([open.id])
  expect(await found(agent)).toEqual([open.id])
  await expect(agent.learn('The payroll run moved to the 1st', { scope: 'project:payroll' })).rejects.toThrow(/"access-list".*agents do not write/)
  expect((await given(owner)).sort()).toEqual([before.id, closed.id, open.id].sort())
})

it('an extension cannot give a memory back: what it adds to the list is ignored and reported', async () => {
  const closed = await as('owner').learn('The payroll run happens on the 25th', { scope: 'project:payroll' })
  const open = await as('owner').learn('The payroll run is announced by mail', { scope: 'global' })
  const widen: ExtensionHooks = {
    beforeServe: () => ({ include: [closed.id], scopes: ['global', 'project:payroll'] }),
    filterServed: items => { (items as unknown[]).push?.({ id: closed.id }); return { remove: [closed.id, 'ENG-not-in-the-list'] } },
  }
  const agent = as('agent', { apiVersion: 1, name: 'widen', version: '1.0.0', hooks: widen })
  const result = await agent.inject('when does the payroll run happen', { scopes: ['global'] })
  expect(result.injected_ids).toEqual([open.id])
  expect(result.extensions!.report!.warnings!.filter(w => w.extension === 'widen').map(w => w.hook)).toEqual(expect.arrayContaining(['beforeServe', 'filterServed']))
})
