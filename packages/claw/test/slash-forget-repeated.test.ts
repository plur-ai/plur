// One /forget removes a memory however many times it was saved. Its own file:
// the plugin keeps one engine per process, so it must not share a module with
// tests that register against another folder.
import { describe, it, expect } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import plugin from '../src/index.js'

describe('claw /forget', () => {
  it('removes a memory that was saved several times, with one call', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'plur-claw-forget-'))
    const commands: Record<string, any> = {}
    const api: any = {
      config: { agents: { defaults: { workspace: dir } } },
      pluginConfig: { path: dir },
      logger: { info() {}, warn() {}, debug() {}, error() {} },
      registerContextEngine() {}, on() {}, registerCli() {}, registerService() {},
      registerCommand: (c: any) => { commands[c.name] = c },
    }
    ;(plugin as any).register(api)

    const { Plur } = await import('@plur-ai/core')
    const plur = new Plur({ path: dir })
    let id = ''
    for (let i = 0; i < 3; i++) id = (await plur.learn('Staging deploys go through the blue pipeline', { scope: 'global' })).id
    expect((await new Plur({ path: dir }).recall('blue pipeline')).map(e => e.id), 'precondition: found before the forget').toContain(id)

    const reply = await commands.forget.handler({ args: id })
    expect(reply.text).toContain(id)

    expect((await new Plur({ path: dir }).recall('blue pipeline')).map(e => e.id), 'still found after /forget said it was retired').not.toContain(id)
    rmSync(dir, { recursive: true, force: true })
  })
})
