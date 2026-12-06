/**
 * Where `plur init` writes when nobody asked for a place (#1796, #1501.2):
 * nothing for a Claude Code that is not there, instruction sections in the
 * tool's own user folder, and a repository only with `--project`. Plus two
 * failures that now say what happened (#1503.2, #1503.3).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { delimiter, dirname, join } from 'path'
import { tmpdir } from 'os'
import { runCli } from './helpers/spawn.js'
import { builtCliPath } from './helpers/built-cli.js'
import { isolatedHomeEnv } from './helpers/isolated-env.js'

const CLI = builtCliPath(join(__dirname, '..'))
let root: string, home: string, repo: string
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'plur-place-')))
  home = join(root, 'home'); repo = join(home, 'code', 'repo')
  mkdirSync(join(repo, '.git'), { recursive: true })
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

/** PATH without any folder that holds a real `claude` or `codex`. */
const bare = (process.env.PATH ?? '').split(delimiter).filter(d => !['claude', 'codex', 'claude.cmd', 'codex.cmd'].some(b => existsSync(join(d, b)))).join(delimiter)
const init = (cwd: string, args: string[] = [], path = bare) => {
  const r = runCli(process.execPath, [CLI, 'init', '--no-prompt', ...args],
    { encoding: 'utf8', input: '', cwd, env: { ...isolatedHomeEnv(home), PATH: path, PLUR_DISABLE_EMBEDDINGS: '1' } })
  return { out: `${r.stdout}${r.stderr}`, status: r.status }
}
const section = (file: string) => existsSync(file) && readFileSync(file, 'utf8').includes('## PLUR Memory')

describe('Claude Code that is not installed is not configured (#1796)', () => {
  it('no claude program and no ~/.claude: nothing of Claude Code is written', () => {
    const r = init(home)
    expect(r.status).toBe(0)
    expect(readdirSync(home).filter(n => n.startsWith('.claude') || n === 'CLAUDE.md')).toEqual([])
    expect(r.out).toContain('Claude Code: skipped (not found')
    expect(existsSync(join(home, '.plur', 'bin'))).toBe(true)
  })

  it('--no-claude skips it even when it is installed', () => {
    mkdirSync(join(home, '.claude'))
    expect(init(home, ['--no-claude']).status).toBe(0)
    expect(readdirSync(join(home, '.claude'))).toEqual([])
    expect(existsSync(join(home, '.claude.json'))).toBe(false)
  })

  it.each([['--claude'], ['--global']])('%s asks for it', (flag) => {
    init(home, [flag])
    expect(existsSync(join(home, '.claude', 'settings.json'))).toBe(true)
  })

  it.skipIf(process.platform === 'win32')('a claude program on PATH is enough', () => {
    const bin = join(root, 'bin'); mkdirSync(bin)
    writeFileSync(join(bin, 'claude'), '#!/bin/sh\necho "2.1.200 (Claude Code)"\n', { mode: 0o755 })
    init(home, [], `${bin}${delimiter}${dirname(process.execPath)}${delimiter}${bare}`)
    expect(existsSync(join(home, '.claude', 'settings.json'))).toBe(true)
  })
})

describe('instruction sections go to the user folder, a repository only with --project (#1501)', () => {
  beforeEach(() => {
    mkdirSync(join(home, '.claude'))
    mkdirSync(join(home, '.codex'))
    writeFileSync(join(home, '.codex', 'config.toml'), '[mcp_servers.plur]\ncommand = "npx"\nargs = ["-y", "@plur-ai/mcp@0.19.4"]\n')
  })

  it('run in a repository, it writes nothing into the repository', () => {
    writeFileSync(join(repo, 'CLAUDE.md'), '# Mine\n')
    init(repo, ['--antigravity'])
    expect(readdirSync(repo).sort()).toEqual(['.git', 'CLAUDE.md'])
    expect(readFileSync(join(repo, 'CLAUDE.md'), 'utf8')).toBe('# Mine\n')
    expect(section(join(home, '.claude', 'CLAUDE.md'))).toBe(true)
    expect(section(join(home, '.codex', 'AGENTS.md'))).toBe(true)
    expect(existsSync(join(home, 'CLAUDE.md'))).toBe(false)
  })

  it('--project writes both into the repository', () => {
    init(repo, ['--project'])
    expect(section(join(repo, 'CLAUDE.md'))).toBe(true)
    expect(section(join(repo, 'AGENTS.md'))).toBe(true)
    expect(existsSync(join(home, '.claude', 'CLAUDE.md'))).toBe(false)
  })

  it.skipIf(process.platform === 'win32').each([['CLAUDE.md'], ['AGENTS.md']])('--project does not write through a %s that links out of the repository', (name) => {
    const outside = join(home, '.gitconfig')
    writeFileSync(outside, '[user]\n\tname = Dummy\n')
    symlinkSync(outside, join(repo, name))
    expect(init(repo, ['--project']).out).toContain(`not written to ${join(repo, name)}`)
    expect(readFileSync(outside, 'utf8')).toBe('[user]\n\tname = Dummy\n')
  })

  it('a section an earlier init put in ~/CLAUDE.md is kept current there, not copied', () => {
    init(home, ['--project'])
    expect(section(join(home, 'CLAUDE.md'))).toBe(true)
    const before = readFileSync(join(home, 'CLAUDE.md'), 'utf8')
    expect(init(repo).out).toContain(`already in ${join(home, 'CLAUDE.md')}`)
    expect(readFileSync(join(home, 'CLAUDE.md'), 'utf8')).toBe(before)
    expect(existsSync(join(home, '.claude', 'CLAUDE.md'))).toBe(false)
  })

  it('a ~/CLAUDE.md without PLUR\'s section is left alone', () => {
    writeFileSync(join(home, 'CLAUDE.md'), '# Mine\n')
    init(repo)
    expect(readFileSync(join(home, 'CLAUDE.md'), 'utf8')).toBe('# Mine\n')
    expect(section(join(home, '.claude', 'CLAUDE.md'))).toBe(true)
  })
})

describe('failures say what happened (#1503)', () => {
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('a repository settings file that cannot be read', () => {
    mkdirSync(join(repo, '.claude'))
    const file = join(repo, '.claude', 'settings.json')
    writeFileSync(file, '{}'); chmodSync(file, 0)
    const r = init(repo, ['--claude'])
    expect(r.out).toContain(`left ${file} alone: it cannot be read`)
    expect(r.out).toContain("PLUR's hooks may be in both files")
  })

  it('a .plur.yaml that cannot be written: nothing else is installed', () => {
    mkdirSync(join(repo, '.plur.yaml'))
    const r = init(repo, ['--claude', '--scope', 'project:x'])
    expect(r.status).toBe(1)
    expect(r.out).toMatch(/EISDIR|EPERM|EACCES/)
    expect(r.out).toContain('Nothing else was installed')
    expect(readdirSync(home)).toEqual(['code'])
  })
})
