/**
 * How `plur init` writes the files other tools own (#1501.3, #1527, #1442):
 * an unchanged file is not rewritten and is reported as up to date, the Claude
 * Code settings file is replaced whole or not at all, and a symlinked HOME is
 * the same home.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { runCli } from './helpers/spawn.js'
import { builtCliPath } from './helpers/built-cli.js'
import { isolatedHomeEnv } from './helpers/isolated-env.js'

const CLI = builtCliPath(join(__dirname, '..'))
let root: string, home: string, project: string
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'plur-writer-')))
  home = join(root, 'home'); project = join(home, 'work')
  mkdirSync(project, { recursive: true })
  mkdirSync(join(home, '.codex'))
  // A registered server, so the Codex leg needs no `codex` program.
  writeFileSync(join(home, '.codex', 'config.toml'), '[mcp_servers.plur]\ncommand = "npx"\nargs = ["-y", "@plur-ai/mcp@0.19.4"]\n')
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

const init = (args: string[], opts: { home?: string; cwd?: string } = {}) => {
  const r = runCli('node', [CLI, 'init', '--global', '--no-desktop', '--no-opencode', '--no-prompt', ...args],
    { encoding: 'utf8', input: '', cwd: opts.cwd ?? project, env: { ...isolatedHomeEnv(opts.home ?? home), PLUR_DISABLE_EMBEDDINGS: '1' } })
  return { out: `${r.stdout}${r.stderr}`, status: r.status }
}
const settings = () => join(home, '.claude', 'settings.json')

describe('a second plur init says nothing changed, and writes nothing (#1527)', () => {
  it.each([
    ['--cursor', 'Cursor:', () => join(project, '.cursor', 'hooks.json')],
    ['--codex', 'Codex:', () => join(home, '.codex', 'hooks.json')],
    ['--antigravity', 'Antigravity:', () => join(home, '.gemini', 'config', 'hooks.json')],
  ])('%s', (flag, label, file) => {
    const line = (out: string) => out.split('\n').find(l => l.startsWith(label)) ?? ''
    expect(line(init([flag]).out)).toMatch(/hooks installed/)
    const before = { text: readFileSync(file(), 'utf8'), at: statSync(file()).mtimeMs }
    expect(line(init([flag]).out)).toMatch(/hooks already up to date/)
    expect({ text: readFileSync(file(), 'utf8'), at: statSync(file()).mtimeMs }).toEqual(before)
  })

  it('Claude Code settings: same bytes, same file, no backup', () => {
    init([])
    // The user reformats the file; PLUR's hooks are still current.
    writeFileSync(settings(), JSON.stringify(JSON.parse(readFileSync(settings(), 'utf8')), null, '\t'))
    const before = { text: readFileSync(settings(), 'utf8'), ino: statSync(settings()).ino, at: statSync(settings()).mtimeMs }
    expect(init([]).out).toMatch(/Injection hooks \(9\): already up to date/)
    expect({ text: readFileSync(settings(), 'utf8'), ino: statSync(settings()).ino, at: statSync(settings()).mtimeMs }).toEqual(before)
    expect(readdirSync(join(home, '.claude')).filter(n => n.includes('plur-backup'))).toEqual([])
  })
})

describe.skipIf(process.platform === 'win32')('the Claude Code settings write is atomic (#1501)', () => {
  it('replaces the file by rename, follows a symlink to its target, keeps the mode and a backup', () => {
    const dotfiles = join(root, 'dotfiles'); mkdirSync(dotfiles); mkdirSync(join(home, '.claude'))
    const target = join(dotfiles, 'claude.json')
    writeFileSync(target, '{"model":"opus"}\n'); chmodSync(target, 0o600)
    symlinkSync(target, settings())
    const ino = statSync(target).ino
    expect(init([]).status).toBe(0)
    expect(lstatSync(settings()).isSymbolicLink()).toBe(true)
    expect(statSync(target).ino).not.toBe(ino)
    expect(statSync(target).mode & 0o777).toBe(0o600)
    expect(JSON.parse(readFileSync(target, 'utf8')).model).toBe('opus')
    const backups = readdirSync(dotfiles).filter(n => n.includes('plur-backup'))
    expect(backups.map(n => readFileSync(join(dotfiles, n), 'utf8'))).toEqual(['{"model":"opus"}\n'])
  })

  it('a hard-linked settings file is not rewritten, and init says so', () => {
    mkdirSync(join(home, '.claude'))
    writeFileSync(settings(), '{"model":"opus"}\n')
    linkSync(settings(), join(home, 'alias.json'))
    expect(init([]).out).toMatch(/Injection hooks \(9\): skipped .*hard link/)
    expect(readFileSync(join(home, 'alias.json'), 'utf8')).toBe('{"model":"opus"}\n')
  })

  it.skipIf(process.getuid?.() === 0)('a write that cannot finish leaves the old file whole and says so', () => {
    mkdirSync(join(home, '.claude'))
    writeFileSync(settings(), '{"model":"opus"}\n')
    chmodSync(join(home, '.claude'), 0o500) // no temp file can be created beside it
    try {
      const r = init([])
      expect(readFileSync(settings(), 'utf8')).toBe('{"model":"opus"}\n')
      expect(r.status).not.toBe(0)
    } finally { chmodSync(join(home, '.claude'), 0o700) }
  })
})

describe.skipIf(process.platform === 'win32')('a symlinked HOME is the same home (#1442)', () => {
  it('--project run from the home folder keeps the enforcement hooks', () => {
    const link = join(root, 'link')
    symlinkSync(home, link)
    const r = runCli('node', [CLI, 'init', '--project', '--no-desktop', '--no-opencode', '--no-codex', '--no-prompt'],
      { encoding: 'utf8', input: '', cwd: home, env: { ...isolatedHomeEnv(link), PLUR_DISABLE_EMBEDDINGS: '1' } })
    expect(r.status).toBe(0)
    const text = readFileSync(settings(), 'utf8')
    for (const hook of ['hook-session-guard', 'hook-session-mark', 'hook-session-end', 'hook-session-remind', 'hook-inject']) expect(text).toContain(hook)
    expect(existsSync(settings())).toBe(true)
  })
})
