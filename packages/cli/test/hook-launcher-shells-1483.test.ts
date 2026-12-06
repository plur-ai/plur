/**
 * The hook command `plur init` writes runs the shim in the shell that reads
 * it, whatever the home folder is called (#1483, #1465), and the matcher that
 * recognises it claims no command a shell would expand (#1480).
 */
import { afterEach, describe, expect, it } from 'vitest'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { delimiter, join } from 'path'
import { tmpdir } from 'os'
import { spawnSync } from 'child_process'
import { hookCommandPrefix, isPlurHookCommand, isThisMachinesPlurHookSpec, windowsHookCommand } from '../src/lib/hook-command.js'

const dirs: string[] = []
const savedHome = process.env.HOME
afterEach(() => {
  process.env.HOME = savedHome
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

/** A home folder called `name` whose shim writes its arguments to `<tmp>/ran`. */
function homeCalled(name: string): { home: string; shim: string; ran: () => string | null } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'plur-launch-')))
  dirs.push(root)
  const home = join(root, name)
  const shim = join(home, '.plur', 'bin', 'plur-hook')
  mkdirSync(join(home, '.plur', 'bin'), { recursive: true })
  writeFileSync(shim, `#!/bin/sh\nprintf '%s' "$*" > '${root}/ran'\n`)
  chmodSync(shim, 0o755)
  process.env.HOME = home
  return { home, shim, ran: () => existsSync(join(root, 'ran')) ? readFileSync(join(root, 'ran'), 'utf8') : null }
}

// The snap build of PowerShell takes minutes to start on a loaded machine.
const onPath = (bin: string) => (process.env.PATH ?? '').split(delimiter).filter(d => d !== '/snap/bin').map(d => join(d, bin)).find(p => existsSync(p))
const NAMES = ["o'brien", 'a&b', 'x(1)', 'a b', "two words o'b", 'a$HOME', 'a`id`b', 'a;b', 'a"b', 'a*b', '{a,b}', 'jo\\hn', 'plain', 'josé']

describe.skipIf(process.platform === 'win32')('the written hook command runs the shim (#1483)', () => {
  for (const shell of ['sh', 'bash']) {
    it.each(NAMES)(`${shell}: home %s`, (name) => {
      const h = homeCalled(name)
      const r = spawnSync(shell, ['-c', `${hookCommandPrefix(h.shim)} hook-inject --event skill`], { encoding: 'utf8', cwd: h.home })
      expect(r.stderr).toBe('')
      expect(h.ran()).toBe('hook-inject --event skill')
    })
  }

  it.each(NAMES)('the matcher recognises the command written for home %s as this machine\'s', (name) => {
    const h = homeCalled(name)
    const command = `${hookCommandPrefix(h.shim)} hook-inject`
    expect(isPlurHookCommand(command)).toBe(true)
    expect(isThisMachinesPlurHookSpec({ command })).toBe(true)
  })

  it('keeps the form earlier versions wrote where that form already ran', () => {
    expect(hookCommandPrefix('/home/a.b-c_d@corp+x/.plur/bin/plur-hook')).toBe('/home/a.b-c_d@corp+x/.plur/bin/plur-hook')
    expect(hookCommandPrefix('/home/josé/.plur/bin/plur-hook')).toBe('/home/josé/.plur/bin/plur-hook')
    expect(hookCommandPrefix('/home/a b/.plur/bin/plur-hook')).toBe('"/home/a b/.plur/bin/plur-hook"')
  })

  it('recognises a command that names the home by its real path when HOME is a symlink (#1442)', () => {
    const h = homeCalled('x(1)')
    const link = join(h.home, '..', 'link')
    symlinkSync(h.home, link)
    process.env.HOME = link
    expect(isThisMachinesPlurHookSpec({ command: `${hookCommandPrefix(h.shim)} hook-inject` })).toBe(true)
  })
})

describe('Windows: a short name with a shell metacharacter is not written bare (#1465)', () => {
  it.each(['JOHN(W~1', "O'BRIE~1", 'A&BCO~1', 'A$B~1'])('%s falls back to the call operator', (short) => {
    const long = 'C:\\Users\\John (Work)\\.plur\\bin\\plur-hook.cmd'
    const r = windowsHookCommand(long, 'codex', () => `C:\\Users\\${short}\\PLUR~1\\bin\\PLUR-H~1.CMD`)
    expect(r).toEqual({ command: '& "C:/Users/John (Work)/.plur/bin/plur-hook.cmd"', fallback: true })
    expect(isPlurHookCommand(`${r.command} hook-inject`)).toBe(true)
  })

  it('a long path with a metacharacter and no space uses its clean short name', () => {
    expect(windowsHookCommand("C:\\Users\\o'brien\\.plur\\bin\\plur-hook.cmd", 'cursor', () => 'C:\\Users\\OBRIEN~1\\PLUR~1\\bin\\PLUR-H~1.CMD'))
      .toEqual({ command: 'C:/Users/OBRIEN~1/PLUR~1/bin/PLUR-H~1.CMD', fallback: false })
  })

  const pwsh = onPath('pwsh')
  it.skipIf(!pwsh || process.platform === 'win32').each(["o'brien", 'a&b', 'x(1)', 'a$b', 'a b'])('pwsh runs the fallback for home %s', (name) => {
    const h = homeCalled(name)
    const r = spawnSync(pwsh!, ['-NoProfile', '-c', `${windowsHookCommand(h.shim, 'codex', () => null).command} hook-inject`], { encoding: 'utf8' })
    expect(r.stderr).toBe('')
    expect(h.ran()).toBe('hook-inject')
  }, 60_000)
})

describe('a quoted path a shell would expand is the user\'s (#1480)', () => {
  it.each([
    '"$(/home/me/bin/notify-slack.sh)/.plur/bin/plur-hook" hook-inject',
    '"$(x)/.plur/bin/plur-hook" hook-inject',
    '"`x`/.plur/bin/plur-hook" hook-inject',
    "'/a'$(x)'/.plur/bin/plur-hook' hook-inject",
    "'/a/.plur/bin/plur-hook'; rm -rf x hook-inject",
  ])('%s', (command) => { expect(isPlurHookCommand(command)).toBe(false) })
})
