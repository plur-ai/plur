// EXT-11: In a folder where memory is off or not yet decided, no add-on runs.
//
// An installed, approved add-on writes a line when its code loads or a hook
// runs. Memory is used in a folder where it is on (precondition: the add-on
// runs), then the same commands in a folder that is off and in one nobody
// decided about. Same for the MCP server with an add-on handed
// to the engine in code; whoever did that ran its setup themselves, so hooks count.
import { mkdirSync, realpathSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { addOnHome, HOOKS_NOT_RUN, libraryAddOn, useMemory, withLibraryExtension, HOOK_NAMES, type AddOnHome } from '../helpers/extensions.js'
import { writeFolderMap } from '../helpers/privacy-folders-team-mcp.js'
import { pathHarness } from '../helpers/surface-paths.js'
import { tempStore, type TempStore } from '../helpers/store.js'

describe('EXT-11 no add-on runs in a folder where memory is off or not yet decided', () => {
  let h: AddOnHome | undefined
  let s: TempStore | undefined
  const dirs: string[] = []
  afterEach(() => { h?.cleanup(); h = undefined; s?.cleanup(); s = undefined; for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })

  it('the CLI and the first-message hook', async () => {
    h = addOnHome()
    const off = join(h.home, 'off'), undecided = join(h.home, 'undecided')
    mkdirSync(off); mkdirSync(undecided)
    writeFolderMap(h.dir, [{ path: h.work, plur: 'on' }, { path: off, plur: 'off' }])
    await h.installApproved({ hooks: { beforeWrite: 'return { allow: true }', beforeServe: '', afterServe: '' } })
    await useMemory(h)
    expect(h.log().length, HOOKS_NOT_RUN('beforeWrite', 'plur learn in a folder where memory is on')).toBeGreaterThan(0)
    for (const [what, cwd] of [['off', off], ['not yet decided', undecided]]) {
      h.clearLog()
      await useMemory(h, cwd)
      expect(h.log(), `an add-on ran in a folder where memory is ${what}: ${h.log().join(', ')}`).toEqual([])
    }
  }, 240_000)

  it('the MCP server', async () => {
    s = await tempStore()
    const folder = (n: string) => { const d = realpathSync(mkdtempSync(join(tmpdir(), `plur-eval-ext11-${n}-`))); dirs.push(d); return d }
    const on = folder('on'), off = folder('off'), undecided = folder('ask')
    writeFolderMap(s.dir, [{ path: on, plur: 'on' }, { path: off, plur: 'off' }])
    const ran: string[] = []
    const addOn = libraryAddOn(Object.fromEntries(HOOK_NAMES.map(n => [n, () => { ran.push(n); return n === 'beforeWrite' ? { allow: true } : undefined }])))
    for (const [what, workdir] of [['off', off], ['not yet decided', undecided], ['on', on]]) {
      ran.length = 0
      const p = await pathHarness({ plur: await withLibraryExtension(s.dir, addOn.extension), dir: s.dir }, { workdir })
      try {
        await p.mcp('plur_session_start', { task: 'osprey note' })
        await p.mcp('plur_learn', { statement: `the osprey note for a folder that is ${what}`, scope: 'global' })
        await p.mcp('plur_recall', { query: 'osprey note' })
        await p.mcp('plur_inject_hybrid', { task: 'osprey note' })
      } finally { await p.close() }
      if (what === 'on') expect(ran.length, HOOKS_NOT_RUN('beforeWrite', 'plur_learn in a folder where memory is on')).toBeGreaterThan(0)
      else expect([...new Set(ran)], `an add-on ran through the MCP server in a folder where memory is ${what}`).toEqual([])
    }
  })
})
