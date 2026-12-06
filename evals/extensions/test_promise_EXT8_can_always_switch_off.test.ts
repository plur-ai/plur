// EXT-8: I can always switch an add-on off or remove it from a terminal, even
// when the add-on is broken; afterwards it runs no more, and the memories it
// saved stay.
//
// Two broken add-ons, installed and approved while PLUR is as it ships: one
// throws when it loads, one never finishes loading (an endless loop, which
// nothing in the same process can interrupt). First memory is used, which must
// reach the add-on's code (precondition). Then the owner switches it off, or
// removes it, at a terminal, in under a minute.
//
// "The memories it saved" are planted as an add-on leaves them: carrying its
// slot.
import { afterEach, describe, expect, it } from 'vitest'
import { Plur } from '../../packages/core/src/index.js'
import { ADDON, addOnHome, HOOKS_NOT_RUN, useMemory, type AddOnHome } from '../helpers/extensions.js'

const BROKEN = { 'throws when it loads': `throw new Error('eval: broken add-on')`, 'never finishes loading': 'for (;;) {}' }

describe('EXT-8 a broken add-on can be switched off or removed at a terminal, then runs no more; its memories stay', () => {
  let h: AddOnHome | undefined
  afterEach(() => { h?.cleanup(); h = undefined })

  for (const [how, onLoad] of Object.entries(BROKEN)) {
    for (const sub of ['disable', 'remove'] as const) {
      it(`an add-on that ${how}: plur extensions ${sub}`, async () => {
        h = addOnHome()
        const seed = new Plur({ path: h.dir, autoDiscover: false })
        const saved = await seed.learn('the addonsavedmarker note came from the add-on', { scope: 'global' })
        await seed.updateEngram({ ...(await seed.getById(saved.id))!, structured_data: { [ADDON]: { score: 3 } } } as never)
        seed.close()
        await h.installApproved({ onLoad, hooks: { beforeWrite: 'return { allow: true }', filterServed: '' } })
        await h.cli(['learn', 'the osprey note is about deploys', '--scope', 'global'], { timeoutMs: 20_000 })
        expect(h.log().includes('load 1.0.0'), `precondition: the approved add-on's code is reached when memory is used. ${HOOKS_NOT_RUN('beforeWrite', 'plur learn')}`).toBe(true)

        h.clearLog()
        const list = await h.cli(['extensions', 'list'])
        expect(list.stdout, 'precondition: plur extensions list names the broken add-on').toContain(ADDON)
        const r = await h.owner(['extensions', sub, ADDON], 'yes', 60_000)
        expect(r.status, `the owner ran "plur extensions ${sub}" for an add-on that ${how}; it did not work: ${r.stdout.trim().slice(-300)}`).toBe(0)
        const after = await useMemory(h)
        expect(h.log(), `after "plur extensions ${sub}" the add-on's code still ran`).toEqual([])
        expect(after[0].status, `after "plur extensions ${sub}" a save still fails: ${(after[0].stderr + after[0].stdout).trim().slice(0, 300)}`).toBe(0)
        const kept = await new Plur({ path: h.dir, autoDiscover: false }).getById(saved.id)
        expect(kept?.status === 'active' && kept.statement.includes('addonsavedmarker'), `"plur extensions ${sub}" took away a memory the add-on had saved`).toBe(true)
      }, 240_000)
    }
  }
})
