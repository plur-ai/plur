// Every JavaScript block in the README runs, in order.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import * as mastraAgent from '@mastra/core/agent'
import * as ai from 'ai'
import { expect, it, onTestFinished } from 'vitest'
import * as plurAiSdk from '../src/index.js'
import * as plurMastra from '../src/mastra.js'
import { scripted, systems } from './model.js'
import { tempStore } from './store.js'

const README = readFileSync(join(import.meta.dirname, '..', 'README.md'), 'utf8')

it('the README examples run, and their memories reach the model', async () => {
  const { plurPath, plur } = tempStore()
  await plur.learn('We deploy with blue-green', { scope: 'project:my-app' })
  process.env.PLUR_PATH = plurPath
  onTestFinished(() => { delete process.env.PLUR_PATH })
  const blocks = [...README.matchAll(/```js\n([\s\S]*?)```/g)].map(m => m[1])
  expect(blocks).toHaveLength(2)
  // Imports become lookups in the modules above; each block is its own scope.
  const modules = { ai, '@mastra/core/agent': mastraAgent, '@plur-ai/ai-sdk': plurAiSdk, '@plur-ai/ai-sdk/mastra': plurMastra }
  const AsyncFunction = (async () => {}).constructor as new (...a: string[]) => (...a: unknown[]) => Promise<void>
  for (const block of blocks) {
    const model = scripted('ok')
    await new AsyncFunction('modules', 'model', block.replace(/^import (\{.+\}) from '(.+)'$/gm, "const $1 = modules['$2']"))(modules, model)
    expect(systems(model)[0]).toContain('We deploy with blue-green')
  }
})
