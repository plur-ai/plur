// `claw learn` with an empty PLUR_PATH saves in ~/.plur, not in the current directory (#1423).
import { afterEach, expect, it } from 'vitest'
import { existsSync, mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { runLearn } from '../src/cli.js'

const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, PLUR_PATH: process.env.PLUR_PATH }
const cwd = process.cwd()
const dirs: string[] = []
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'claw-home-')); dirs.push(d); return d }
afterEach(() => {
  process.chdir(cwd)
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

it('claw learn with PLUR_PATH="" saves under the home', async () => {
  const home = tmp(), elsewhere = tmp()
  Object.assign(process.env, { HOME: home, USERPROFILE: home, PLUR_PATH: '' })
  process.chdir(elsewhere)
  expect(await runLearn(['The deploy needs a tag'], { out: () => {}, err: () => {} })).toBe(0)
  expect(existsSync(join(home, '.plur', 'engrams.yaml'))).toBe(true)
  expect(existsSync(join(elsewhere, 'engrams.yaml'))).toBe(false)
})
