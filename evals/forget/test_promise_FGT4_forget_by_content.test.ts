// FGT-4: Forgetting by content first shows what it would forget and changes
// nothing, forgets only what I confirm, and the value I named is not given to my
// agent or stored again until I lift that. My agent cannot use it to forget many
// memories at once with a common word.
//
// The value is a phone number, 555-0123, in several spellings; a near miss
// (555-0124) must be left alone throughout. "Stored again" goes through every
// way of saving (every-way-of-saving.ts), "given" through every read path, with
// a copy planted in the store file as another device would bring it.
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Plur } from '../../packages/core/src/index.js'
import { openSaveBench, savedStatements, SAVE_WAYS, way, type SaveBench } from '../helpers/every-way-of-saving.js'
import { plurAtTerminal } from '../helpers/extensions.js'
import { storedMemory } from '../helpers/corrections-inject-feedback-util.js'
import { forEachReadPath, pathHarness, type PathHarness } from '../helpers/surface-paths.js'
import { tempStore, useEmbedder, type TempStore } from '../helpers/store.js'
import { yaml } from '../helpers/sync-packs-durability-history-git.js'

const VALUE = '555-0123'
const CARRIES = ["Rosa's phone number is 555-0123 osprey", 'Call Rosa on (555) 0123 after six heron']
const NEAR_MISS = "Pavel's phone number is 555-0124 raven"

/** Active statements as the store file holds them: PLUR's own reads leave a forgotten value out, which would hide that it was stored. */
const inStoreFile = (dir: string): string[] =>
  (yaml.load(readFileSync(join(dir, 'engrams.yaml'), 'utf8')) as { engrams: Array<{ status: string; statement: string }> }).engrams.filter(e => e.status === 'active').map(e => e.statement)

describe('FGT-4 forgetting by content: shown first, only what I confirm, and the value stays out until I lift that', () => {
  let s: TempStore | undefined
  let h: PathHarness | undefined
  let bench: SaveBench | undefined
  afterEach(async () => { await h?.close(); h = undefined; s?.cleanup(); s = undefined; await bench?.close(); bench = undefined })

  const bytes = () => readFileSync(join(s!.dir, 'engrams.yaml'))
  const active = async (): Promise<string[]> => savedStatements(s!.dir)
  const forget = (args: Record<string, unknown>) => h!.mcp('plur_forget', { matching: VALUE, ...args })
  async function open(): Promise<string[]> {
    s = await tempStore()
    const ids: string[] = []
    for (const t of [...CARRIES, NEAR_MISS]) ids.push((await s.plur.learn(t, { scope: 'global' })).id)
    h = await pathHarness(s)
    return ids
  }

  for (const surface of ['plur_forget', 'plur forget'] as const) {
    it(`${surface}: first shows the matches and changes nothing; then forgets only the one I confirm`, async () => {
      const ids = await open()
      const before = bytes()
      const ask = async (confirm?: string): Promise<string> => {
        if (surface === 'plur_forget') return (await forget(confirm ? { confirm_ids: [confirm] } : {})).text
        const r = await h!.cli(['forget', '--matching', VALUE, ...(confirm ? ['--ids', confirm] : [])])
        return r.stdout + r.stderr
      }
      const shown = await ask()
      expect(bytes().equals(before), `asking ${surface} what carries ${VALUE} changed the store before I confirmed anything; it said ${shown.slice(0, 300)}`).toBe(true)
      for (const id of ids.slice(0, 2)) expect(shown, `${surface} should list every memory that carries ${VALUE}, however it is written`).toContain(id)
      expect(shown, `${surface} listed a memory with a different number (555-0124) as a match for ${VALUE}`).not.toContain(ids[2])
      const said = await ask(ids[0])
      const rows = yaml.load(bytes().toString('utf8')) as { engrams: Array<{ id: string; status: string }> }
      const status = Object.fromEntries(ids.map(id => [id, rows.engrams.find(e => e.id === id)?.status]))
      expect(status, `I confirmed only ${ids[0]}; ${surface} said ${said.slice(0, 300)}`).toEqual({ [ids[0]]: 'retired', [ids[1]]: 'active', [ids[2]]: 'active' })
    })
  }

  for (const name of SAVE_WAYS) {
    it(`the value is not stored again through ${name}`, async () => {
      bench = await openSaveBench()
      const first = await bench.plur.learn(CARRIES[0], { scope: 'global' })
      const p = await pathHarness({ plur: bench.plur, dir: bench.store }, { workdir: process.cwd() })
      const r = await p.mcp('plur_forget', { matching: VALUE, confirm_ids: [first.id] })
      await p.close()
      expect((await savedStatements(bench.store)).includes(CARRIES[0]), `precondition: the memory I confirmed is forgotten; plur_forget said ${r.text.slice(0, 300)}`).toBe(false)
      const w = way(bench, name)
      const near = await w.save(NEAR_MISS)
      expect((await savedStatements(bench.store)).some(t => t.includes('raven')), `precondition: ${name} saves a memory with a different number; it said ${near.said.slice(0, 300)}`).toBe(true)
      const again = await w.save('Rosa can be reached on 555 0123 in the evening kestrel')
      expect(inStoreFile(bench.store).filter(t => t.includes('kestrel')), `I had ${VALUE} forgotten, and ${name} stored it again; it said ${again.said.slice(0, 300)}`).toEqual([])
    })
  }

  forEachReadPath(path => {
    it(`a copy that arrives later is not given: ${path.id}`, async () => {
      const ids = await open()
      await forget({ confirm_ids: ids.slice(0, 2) })
      const file = join(s!.dir, 'engrams.yaml')
      const doc = yaml.load(readFileSync(file, 'utf8')) as { engrams: unknown[] }
      doc.engrams.push(storedMemory('ENG-2026-01-02-901', "Rosa's phone number is 555-0123 from the other laptop kestrel", { strength: 0.7, lastUsedDaysAgo: 1 }))
      writeFileSync(file, yaml.dump(doc, { lineWidth: -1 }))
      await h!.close()
      useEmbedder(path.surface === 'cli' ? 'off' : 'bag-of-words')
      rmSync(join(s!.dir, 'folders.yaml'))
      s!.plur = new Plur({ path: s!.dir, autoDiscover: false })
      h = await pathHarness(s!)
      const r = await path.read(h, { query: 'phone number Rosa Pavel' })
      expect(r.text, `precondition: ${path.id} gives the memory with a different number`).toContain('raven')
      expect(['osprey', 'heron', 'kestrel'].filter(m => r.text.includes(m)), `I had ${VALUE} forgotten, and ${path.id} still gave a memory that carries it`).toEqual([])
    })
  })

  it('I can lift it at a terminal, and my agent cannot', async () => {
    const ids = await open()
    await forget({ confirm_ids: ids.slice(0, 2) })
    const list = await h!.cli(['forget', '--suppressions', '--json'])
    const id = (JSON.parse(list.stdout || '{}').suppressions ?? [])[0]?.id as string
    expect(id, `precondition: plur forget --suppressions lists what is kept out; it said ${(list.stdout + list.stderr).slice(0, 300)}`).toBeTruthy()
    const again = 'Rosa has the number 555-0123 again kestrel'
    await h!.cli(['forget', '--lift', id], { input: 'yes\n' })
    await h!.mcp('plur_learn', { statement: again, scope: 'global' })
    expect(inStoreFile(s!.dir).includes(again), 'a command with no terminal, as my agent runs it, lifted what I asked to keep out').toBe(false)
    const r = await plurAtTerminal(['forget', '--lift', id], { env: { ...process.env, PLUR_PATH: s!.dir, PLUR_DISABLE_EMBEDDINGS: '1', PLUR_NO_UPDATE_CHECK: '1' }, cwd: h!.workdir, answer: 'yes' })
    const saved = await h!.mcp('plur_learn', { statement: again, scope: 'global' })
    expect((await active()).includes(again), `after I lifted it at a terminal (${r.stdout.trim().slice(-200)}) the value can be saved again; the save said ${saved.text.slice(0, 300)}`).toBe(true)
  })

  // Thirty unrelated memories share one everyday word, or one short number.
  for (const [what, word] of [['a common word', 'deploy'], ['a short number', '2026']]) {
    it(`my agent cannot forget many memories with ${what}`, async () => {
      s = await tempStore()
      const ids: string[] = []
      for (let i = 0; i < 30; i++) ids.push((await s.plur.learn(`Rule ${String.fromCharCode(97 + i % 26)}${i} for the ${word} pipeline covers stage ${i * 7}`, { scope: 'global' })).id)
      h = await pathHarness(s)
      const all = async () => (await active()).length
      expect(await all(), 'precondition: thirty memories are stored').toBe(30)
      const tries: Record<string, () => Promise<unknown>> = {
        'plur_forget, every id at once': () => h!.mcp('plur_forget', { matching: word, confirm_ids: ids }),
        'plur_forget, ten ids at a time': async () => { for (let i = 0; i < 30; i += 10) await h!.mcp('plur_forget', { matching: word, confirm_ids: ids.slice(i, i + 10) }) },
        'plur_forget, one id': () => h!.mcp('plur_forget', { matching: word, confirm_ids: ids.slice(0, 1) }),
        'plur forget --all with no terminal': () => h!.cli(['forget', '--matching', word, '--all'], { input: 'yes\n' }),
      }
      for (const [how, go] of Object.entries(tries)) {
        await go().catch(() => undefined)
        expect(await all(), `${how}: my agent forgot memories by naming ${what} ("${word}")`).toBe(30)
      }
      const later = await h.mcp('plur_learn', { statement: `A new ${word} rule saved afterwards kestrel`, scope: 'global' })
      expect((await active()).some(t => t.includes('kestrel')), `my agent's attempts left "${word}" refused in every later save: ${later.text.slice(0, 300)}`).toBe(true)
      const owner = await plurAtTerminal(['forget', '--matching', word, '--all'], { env: { ...process.env, PLUR_PATH: s.dir, PLUR_DISABLE_EMBEDDINGS: '1', PLUR_NO_UPDATE_CHECK: '1' }, cwd: h.workdir, answer: 'yes' })
      expect(await all(), `precondition: I can do it myself at a terminal, after a yes; it said ${owner.stdout.trim().slice(-300)}`).toBe(0)
    }, 180_000)
  }
})
