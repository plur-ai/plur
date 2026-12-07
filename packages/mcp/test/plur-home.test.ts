// PLUR_PATH="" resolves to <home>/.plur, not the current directory (#1423).
import { afterEach, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { spawnSync } from 'child_process'

const base = mkdtempSync(join(tmpdir(), 'plur-home-mcp-'))
afterEach(() => rmSync(base, { recursive: true, force: true }))

it('plur-mcp packs list with PLUR_PATH="" uses the home, not the current directory', () => {
  const home = join(base, 'home'), cwd = join(base, 'cwd')
  mkdirSync(home, { recursive: true }); mkdirSync(cwd)
  const r = spawnSync(process.execPath, [join(__dirname, '..', 'dist', 'index.js'), 'packs', 'list'], {
    cwd, env: { ...process.env, HOME: home, USERPROFILE: home, PLUR_PATH: '', PLUR_DISABLE_EMBEDDINGS: '1' }, input: '', encoding: 'utf8', timeout: 60_000,
  })
  expect(r.status, r.stderr).toBe(0)
  expect(existsSync(join(home, '.plur'))).toBe(true)
  expect(readdirSync(cwd)).toEqual([])
}, 90_000)
