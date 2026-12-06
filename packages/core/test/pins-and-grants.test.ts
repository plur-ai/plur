/** Which pins load without matching the task (#1933), and a store that other scopes do not see (#1885). */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Plur } from '../src/index.js'

const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'plur-pins-grants-')); dirs.push(d); return d }
const open = (config = '', mode = 'unified', index = false) => {
  const dir = tmp()
  writeFileSync(join(dir, 'config.yaml'), `embeddings:\n  enabled: false\nindex: ${index}\ninjection:\n  mode: ${mode}\n${config}`)
  return new Plur({ path: dir, autoDiscover: false })
}
const PINS = { global: 'Alpacas hum', local: 'Badgers dig', 'project:a': 'Camels kneel', 'project:a:ui': 'Ducks dabble', 'agent:bot': 'Eagles soar', 'agent:me': 'Foxes yip', 'user:ana': 'Geese honk', 'user:bob': 'Hares leap', 'group:team/x': 'Ibexes climb' }
const pinsFor = async (plur: Plur, options: object) => {
  const id = new Map<string, string>()
  for (const [scope, text] of Object.entries(PINS)) id.set((await plur.learn(text, { scope, pinned: true })).id, scope)
  // Fills the list of ranked memories, so that a pin which only competes is not given for lack of rivals.
  for (let n = 0; n < 25; n++) await plur.learn(`Quartz tariff ledger entry number ${n} ${'abcdefghijklmnopqrstuvwxyz'[n]}`, { scope: 'global' })
  const r = await plur.inject('quartz tariff ledger entry number', { budget: 8000, ...options })
  return { given: r.injected_ids.flatMap(x => id.get(x) ?? []).sort(), always: (r.always_on_ids ?? []).map(x => id.get(x)).sort() }
}
// Mounted, so that the team's scope is visible in every session.
const TEAM = 'stores:\n  - path: /nonexistent/team.yaml\n    scope: group:team/x\n'

describe('which pins load without matching the task', () => {
  for (const mode of ['unified', 'legacy']) {
    const cases: Array<[string, string, object, string[]]> = [
      ['a project session: general pins, this machine\'s, and the project\'s', '', { scope: 'project:a' }, ['global', 'local', 'project:a', 'project:a:ui']],
      ['no scope: general pins and this machine\'s', '', {}, ['global', 'local']],
      ['an agent in a project: its own as well, not another agent\'s', '', { scope: 'project:a', requester: { agent: 'me' } }, ['agent:me', 'global', 'local', 'project:a', 'project:a:ui']],
      ['a known person: their own as well, not somebody else\'s', 'provenance:\n  identity: ana\n', {}, ['global', 'local', 'user:ana']],
    ]
    for (const [name, config, options, expected] of cases) {
      it(`${mode}: ${name}`, async () => {
        const { given, always } = await pinsFor(open(TEAM + config, mode), options)
        expect(given).toEqual(expected)
        expect(always).toEqual(expected)
      })
    }

    const ORG = (grant = '') => `stores:\n  - path: /nonexistent/org.yaml\n    scope: group:acme\n${grant}  - path: /nonexistent/other.yaml\n    scope: group:other\n`
    const orgPins = async (plur: Plur) => {
      const ids: Record<string, string> = {}
      for (const [scope, text] of Object.entries({ 'group:acme': 'Alpacas hum', 'group:acme/eng': 'Badgers dig', 'group:acme/eng/web': 'Camels kneel', 'group:acme/sales': 'Ducks dabble', 'group:other': 'Eagles soar' })) {
        ids[scope] = (await plur.learn(text, { scope, pinned: true, visibility: 'private' })).id
      }
      return ids
    }
    it(`${mode}: a team's session loads the pins of the teams above it, not a sibling's; without a scope none of them`, async () => {
      const plur = open(ORG(), mode); const ids = await orgPins(plur)
      const always = async (options: object) => (await plur.inject('quartz tariff', options)).always_on_ids!.sort()
      expect(await always({ scope: 'group:acme/eng/web' })).toEqual([ids['group:acme'], ids['group:acme/eng'], ids['group:acme/eng/web']].sort())
      expect(await always({})).toEqual([])
    })

    it(`${mode}: not when the memories above are not visible here, or their store has grant: false`, async () => {
      for (const config of ['', ORG('    grant: false\n')]) {
        const plur = open(config, mode); const ids = await orgPins(plur)
        expect((await plur.inject('quartz tariff', { scope: 'group:acme/eng/web' })).injected_ids).toEqual([ids['group:acme/eng/web']])
      }
    })

    it(`${mode}: many pins of a large parent team stay within the pins' share, and the rest are named`, async () => {
      const plur = open(ORG(), mode); const pins: string[] = []
      for (let n = 0; n < 40; n++) pins.push((await plur.learn(`Company rule ${n}: ${'abcdefghij'[n % 10]} ${'klmnopqrst'[Math.floor(n / 10)]} forms are filed in binder ${n}`, { scope: 'group:acme', pinned: true, visibility: 'private' })).id)
      const task = await plur.learn('Quartz tariff ledger entries are rounded up', { scope: 'group:acme/eng/web', visibility: 'private' })
      const r = await plur.inject('quartz tariff ledger entries', { scope: 'group:acme/eng/web', budget: 400 })
      expect(r.tokens_used).toBeLessThanOrEqual(400)
      expect(r.injected_ids).toContain(task.id)
      expect(r.always_on_ids!.length).toBeGreaterThan(0)
      expect([...r.always_on_ids!, ...r.omitted_pinned!.map(o => o.id)].sort()).toEqual([...pins].sort())
    })

    it(`${mode}: a pin from elsewhere still comes in when it matches the task, and does not count as always on`, async () => {
      const plur = open(TEAM, mode)
      const pin = await plur.learn('Ibexes climb the quarry wall', { scope: 'group:team/x', pinned: true })
      const r = await plur.inject('where do ibexes climb the quarry wall', { scope: 'project:a' })
      expect(r.injected_ids).toContain(pin.id)
      expect(r.always_on_ids).toEqual([])
    })
  }
})

describe('a store with grant: false', () => {
  const setup = async (grant: string, index = false, parent = false) => {
    const root = tmp()
    const store = (name: string) => { mkdirSync(join(root, name)); return join(root, name, 'engrams.yaml') }
    const [a, b] = [store('a'), store('b')]
    writeFileSync(a, 'engrams: []\n'); writeFileSync(b, 'engrams: []\n')
    for (const [file, scope, text] of [[a, 'project:a', 'Alpha note about the harbour'], [b, 'project:b', 'Beta note about the harbour']]) {
      await new Plur({ path: join(root, file === a ? 'a' : 'b'), autoDiscover: false }).learn(text, { scope, pinned: true })
    }
    return open(`stores:\n  - path: ${a}\n    scope: project:a\n  - path: ${b}\n    scope: project:b\n${grant}${parent ? `  - path: ${root}/none.yaml\n    scope: project\n` : ''}`, 'unified', index)
  }
  const texts = async (p: Plur, options: { scope?: string }) => {
    const injected = await p.inject('harbour note', options)
    return [
      (await p.recall('harbour note', options)).map(e => e.statement).join(), (await p.recallHybrid('harbour note', options)).map(e => e.statement).join(),
      (await p.list(options)).map(e => e.statement).join(), injected.directives + injected.constraints + injected.consider,
    ]
  }

  for (const index of [false, true]) {
    it(`is seen in its own scope and without a scope, not in another one (index: ${index})`, async () => {
      const plur = await setup('    grant: false\n', index)
      for (const t of await texts(plur, { scope: 'project:a' })) { expect(t).toContain('Alpha'); expect(t).not.toContain('Beta') }
      for (const t of await texts(plur, { scope: 'project:b' })) expect(t).toContain('Beta')
      for (const t of await texts(plur, {})) expect(t).toContain('Beta')
    })
  }

  it('holds when a store of a parent scope is granted, and when the value cannot be read', async () => {
    for (const plur of [await setup('    grant: false\n', false, true), await setup('    grant: nope\n')]) {
      for (const t of await texts(plur, { scope: 'project:a' })) expect(t).not.toContain('Beta')
    }
  })

  it('without the setting a mounted store is seen everywhere, as before', async () => {
    const plur = await setup('')
    for (const t of (await texts(plur, { scope: 'project:a' })).slice(0, 3)) expect(t).toContain('Beta')
  })
})
