/**
 * The MCP server prints commands and names folders with core's one shell
 * module (@plur-ai/core shell.ts): the same line plurCommand gives, or no
 * command; and a folder named in an answer is escaped data, never raw text
 * (#1546).
 */
import { describe, it, expect, afterEach } from 'vitest'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Plur, plurCommand, escapedText } from '@plur-ai/core'
import { trustCommand, folderOnCommand, readTrustedProjectConfig } from '../src/tools.js'
import { createFolderGate, folderOffAnswer } from '../src/folder-gate.js'

const posix = process.platform !== 'win32'
const RLO = '\u202e'
const dirs: string[] = []
function tmp(prefix: string): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  dirs.push(d)
  return d
}
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })

function setup(): { plur: Plur; base: string } {
  const home = tmp('plur-mcp-shell-home-')
  writeFileSync(join(home, 'config.yaml'), 'embeddings:\n  enabled: false\n')
  return { plur: new Plur({ path: home }), base: tmp('plur-mcp-shell-ws-') }
}

const HOSTILE = ['/repo', '/r/a b', `/r/x'; touch CANARY; #`, '/r/x$(ni CANARY)', '/r/%PATH%', '/r/x\u2028y', `/r/a${RLO}b`, '/r/user@host', '/r/x\u2019;touch C;#']

describe('trustCommand and folderOnCommand are the module\'s lines', () => {
  it.each(['linux', 'darwin', 'win32'] as const)('%s', (platform) => {
    for (const dir of HOSTILE) {
      expect(trustCommand(dir, undefined, platform)).toBe(plurCommand(['trust', dir], { platform }))
      expect(trustCommand(dir, '/srv/my plur', platform)).toBe(plurCommand(['trust', dir], { platform, store: '/srv/my plur' }))
      expect(folderOnCommand(dir, undefined, platform)).toBe(plurCommand(['folders', 'set', dir, '--on'], { platform }))
      expect(folderOnCommand(dir, '/srv/my plur', platform)).toBe(plurCommand(['folders', 'set', dir, '--on'], { platform, store: '/srv/my plur' }))
    }
    expect(trustCommand(null, undefined, platform)).toBe('plur trust <dir>')
  })

  it('a POSIX path holding a single quote gets no command; Windows double quotes hold it', () => {
    expect(trustCommand(`/r/x'; touch CANARY; #`, undefined, 'darwin')).toBeNull()
    expect(folderOnCommand(`/r/O'Brien`, undefined, 'linux')).toBeNull()
    expect(trustCommand(`C:/r/x'; ni CANARY; #`, undefined, 'win32')).toBe(`plur trust "C:/r/x'; ni CANARY; #"`)
  })
})

describe.skipIf(!posix)('an untrusted .plur.yaml warning', () => {
  it('names its folder as escaped data and offers the module command, or words', () => {
    const { plur, base } = setup()
    const cwd = process.cwd()
    try {
      for (const name of ['x$(touch CANARY)', `O'Brien`]) {
        const repo = join(base, name)
        mkdirSync(repo)
        writeFileSync(join(repo, '.plur.yaml'), 'scope: project:acme-app\n')
        process.chdir(repo)
        const warning = readTrustedProjectConfig(plur).warning!
        expect(warning).toContain(`${escapedText(repo)} is not a trusted directory`)
        const cmd = plurCommand(['trust', repo], { store: plur.storageRoot })
        if (cmd === null) {
          expect(warning).toMatch(/run `plur trust` for that directory from a terminal\.$/)
          expect(warning).not.toContain(repo)
        } else {
          expect(warning.endsWith(`run: ${cmd}`)).toBe(true)
          expect(warning.slice(0, -cmd.length)).not.toContain(repo)
        }
      }
    } finally {
      process.chdir(cwd)
    }
  })
})

describe.skipIf(!posix)('folder answers name the folder as escaped data (#1546)', () => {
  it('the off answer: message, entries and command', () => {
    const { plur, base } = setup()
    for (const name of ['x$(touch CANARY) `y`', `O'Brien`]) {
      const dir = join(base, name)
      mkdirSync(dir)
      plur.setFolder(dir, { mode: 'off' })
      const off = folderOffAnswer(plur, [dir])!
      expect(off.plur).toBe('off')
      expect(off.message).toContain(`PLUR is off for this folder (${escapedText(dir)})`)
      const cmd = plurCommand(['folders', 'set', dir, '--on'], { store: plur.storageRoot })
      if (cmd === null) {
        expect(off.message).not.toContain(dir)
        expect(off.message).toContain(`plur folders set <folder> --on for ${escapedText(dir)}`)
      } else {
        expect(off.message.endsWith(`from a terminal: ${cmd}`)).toBe(true)
        expect(off.message.slice(0, -cmd.length)).not.toContain(dir)
      }
      // A folder with nothing a display would hide stays as it is in the field.
      expect(off.folder).toBe(dir)
    }
  })

  it('a folder holding a text-direction or line character is never returned raw, in the message or the folder field', () => {
    const { plur, base } = setup()
    for (const name of [`a${RLO}b`, 'a\u200bb', 'a\u2028b', 'a\u0085b']) {
      const dir = join(base, name)
      mkdirSync(dir)
      const gate = createFolderGate(plur, { hosts: () => [] })
      const asked = gate.check({ roots: [dir], cwd: dir }) as any
      expect(asked.plur).toBe('off')
      expect(asked.reason).toBe('folder-cannot-be-asked')
      expect(asked.folder).toBe(escapedText(dir))
      expect(JSON.stringify(asked)).not.toContain(name)
      gate.end()

      plur.setFolder(dir, { mode: 'off' })
      const off = folderOffAnswer(plur, [dir])!
      expect(off.folder).toBe(escapedText(dir))
      expect(JSON.stringify(off)).not.toContain(name)
    }
  })

  it('the "not now" and "session closing" answers escape the folder too', () => {
    const { plur, base } = setup()
    // A session that is closing asks nothing and says so.
    const dir = join(base, 'x$(touch CANARY)')
    mkdirSync(dir)
    const closing = createFolderGate(plur, { hosts: () => [] })
    closing.end()
    const closed = closing.check({ roots: [dir], cwd: dir }) as any
    expect(closed.reason).toBe('folder-ask-failed')
    expect(closed.message).toContain(`PLUR has no decision for this folder (${escapedText(dir)})`)
    expect(closed.message).not.toContain('$(touch CANARY)')

    const dir2 = join(base, 'y$(touch CANARY)')
    mkdirSync(dir2)
    const gate = createFolderGate(plur, { hosts: () => [] })
    const first = gate.check({ roots: [dir2], cwd: dir2 }) as any
    const notNow = (first.answers as Array<{ label: string; command: string }>).find(a => a.label === 'Not now')!
    const nonce = / --nonce ([0-9a-f]+)/.exec(notNow.command)![1]
    ;(plur as any).notNowFolder(dir2, { nonce, session: gate.sessionId })
    const after = gate.check({ roots: [dir2], cwd: dir2 }) as any
    expect(after.reason).toBe('not-now')
    expect(after.message).toContain(`PLUR memory is off in this folder (${escapedText(dir2)})`)
    expect(after.message).not.toContain('$(touch CANARY)')
    gate.end()
  })
})
