// An empty PLUR_PATH means "not set": the store is ~/.plur, not the current directory (#1423).
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { plurRoot } from '../src/plur-home.js'
import { remoteHealthPath } from '../src/remote-recall.js'
import { detectPlurStorage } from '../src/storage.js'

const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, PLUR_PATH: process.env.PLUR_PATH }
let home: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'plur-home-'))
  Object.assign(process.env, { HOME: home, USERPROFILE: home, PLUR_PATH: '' })
})
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
  rmSync(home, { recursive: true, force: true })
})

describe('the PLUR home', () => {
  it('is <home>/.plur when PLUR_PATH is empty', () => {
    expect(plurRoot()).toBe(join(home, '.plur'))
    expect(plurRoot('')).toBe(join(home, '.plur'))
    expect(detectPlurStorage().root).toBe(join(home, '.plur'))
    expect(remoteHealthPath()).toBe(join(home, '.plur', 'cache', 'remote-health.json'))
  })
  it('is the given path, else PLUR_PATH', () => {
    process.env.PLUR_PATH = '/from-env'
    expect(plurRoot()).toBe('/from-env')
    expect(plurRoot('/given')).toBe('/given')
  })
})
