// PLUR_PATH="" resolves to <home>/.plur, not the current directory (#1423):
// the hooks read the folder map from this path.
import { afterEach, expect, it } from 'vitest'
import { join } from 'path'
import { plurRoot } from '../src/lib/folder-gate.js'

const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, PLUR_PATH: process.env.PLUR_PATH }
afterEach(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v } })

it('the hooks read the folder map from the home when PLUR_PATH or --path is empty', () => {
  Object.assign(process.env, { HOME: '/somewhere/me', USERPROFILE: '/somewhere/me', PLUR_PATH: '' })
  expect(plurRoot()).toBe(join('/somewhere/me', '.plur'))
  expect(plurRoot({ path: '' })).toBe(join('/somewhere/me', '.plur'))
})
