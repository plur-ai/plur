/**
 * #2001 — OpenClaw `before_prompt_build`: pins with EVERY block.
 *
 * OpenClaw does not keep what this hook returns. `prependContext` is applied
 * by a temporary model-prompt transform on the active user turn only; the
 * transcript keeps the user's own text, and the hidden runtime-context
 * message is removed after the prompt (openclaw dist: installModelPromptTransform,
 * installRuntimeContextMessageForPrompt; docs/concepts/agent-loop.md calls
 * prependContext "per-turn dynamic text"). The previous turn's copy of the
 * pins is gone, so each turn's block must carry them.
 */
import { describe, it, expect, afterAll, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Plur } from '@plur-ai/core'
import plugin from '../src/index.js'

const dir = mkdtempSync(join(tmpdir(), 'plur-claw-bpb-2001-'))
afterAll(() => { rmSync(dir, { recursive: true, force: true }) })

describe('OpenClaw before_prompt_build: pins in every block (#2001)', () => {
  it('every turn offers the pins and its block carries them', async () => {
    writeFileSync(join(dir, 'config.yaml'), 'embeddings:\n  enabled: false\nindex: false\n')
    const seed = new Plur({ path: dir })
    const pinId = (await seed.learn('PINMARK always answer in plain language', { scope: 'global', type: 'behavioral', pinned: true } as never)).id
    await seed.learn('The zephyr-quartz exporter retries failed ledger uploads three times', { scope: 'global', type: 'behavioral' })

    const spy = vi.spyOn(Plur.prototype, 'inject')
    const handlers: Record<string, Array<(e: any, c: any) => any>> = {}
    const api = {
      pluginConfig: { path: dir },
      config: { agents: { defaults: { workspace: join(dir, 'ws') } } },
      logger: { info: () => {}, warn: () => {}, debug: () => {}, error: () => {} },
      registerContextEngine: () => {},
      on: (event: string, h: (e: any, c: any) => any) => { (handlers[event] ??= []).push(h) },
      registerCommand: () => {}, registerCli: () => {}, registerService: () => {},
    }
    plugin.register(api as any)
    for (const prompt of ['zephyr-quartz exporter ledger uploads', 'zephyr-quartz exporter retries again']) {
      const [out] = await Promise.all((handlers.before_prompt_build ?? []).map(h => h({ prompt }, {})))
      expect(String(out?.prependContext ?? '')).toContain(pinId)
    }
    const calls = spy.mock.calls.filter(c => typeof c[0] === 'string' && c[0].startsWith('zephyr-quartz'))
    expect(calls).toHaveLength(2)
    for (const c of calls) expect(c[1]).toMatchObject({ include_pinned: true })
    spy.mockRestore()
  })
})
