/** Registering a server store again with `readonly` makes the existing entry read-only, and says so (#1289). */
import { afterEach, beforeEach, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import yaml from 'js-yaml'
import { Plur } from '../src/index.js'

const url = 'https://plur.example.com', scope = 'group:a/b'
let root: string
const write = (stores: object[]) => writeFileSync(join(root, 'config.yaml'), yaml.dump({ index: false, stores }))
const entry = () => (yaml.load(readFileSync(join(root, 'config.yaml'), 'utf8')) as any).stores[0]
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'plur-readonly-')) })
afterEach(() => rmSync(root, { recursive: true, force: true }))

it('is applied, with or without a new key; leaving it out changes nothing', () => {
  write([{ url, token: 't', scope }])
  const plur = new Plur({ path: root, autoDiscover: false })
  expect(plur.addStore('', scope, { url, token: 't' }).status).toBe('already_registered')
  expect(plur.addStore('', scope, { url, token: 't', readonly: true }).status).toBe('updated')
  expect(entry()).toMatchObject({ readonly: true, token: 't' })
  expect(plur.addStore('', scope, { url, token: 't', readonly: true }).status).toBe('already_registered')
  expect(plur.addStore('', scope, { url, token: 't' }).status).toBe('already_registered')
  expect(entry().readonly).toBe(true)
  write([{ url, token: 't', scope }])
  expect(plur.addStore('', scope, { url, token: 'new', readonly: true }).status).toBe('token_rotated')
  expect(entry()).toMatchObject({ readonly: true, token: 'new' })
})

it('one scope of a server entry cannot be made read-only on its own: refused, nothing changed', () => {
  write([{ url, token: 't', scope: 'user:a:me', scopes: ['user:a:me', scope], enterprise: {} }])
  const before = readFileSync(join(root, 'config.yaml'), 'utf8')
  const plur = new Plur({ path: root, autoDiscover: false })
  expect(() => plur.addStore('', scope, { url, token: 'new', readonly: true })).toThrow(/server entry/)
  expect(readFileSync(join(root, 'config.yaml'), 'utf8')).toBe(before)
})
