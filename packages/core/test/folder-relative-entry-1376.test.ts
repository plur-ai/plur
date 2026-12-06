/** A relative folder entry grants nothing: what it would cover depends on where the process runs (#1376). */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { folderEntryIsRelative, removeFolderEntry, resolveFolderPolicy, setFolderEntry } from '../src/folders.js'
import { isDirectoryTrusted } from '../src/trust.js'

let home: string, root: string, a: string
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'plur-1376-')))
  root = join(home, '.plur'); a = join(home, 'a')
  mkdirSync(root); mkdirSync(join(a, 'proj', 'x'), { recursive: true }); mkdirSync(join(home, 'b', 'proj', 'x'), { recursive: true })
})
afterEach(() => { vi.restoreAllMocks(); rmSync(home, { recursive: true, force: true }) })
const at = (dir: string) => vi.spyOn(process, 'cwd').mockReturnValue(dir)
const map = (entry: string) => writeFileSync(join(root, 'folders.yaml'), `version: 1\nfolders:\n  - ${entry}\n`)

it.each(['proj/**', './proj', 'proj'])('a stored relative grant (%s) applies from no working folder', path => {
  map(`path: ${JSON.stringify(path)}\n    trusted: true\n    scope: project:x`)
  for (const cwd of [a, join(home, 'b')]) {
    at(cwd)
    expect(isDirectoryTrusted(join(cwd, 'proj', 'x'), root)).toBe(false)
    expect(resolveFolderPolicy(join(cwd, 'proj', 'x'), { root, home })).toMatchObject({ mode: 'ask', source: 'default' })
  }
})

it.each(['off', 'remote-only'])('a stored relative %s still restricts, as before', mode => {
  map(`path: "proj/**"\n    plur: ${mode}\n    trusted: true`)
  writeFileSync(join(a, 'proj', '.plur.yaml'), '')
  at(a)
  expect(resolveFolderPolicy(join(a, 'proj', 'x'), { root, home }).mode).toBe(mode)
  expect(isDirectoryTrusted(join(a, 'proj', 'x'), root)).toBe(false)
})

it('a relative pattern is stored from the folder it was typed in, and removed the same way', () => {
  at(a)
  expect(setFolderEntry(root, 'proj/**', { trusted: true }, { configuredScopes: [], home }).path).toBe(join(a, 'proj') + '/**')
  expect(isDirectoryTrusted(join(a, 'proj', 'x'), root)).toBe(true)
  at(join(home, 'b'))
  expect(isDirectoryTrusted(join(home, 'b', 'proj', 'x'), root)).toBe(false)
  expect(isDirectoryTrusted(join(a, 'proj', 'x'), root)).toBe(true)
  at(a)
  expect(removeFolderEntry(root, 'proj/**', home)).toBe(true)
})

it('patterns that do not depend on the working folder are stored as typed, and an old relative one can be removed', () => {
  for (const p of ['~/work/**', '**', join(a, '*')]) expect(setFolderEntry(root, p, { mode: 'ask' }, { configuredScopes: [], home }).path).toBe(p)
  map('path: "proj/**"\n    trusted: true')
  expect(removeFolderEntry(root, 'proj/**', home)).toBe(true)
  expect(['proj/**', 'proj', './x'].every(p => folderEntryIsRelative({ path: p }))).toBe(true)
  expect(['~/x', '~', '**', '/x', '/x/*'].some(p => folderEntryIsRelative({ path: p }))).toBe(false)
})
