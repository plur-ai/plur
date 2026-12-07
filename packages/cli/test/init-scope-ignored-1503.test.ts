/** `plur init --scope` says when the .plur.yaml it wrote is not used (#1503). Real spawned CLI in a temp HOME. */
import { afterEach, beforeEach, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { runCli } from './helpers/spawn.js'
import { builtCliPath } from './helpers/built-cli.js'
import { isolatedHomeEnv } from './helpers/isolated-env.js'

const CLI = builtCliPath(join(__dirname, '..'))
let home: string, repo: string
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'plur-1503-'))); repo = join(home, 'repo')
  mkdirSync(join(repo, '.git'), { recursive: true }); mkdirSync(join(home, '.plur'))
})
afterEach(() => rmSync(home, { recursive: true, force: true }))
const init = (entry: string) => {
  writeFileSync(join(home, '.plur', 'folders.yaml'), `version: 1\nfolders:\n  - path: ${JSON.stringify(repo)}\n    ${entry}\n`)
  const r = runCli('node', [CLI, 'init', '--scope', 'project:later', '--no-desktop', '--no-prompt', '--no-codex', '--no-cursor', '--no-antigravity', '--no-opencode'],
    { encoding: 'utf-8', env: isolatedHomeEnv(home), cwd: repo, input: '' })
  expect(r.status, r.stderr).toBe(0)
  return r.stdout
}

it('in a folder that is on but not trusted, it names the command that makes the file count', () => {
  const out = init('plur: on')
  expect(out).toContain('not used yet')
  expect(out).toContain(`trust ${repo}`)
  expect(out).not.toContain('be tagged automatically')
}, 60_000)

it('in a trusted folder it says the scope is in use', () => {
  expect(init('trusted: true')).toContain('be tagged automatically')
}, 60_000)
