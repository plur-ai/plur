/**
 * Security audit 2026-12-03: an undecided folder ("ask") must stay off.
 *
 * `ask` is the folder map's answer for a folder with no entry and no project
 * marker, and for an explicit `plur folders set <folder> --ask`. The MCP
 * server, the editor hooks and the opencode plugin read and write nothing
 * there until the user decides. The dsh plugin treated `ask` like `on`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Plur } from '@plur-ai/core'
import { apply } from '../src/index.js'
import { createEngine } from '../src/engine.js'
import { cfg } from './helpers/config.js'
import { askedEvents } from './helpers/agent.js'

function makeCtx() {
  const listeners = new Map<string, Function[]>()
  const sections: any[] = []
  const tools: any[] = []
  const ctx: any = {
    on: (event: string, fn: Function) => { listeners.set(event, [...(listeners.get(event) ?? []), fn]); return () => {} },
    systemPrompt: { section: (s: any) => { sections.push(s); return () => {} } },
    tools: { register: (d: any) => { tools.push(d); return () => {} } },
    logger: { warn: vi.fn(), info: vi.fn() },
    effect: () => () => {},
    inject: () => ({ then: (r: any) => r(undefined) }),
  }
  const fire = (event: string, ...args: any[]) => Promise.all((listeners.get(event) ?? []).map(fn => fn(...args)))
  return { ctx, sections, tools, fire }
}

const settle = (ms = 300) => new Promise(r => setTimeout(r, ms))

describe('dsh: an undecided folder stays off until the user decides', () => {
  let root: string
  let store: string
  let askDir: string
  let unmappedDir: string

  beforeEach(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'plur-dsh-ask-')))
    store = join(root, 'store')
    askDir = join(root, 'w', 'askdir')
    unmappedDir = join(root, 'w', 'unmapped')
    for (const d of [store, askDir, unmappedDir]) mkdirSync(d, { recursive: true })
    writeFileSync(join(store, 'config.yaml'), 'embeddings:\n  enabled: false\n')
    writeFileSync(join(store, 'folders.yaml'), [
      'version: 1',
      'folders:',
      `  - path: ${askDir}`,
      '    plur: ask',
      '',
    ].join('\n'))
    await new Plur({ path: store }).learn('quokka personal fact: the deploy key lives in the vault', { scope: 'global' })
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  const statements = async () =>
    (await new Plur({ path: store }).list() as Array<{ statement: string }>).map(e => e.statement)

  function mount() {
    const h = makeCtx()
    apply(h.ctx, cfg({ path: store }), createEngine(cfg({ path: store }), () => import('@plur-ai/core'), () => {}))
    const run = async (name: string, args: unknown, cwd: string) => {
      const t = h.tools.find(x => x.name === name)
      const agent = { id: `a-${cwd}`, session: { header: { cwd } } }
      const v = await t.execute(args, { agent, signal: new AbortController().signal })
      return t.output.render(args, v).map((b: any) => b.text).join('\n') as string
    }
    const inject = async (cwd: string) => {
      const agent = { id: `inj-${cwd}`, session: { events: askedEvents('quokka personal fact deploy key'), header: { cwd } } }
      await h.fire('agent/pre-step', { agent, turn: 1, step: 1, signal: new AbortController().signal },
        async () => ({ kind: 'enter', messages: [] }))
      await settle()
      return h.sections[0].text({ agent }) as string
    }
    return { ...h, run, inject }
  }

  for (const which of ['explicit ask entry', 'unmapped folder'] as const) {
    const dir = () => (which === 'explicit ask entry' ? askDir : unmappedDir)

    it(`${which}: tools read and write nothing and say how to decide`, async () => {
      const h = mount()
      const learned = await h.run('plur_learn', { statement: 'ASK tool write should not land' }, dir())
      expect(learned).toMatch(/no decision/i)
      expect(learned).toContain('folders set')
      expect(await statements()).not.toContain('ASK tool write should not land')
      const recalled = await h.run('plur_recall', { query: 'quokka personal fact' }, dir())
      expect(recalled).not.toContain('quokka')
      expect(recalled).toMatch(/no decision/i)
    })

    it(`${which}: no memories injected, no auto-learn, no capture`, async () => {
      const h = mount()
      const block = await h.inject(dir())
      expect(block).not.toContain('quokka')
      await h.fire('session/event', { id: `s-ask-${which}`, header: { cwd: dir() } }, {
        type: 'user/message',
        data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'No, use pnpm not npm in this repo.' }] },
      })
      await settle()
      expect((await statements()).some(s => /pnpm/.test(s))).toBe(false)
    })
  }

  it('the prompt tells the model memory is undecided here and names the terminal command', async () => {
    const h = mount()
    const block = await h.inject(askDir)
    expect(block).toMatch(/no memory decision/i)
    expect(block).toContain('folders set')
    expect(block).toContain('--on')
  })

  it('once the user decides on, memory works in that folder', async () => {
    const h = mount()
    expect(await h.run('plur_recall', { query: 'quokka personal fact' }, askDir)).not.toContain('quokka')
    writeFileSync(join(store, 'folders.yaml'), ['version: 1', 'folders:', `  - path: ${askDir}`, '    plur: on', ''].join('\n'))
    expect(await h.run('plur_recall', { query: 'quokka personal fact' }, askDir)).toContain('quokka')
  })
})
