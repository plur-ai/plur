/** `before_prompt_build` gives an agent its own memories, not another agent's, as assemble() does. */
import { afterAll, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Plur } from '@plur-ai/core'
import plugin from '../src/index.js'

const dir = mkdtempSync(join(tmpdir(), 'plur-claw-requester-'))
afterAll(() => { rmSync(dir, { recursive: true, force: true }) })

it('the session\'s agent decides', async () => {
  writeFileSync(join(dir, 'config.yaml'), 'embeddings:\n  enabled: false\nindex: false\n')
  const seed = new Plur({ path: dir })
  await seed.learn('HELPERMARK the quartz exporter retries ledger uploads', { scope: 'agent:helper' })
  await seed.learn('MAINMARK the quartz exporter batches ledger uploads', { scope: 'agent:main' })
  const handlers: Record<string, Array<(e: any, c: any) => any>> = {}
  plugin.register({
    pluginConfig: { path: dir }, config: { agents: { defaults: { workspace: join(dir, 'ws') } } },
    logger: { info() {}, warn() {}, debug() {}, error() {} }, registerContextEngine() {}, registerCommand() {}, registerCli() {}, registerService() {},
    on: (event: string, h: (e: any, c: any) => any) => { (handlers[event] ??= []).push(h) },
  } as any)
  const [out] = await Promise.all(handlers.before_prompt_build.map(h => h({ prompt: 'quartz exporter ledger uploads' }, { sessionKey: 'agent:main:chat' })))
  expect(out?.prependContext).toContain('MAINMARK')
  expect(out?.prependContext).not.toContain('HELPERMARK')
})
