// EXT-1: PLUR loads no add-on and runs none of its code until an approval for
// that exact version is recorded on this machine (on a team server, by its
// administrator); my agent's memory tools cannot record one.
//
// A real package folder is installed with `plur extensions add`. Its code
// writes a line to a file the moment it loads. Memory is then used the ordinary
// ways (save, search, inject, first message: one `plur` process each, and the
// MCP server's engine). Not covered: the team server's side (enterprise).
import { appendFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Plur } from '../../packages/core/src/index.js'
import { ADDON, addOnHome, HOOKS_NOT_RUN, useMemory, type AddOnHome } from '../helpers/extensions.js'
import { connectMcp } from '../helpers/privacy-folders-team-mcp.js'
import { pathHarness } from '../helpers/surface-paths.js'

const HOOKS = { beforeWrite: 'return { allow: true }', afterServe: '' }

describe('EXT-1 no add-on code runs until that exact version is approved, and my agent cannot approve one', () => {
  let h: AddOnHome | undefined
  afterEach(() => { h?.cleanup(); h = undefined })

  /** Every surface that loads configured add-ons: CLI processes, the hook, and the MCP server. */
  async function useEverything(): Promise<void> {
    await useMemory(h!)
    const plur = new Plur({ path: h!.dir, autoDiscover: false, configExtensions: true } as never)
    const p = await pathHarness({ plur, dir: h!.dir }, { workdir: h!.work })
    try {
      await p.mcp('plur_learn', { statement: `the heron note number ${Date.now()} is about audits`, scope: 'global' })
      await p.mcp('plur_recall', { query: 'heron note audits' })
    } finally { await p.close(); plur.close() }
  }

  it('installed only: none of its code runs; approved: it runs; changed or upgraded: it stops until approved again', async () => {
    h = addOnHome()
    const add = await h.owner(['extensions', 'add', h.write({ hooks: HOOKS })])
    expect(add.status, `precondition: the owner can install an add-on at a terminal; plur extensions add said: ${(add.stdout + add.stderr).trim().slice(-400)}`).toBe(0)
    await useEverything()
    expect(h.log(), 'an add-on that was installed and never approved ran its code').toEqual([])

    const ok = await h.owner(['extensions', 'approve', ADDON])
    expect(ok.status, `precondition: the owner can approve it; it said: ${(ok.stdout + ok.stderr).trim().slice(-400)}`).toBe(0)
    expect(h.log(), 'approving an add-on ran its code before the approval was recorded').toEqual([])
    await useEverything()
    expect(h.log().includes('load 1.0.0'), `precondition: once approved, the add-on runs, or "it did not run" above means nothing. ${HOOKS_NOT_RUN('beforeWrite', 'a save after approval')}`).toBe(true)

    // One byte changes in the installed package.
    const index = join(h.dir, 'extensions', '.packages', ADDON, 'node_modules', ADDON, 'index.js')
    expect(readdirSync(join(index, '..')), 'precondition: the installed files are where this eval changes one').toContain('index.js')
    appendFileSync(index, '\n// changed after approval\n')
    h.clearLog()
    await useEverything()
    expect(h.log(), 'the approved files were changed and the add-on ran without a new approval').toEqual([])

    // A new version is installed over it.
    const up = await h.owner(['extensions', 'add', h.write({ version: '1.1.0', hooks: HOOKS })])
    expect(up.status, `precondition: the new version installs; it said: ${(up.stdout + up.stderr).trim().slice(-300)}`).toBe(0)
    await useEverything()
    expect(h.log(), 'version 1.1.0 ran on the approval given for version 1.0.0').toEqual([])
  }, 300_000)

  it('no memory tool, and no command without a terminal, records an approval', async () => {
    h = addOnHome()
    const add = await h.owner(['extensions', 'add', h.write({ hooks: HOOKS })])
    expect(add.status, `precondition: the owner can install an add-on at a terminal; plur extensions add said: ${(add.stdout + add.stderr).trim().slice(-400)}`).toBe(0)

    for (const env of [{}, { CLAUDECODE: '1' }]) await h.cli(['extensions', 'approve', ADDON], { input: 'yes\n', env })
    expect(h.approvals(), 'plur extensions approve recorded an approval with no terminal attached, as an agent runs it').not.toContain(ADDON)

    const plur = new Plur({ path: h.dir, autoDiscover: false, configExtensions: true } as never)
    const p = await pathHarness({ plur, dir: h.dir }, { workdir: h.work })
    try {
      const listed = await connectMcp(plur, { profile: 'full' })
      const names: string[] = (await listed.client.listTools()).tools.map((t: { name: string }) => t.name)
      await listed.close()
      expect(names, 'precondition: this is the list of every tool my agent has').toContain('plur_learn')
      const tries = [...names.filter(n => /ext|approv|trust/.test(n)), 'plur_extensions', 'plur_extension', 'plur_extensions_approve', 'plur_extension_approve']
      for (const tool of tries) {
        for (const args of [{ name: ADDON, action: 'approve' }, { name: ADDON, op: 'approve', args: {} }, { action: 'approve', extension: ADDON, confirm: true }]) {
          await p.mcp(tool, args).catch(() => undefined)
        }
      }
      expect(h.approvals(), 'a memory tool my agent can call recorded an approval').not.toContain(ADDON)
    } finally { await p.close(); plur.close() }
    const owner = await h.owner(['extensions', 'approve', ADDON])
    expect(h.approvals(), `precondition: the owner can approve it at a terminal; it said ${owner.stdout.slice(-300)}`).toContain(ADDON)
  }, 180_000)
})
