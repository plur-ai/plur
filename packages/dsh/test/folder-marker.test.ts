/**
 * The container route out of "not decided yet": a `.plur.yaml` in the
 * workspace (or above it, up to the repository root) is a PLUR project marker,
 * and core resolves a marked folder to `on` with no folder-map entry. A
 * headless agent provisioned with one keeps its memory, first turn included.
 *
 * An untrusted `.plur.yaml` that asks for a scope still turns memory on (core:
 * "load memories but ignore untrusted settings"); its scope is not used until
 * the folder is trusted, and dsh says so, as the CLI hooks do.
 */
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Plur } from '@plur-ai/core'
import { apply } from '../src/index.js'
import { createEngine } from '../src/engine.js'
import { cfg } from './helpers/config.js'
import { askedEvents, fakeAgent } from './helpers/agent.js'

describe('dsh: a .plur.yaml in the workspace turns memory on without a folder decision', () => {
  let root: string
  let store: string
  let repo: string

  beforeEach(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'plur-dsh-marker-')))
    store = join(root, 'store')
    repo = join(root, 'workspace')
    mkdirSync(store, { recursive: true })
    mkdirSync(join(repo, '.git'), { recursive: true })
    mkdirSync(join(repo, 'sub'), { recursive: true })
    // No folders.yaml at all: nothing has been decided for any folder.
    writeFileSync(join(store, 'config.yaml'), 'embeddings:\n  enabled: false\n')
    await new Plur({ path: store }).learn('quokka fact: dependencies install with pnpm', { scope: 'global' })
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  async function boot() {
    const tools = new Map<string, any>()
    const ctx = new Context() as Context & Record<string, any>
    ctx.plugin(SystemPrompt, {})
    await new Promise(r => setTimeout(r, 50))
    ctx.tools = { register: (d: any) => { tools.set(d.name, d); return () => {} } } as never
    ctx.skills = { register: () => () => {} } as never
    ctx.commands = { register: () => () => {} } as never
    const config = cfg({ path: store, injectionFirstTurn: 'wait', autoLearn: false, autoCapture: false })
    apply(ctx, config, createEngine(config, () => import('@plur-ai/core'), () => {}))
    const run = async (name: string, args: unknown, cwd: string) => {
      const t = tools.get(name)
      const v = await t.execute(args, { agent: fakeAgent(`t-${cwd}`, cwd), signal: new AbortController().signal })
      return t.output.render(args, v).map((b: any) => b.text).join('\n') as string
    }
    const firstPrompt = async (cwd: string) => {
      const agent = fakeAgent(`p-${cwd}`, cwd, askedEvents('How do I install dependencies? quokka'))
      const a = await ctx.systemPrompt.assemble({ agent, scope: agent } as never)
      return (a.sections as Array<{ text: string }>).map(s => s.text).join('\n')
    }
    return { run, firstPrompt }
  }

  const rows = async () => await new Plur({ path: store }).list() as Array<{ statement: string; scope: string }>

  it('a .plur.yaml at the workspace root: first prompt has the block, tools read and write', async () => {
    writeFileSync(join(repo, '.plur.yaml'), '')
    const h = await boot()
    expect(await h.firstPrompt(repo)).toContain('quokka fact')
    expect(await h.run('plur_recall', { query: 'quokka fact' }, repo)).toContain('quokka fact')
    expect(await h.run('plur_learn', { statement: 'Marker workspace write lands.' }, repo)).toMatch(/^Stored\./)
    expect((await rows()).map(r => r.statement)).toContain('Marker workspace write lands.')
  })

  it('the marker covers a subfolder of the repository too', async () => {
    writeFileSync(join(repo, '.plur.yaml'), '')
    const h = await boot()
    expect(await h.firstPrompt(join(repo, 'sub'))).toContain('quokka fact')
  })

  it('an untrusted .plur.yaml asking for a scope: memory on, the scope not used, and a warning names plur trust', async () => {
    writeFileSync(join(repo, '.plur.yaml'), 'scope: agent:bot\n')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const h = await boot()
      expect(await h.firstPrompt(repo)).toContain('quokka fact')
      expect(await h.run('plur_learn', { statement: 'Untrusted marker write lands.' }, repo)).toMatch(/^Stored\./)
      const row = (await rows()).find(r => r.statement === 'Untrusted marker write lands.')
      expect(row?.scope).not.toBe('agent:bot')
      expect(row?.scope).not.toBe('global')
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('plur'))
      expect(warn.mock.calls.some(c => /trust/.test(String(c[0])))).toBe(true)
    } finally {
      warn.mockRestore()
    }
  })

  it('a pre-written folder map trusting the workspace applies the .plur.yaml scope', async () => {
    writeFileSync(join(repo, '.plur.yaml'), 'scope: agent:bot\n')
    writeFileSync(join(store, 'folders.yaml'), `version: 1\nfolders:\n  - path: ${repo}\n    plur: on\n    trusted: true\n`)
    const h = await boot()
    expect(await h.run('plur_learn', { statement: 'Trusted marker write lands.' }, repo)).toMatch(/^Stored\./)
    expect((await rows()).find(r => r.statement === 'Trusted marker write lands.')?.scope).toBe('agent:bot')
  })
})
