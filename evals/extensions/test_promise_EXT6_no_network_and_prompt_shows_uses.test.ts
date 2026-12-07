// EXT-6: PLUR's core package makes no network call while running add-ons. The
// approval prompt shows what each add-on says it uses (network, model calls,
// saving, reading memory text); PLUR shows this and does not enforce it.
//
// Network: fetch, sockets and DNS of this process are recorded and refused while an add-on with every hook runs through a save, a change,
// searches, an injection, a rating and a forget. The add-on makes no call, so
// any recorded call is core's. A child process core starts is not seen.
// Prompt: read at a real terminal, for an add-on that declares everything and
// for one that declares nothing (the prompt must not say the same for both).
import dns from 'node:dns'
import net from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { ADDON, addOnHome, HOOK_NAMES, HOOKS_NOT_RUN, libraryAddOn, withLibraryExtension, type AddOnHome } from '../helpers/extensions.js'
import { tempStore, type TempStore } from '../helpers/store.js'

const USES: Record<string, RegExp> = {
  network: /uses the network/i, 'model-calls': /\bAI model\b|model calls?/i, 'write-memories': /saves[^\n]*memor/i, 'memory-text': /reads[^\n]*(text|content)[^\n]*memor/i,
}

describe("EXT-6 core makes no network call while running add-ons; the approval prompt shows each add-on's uses", () => {
  let s: TempStore | undefined
  let h: AddOnHome | undefined
  const restore: Array<() => void> = []
  afterEach(() => { while (restore.length) restore.pop()!(); s?.cleanup(); s = undefined; h?.cleanup(); h = undefined })

  it('no fetch, socket or name lookup while every hook runs', async () => {
    s = await tempStore()
    const addOn = libraryAddOn(Object.fromEntries(HOOK_NAMES.map(n => [n, () => n === 'beforeWrite' ? { allow: true } : { data: { n } }])))
    s.plur = await withLibraryExtension(s.dir, addOn.extension)
    const attempts: string[] = []
    const block = (o: any, key: string, what: string) => {
      const real = o[key]
      o[key] = (...a: unknown[]) => { attempts.push(`${what} ${String(a[0])}`); throw new Error(`${what} is blocked in this eval`) }
      restore.push(() => { o[key] = real })
    }
    block(globalThis, 'fetch', 'fetch'); block(net.Socket.prototype, 'connect', 'socket'); block(dns, 'lookup', 'dns lookup')

    const e = await s.plur.learn('The ospreymarker runbook covers the database failover', { scope: 'global' })
    await s.plur.updateEngram({ ...(await s.plur.getById(e.id))!, domain: 'ops' })
    await s.plur.recall('ospreymarker runbook'); await s.plur.recallHybrid('ospreymarker runbook')
    await s.plur.inject('ospreymarker runbook', { budget: 2000 })
    await s.plur.feedback(e.id, 'positive')
    await s.plur.forget(e.id)
    await new Promise(r => setTimeout(r, 300))
    for (const hook of HOOK_NAMES) expect(addOn.calls[hook] ?? 0, HOOKS_NOT_RUN(hook, 'a save, searches, an injection, a rating and a forget')).toBeGreaterThan(0)
    expect(attempts, `core tried the network while running an add-on: ${attempts.join(', ')}`).toEqual([])
  })

  for (const declares of ['everything', 'nothing'] as const) {
    it(`the approval prompt for an add-on that declares ${declares}`, async () => {
      h = addOnHome()
      const add = await h.owner(['extensions', 'add', h.write({ permissions: declares === 'everything' ? Object.keys(USES) : [] })])
      expect(add.status, `precondition: the owner can install an add-on at a terminal; plur extensions add said: ${(add.stdout + add.stderr).trim().slice(-400)}`).toBe(0)
      const prompt = (await h.owner(['extensions', 'approve', ADDON], 'no')).stdout
      expect(prompt, 'precondition: approving asks at the terminal').toMatch(/type yes/i)
      expect(h.approvals(), 'answering no still approved the add-on').not.toContain(ADDON)
      const list = prompt.slice(prompt.search(/it says/i), prompt.search(/does not enforce/i))
      for (const [use, words] of Object.entries(USES)) {
        if (declares === 'everything') expect(list, `the approval prompt does not show that the add-on declares "${use}"; it shows:\n${prompt}`).toMatch(words)
        else expect(list, `the approval prompt says the add-on declares "${use}", and it declares nothing; it shows:\n${prompt}`).not.toMatch(words)
      }
      expect(prompt, 'the approval prompt should say PLUR does not enforce the list').toMatch(/does not enforce/i)
    }, 120_000)
  }
})
