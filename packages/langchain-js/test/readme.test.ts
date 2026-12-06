// Every JavaScript block in the README runs, in order, as one program.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import * as plurLangchain from '../src/index.js'
import * as langchain from 'langchain'
import assert from 'node:assert/strict'
import { replies, systems, tempStore } from './fixture.js'

const README = readFileSync(join(import.meta.dirname, '..', 'README.md'), 'utf8')

it('the README examples run', async () => {
  const { plurPath, plur } = tempStore()
  await plur.learn('We deploy with blue-green', { scope: 'project:my-app' })
  process.env.PLUR_PATH = plurPath
  const blocks = [...README.matchAll(/```js\n([\s\S]*?)```/g)].map(m => m[1])
  expect(blocks.length).toBeGreaterThanOrEqual(4)
  // Imports become lookups in the modules above; each block is its own scope.
  const modules: Record<string, object> = { '@plur-ai/langchain': plurLangchain, langchain, 'node:assert/strict': { default: assert, ...assert } }
  const model = replies(...Array(4).fill('ok'))
  try {
    for (const block of blocks) {
      const code = block
        .replace(/^import (\w+) from '(.+)'$/gm, "const $1 = modules['$2'].default")
        .replace(/^import (\{.+\}) from '(.+)'$/gm, "const $1 = modules['$2']")
      const AsyncFunction = (async () => {}).constructor as new (...a: string[]) => (...a: unknown[]) => Promise<void>
      await new AsyncFunction('modules', 'model', 'largeModel', code)(modules, model, replies('ok'))
    }
  } finally {
    delete process.env.PLUR_PATH
  }
  expect(systems(model)[0]).toContain('We deploy with blue-green')
})
