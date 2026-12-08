/** A store an older sync left with conflict markers is repaired by the next sync: `Plur.sync()` reads it only after that. */
import { execFileSync } from 'child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { Plur } from '../src/index.js'
import { isolateGitConfig } from './helpers/git-isolation.js'

isolateGitConfig({ defaultBranch: 'main' })
let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'plur-repair-first-')) })
afterEach(() => rmSync(dir, { recursive: true, force: true }))
const git = (at: string, ...args: string[]) => execFileSync('git', ['-C', at, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })

it('a pull stopped in a conflict', async () => {
  const bare = join(dir, 'r.git'), a = join(dir, 'a'), b = join(dir, 'b')
  execFileSync('git', ['init', '-q', '--bare', bare])
  const pa = new Plur({ path: a, autoDiscover: false })
  const s = await pa.learn('The shared fact', { scope: 'global' })
  await pa.sync(bare)
  execFileSync('git', ['clone', '-q', bare, b])
  await pa.updateEngram({ ...(await pa.getById(s.id))!, statement: 'The shared fact, edited on A' }); await pa.sync(); pa.close()
  const file = join(b, 'engrams.yaml')
  writeFileSync(file, readFileSync(file, 'utf8').replace('The shared fact', 'The shared fact, edited on B'))
  git(b, 'commit', '-qam', 'plur sync')
  expect(() => git(b, 'pull', '-q', '--rebase')).toThrow()
  expect(readFileSync(file, 'utf8')).toContain('<<<<<<<')
  const pb = new Plur({ path: b, autoDiscover: false })
  await pb.sync()
  expect(existsSync(join(b, '.git', 'rebase-merge'))).toBe(false)
  expect((await pb.list()).map(e => e.statement)).toEqual([expect.stringMatching(/^The shared fact, edited on [AB]$/)])
  pb.close()
}, 60_000)
