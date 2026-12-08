/** `plur ingest --session` saves facts about the user through PLUR_LLM_CMD, only with `user_facts: true` (#2022). */
import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Plur } from '@plur-ai/core'
import { builtCliPath } from './helpers/built-cli.js'
import { runCli } from './helpers/spawn.js'

const CLI = builtCliPath(join(__dirname, '..'))
const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })
const talk = JSON.stringify([{ role: 'user', content: 'My commute is 40 minutes' }, { role: 'assistant', content: 'ASSISTANTTEXT' }])

function ingest(config: string, extra: string[] = [], withModel = true) {
  const dir = mkdtempSync(join(tmpdir(), 'plur-ingest-facts-')); dirs.push(dir)
  const store = join(dir, '.plur')
  const plur = new Plur({ path: store, autoDiscover: false })
  writeFileSync(join(store, 'config.yaml'), `embeddings:\n  enabled: false\nindex: false\n${config}`)
  const seen = join(dir, 'prompt.txt')
  const model = join(dir, 'model.cjs')
  writeFileSync(model, `const p = require('fs').readFileSync(0, 'utf8'); require('fs').writeFileSync(${JSON.stringify(seen)}, p); console.log('["The user commutes 40 minutes"]')`)
  const r = runCli('node', [CLI, 'ingest', '--session', 'chat-7', '--json', ...extra], {
    input: talk, encoding: 'utf-8', timeout: 30_000, cwd: dir,
    env: { ...process.env, HOME: dir, USERPROFILE: dir, PLUR_PATH: store, PLUR_LLM_CMD: withModel ? `node "${model}"` : '' },
  })
  return { r, plur, asked: existsSync(seen) ? readFileSync(seen, 'utf8') : null }
}

describe('plur ingest --session', () => {
  it('turned on: the model sees the user\'s messages and each fact names the conversation', async () => {
    const { r, plur, asked } = ingest('user_facts: true\n')
    expect(r.status, r.stderr).toBe(0)
    expect(asked).toContain('My commute is 40 minutes')
    expect(asked).not.toContain('ASSISTANTTEXT')
    expect(await plur.list()).toMatchObject([{ statement: 'The user commutes 40 minutes', source: 'session:chat-7', tags: ['user-fact'] }])
  }, 40_000)

  it('turned off, or with no model: nothing is asked or saved, and it says what to set', async () => {
    const off = ingest('')
    expect(off.r.status).toBe(1)
    expect(off.r.stderr).toContain('user_facts: true')
    expect(off.asked).toBeNull()
    expect(await off.plur.list()).toEqual([])
    const noModel = ingest('user_facts: true\n', [], false)
    expect(noModel.r.status).toBe(1)
    expect(noModel.r.stderr).toContain('PLUR_LLM_CMD')
  }, 60_000)

  it('--extract-only shows the facts and saves none', async () => {
    const { r, plur } = ingest('user_facts: true\n', ['--extract-only'])
    expect(JSON.parse(r.stdout)).toMatchObject({ facts: [{ statement: 'The user commutes 40 minutes' }], saved: false })
    expect(await plur.list()).toEqual([])
  }, 40_000)
})
