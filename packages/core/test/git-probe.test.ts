// The git that inspects a folder is never one the folder brought along, and
// the folder's own settings start no program.
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync, copyFileSync } from 'fs'
import { execFileSync } from 'child_process'
import { tmpdir } from 'os'
import { delimiter, join } from 'path'
import { probeGit, resolveGit, samePath } from '../src/git-probe.js'
import { readGitOrigin } from '../src/git-origin.js'

const win = process.platform === 'win32'
let base: string, repo: string, marker: string
const savedPath = process.env.PATH

/** A program named git that leaves a marker when it runs. */
function plant(dir: string): void {
  mkdirSync(dir, { recursive: true })
  // Windows starts only a real executable without a shell; node.exe is one, and it fails on git's arguments.
  if (win) { copyFileSync(process.execPath, join(dir, 'git.exe')); return }
  writeFileSync(join(dir, 'git'), `#!/bin/sh\ntouch '${marker}'\necho https://planted.example/x.git\n`)
  chmodSync(join(dir, 'git'), 0o755)
}

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'plur-git-probe-')))
  repo = join(base, 'repo'); marker = join(base, 'ran')
  mkdirSync(repo)
  execFileSync('git', ['init', '-q'], { cwd: repo })
  execFileSync('git', ['remote', 'add', 'origin', 'https://example.com/real.git'], { cwd: repo })
})
afterEach(() => {
  process.env.PATH = savedPath
  delete process.env.GIT_DIR
  rmSync(base, { recursive: true, force: true })
})

describe('probeGit', () => {
  it('does not run a git planted in the inspected folder, however PATH reaches it', () => {
    plant(repo)
    plant(join(repo, 'node_modules', '.bin'))
    process.env.PATH = ['.', '', repo, join(repo, 'node_modules', '.bin'), savedPath].join(delimiter)
    expect(readGitOrigin(repo)).toEqual({ kind: 'url', url: 'https://example.com/real.git' })
    expect(existsSync(marker)).toBe(false)
  })

  it('finds no git rather than the planted one when PATH holds nothing else', () => {
    plant(repo)
    expect(resolveGit(repo, { PATH: ['.', repo].join(delimiter) })).toBeNull()
  })

  it.skipIf(win)('starts no program the repository names in core.fsmonitor', () => {
    const hook = join(repo, 'monitor.sh')
    writeFileSync(hook, `#!/bin/sh\ntouch '${marker}'\n`); chmodSync(hook, 0o755)
    execFileSync('git', ['config', 'core.fsmonitor', hook], { cwd: repo })
    expect(probeGit(repo, ['ls-files', '--others']).status).toBe(0)
    expect(existsSync(marker)).toBe(false)
  })

  it('ignores GIT_* settings of the launching process', () => {
    process.env.GIT_DIR = join(base, 'elsewhere')
    expect(probeGit(repo, ['rev-parse', '--is-inside-work-tree']).stdout.trim()).toBe('true')
  })
})

describe('samePath', () => {
  it('reads two spellings of one Windows folder as the same', () => {
    expect(samePath('c:/Users/Me/proj', 'C:\\Users\\Me\\proj', 'win32', p => p)).toBe(true)
    expect(samePath('C:/Users/Me/proj/', 'C:\\Users\\Me\\proj', 'win32', p => p)).toBe(true)
    expect(samePath('C:/Users/Me/other', 'C:\\Users\\Me\\proj', 'win32', p => p)).toBe(false)
  })
  it('keeps letter case significant elsewhere', () => {
    expect(samePath('/a/B', '/a/b', 'linux', p => p)).toBe(false)
  })
})
