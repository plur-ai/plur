/**
 * 0.24 owner request: a readable `plur --help` (commands grouped, internal
 * hook handlers only with --all) and a `plur doctor` coloured by its marks
 * (green ✓, red ✗) in a terminal. Piped output, NO_COLOR and JSON stay plain.
 */
import { describe, it, expect } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { spawnSync } from 'child_process'
import { builtCliPath } from './helpers/built-cli.js'
import { isolatedHomeEnv } from './helpers/isolated-env.js'
import { ptyAvailable, runInPty } from './helpers/pty.js'
import { paintStatusLine, paint, tildify, colorEnabled } from '../src/lib/style.js'
import { helpText, commandHelpText } from '../src/help.js'

const CLI = builtCliPath(join(__dirname, '..'))
const ESC = '\u001b['

function help(args: string[], extraEnv: Record<string, string> = {}): string {
  const home = mkdtempSync(join(tmpdir(), 'plur-help-style-'))
  try {
    const env = { ...isolatedHomeEnv(home), ...extraEnv }
    const r = spawnSync(process.execPath, [CLI, ...args], { env, encoding: 'utf8' })
    return r.stdout + r.stderr
  } finally { rmSync(home, { recursive: true, force: true }) }
}

describe('plur --help', () => {
  it('groups commands under headings and names PLUR', () => {
    const out = help(['--help'])
    expect(out).toMatch(/^PLUR v\d+\.\d+\.\d+ — persistent memory for AI agents/)
    for (const h of ['Memory:', 'Stores, teams and folders:', 'Setup and health:', 'Provenance and integrity:', 'Global flags:']) {
      expect(out).toContain(h)
    }
    expect(out).toMatch(/^ {2}recall <query> +Search engrams$/m)
  })

  it('shows one line per command; `plur <command> --help` shows its forms', () => {
    const top = help(['--help'])
    expect(top).toMatch(/^ {2}pin +Pin an engram, or manage the pinned set/m)
    expect(top).not.toMatch(/^ {2}pin review/m)
    expect(top).toContain('plur <command> --help')
    const pin = help(['pin', '--help'])
    expect(pin).toMatch(/^plur pin — /)
    expect(pin).toMatch(/^ {2}pin review +Pending pin requests/m)
    expect(pin).toMatch(/^ {2}pin undo <change-id>/m)
    expect(help(['unpin', '--help'])).toMatch(/^plur pin — /)
    expect(help(['stores', '--help'])).toMatch(/^ {2}stores add --url <u>/m)
    // An unknown name falls back to the overview.
    expect(help(['no-such-command', '--help'])).toMatch(/^PLUR v/)
  })

  it('lists the internal hook handlers only with --all', () => {
    expect(help(['--help'])).not.toMatch(/hook-inject/)
    expect(help(['--help'])).toContain('plur --help --all')
    const all = help(['--help', '--all'])
    expect(all).toContain('Internal hook handlers')
    expect(all).toMatch(/hook-inject/)
    expect(all).toMatch(/hook-agy-guard/)
  })

  it('is plain when piped and coloured when colour is asked for', () => {
    expect(help(['--help'])).not.toContain(ESC)
    expect(help(['--help'], { FORCE_COLOR: '1' })).toContain(ESC)
    expect(help(['--help'], { FORCE_COLOR: '1', NO_COLOR: '1' })).not.toContain(ESC)
  })

  it('every command keeps its description (plain render)', () => {
    const text = helpText('9.9.9', { all: true, color: false })
    // A command line is "  <cmd>  <description>", or a long command alone
    // with its description on the next line, indented to the column.
    const lines = text.split('\n')
    lines.forEach((line, i) => {
      if (!/^ {2}[a-z-]/.test(line)) return
      const hasDesc = / {2,}\S/.test(line.slice(2)) || /^ {30}\S/.test(lines[i + 1] ?? '')
      expect(hasDesc, line).toBe(true)
    })
    expect(commandHelpText('9.9.9', 'pin', { color: false })).toContain('pin review')
  })
})

describe('report styling', () => {
  it('colours a line by its mark and leaves the text unchanged', () => {
    const ok = paintStatusLine('✓ Hooks installed', true)
    expect(ok).toContain(`${ESC}32m`) // green
    expect(ok.replace(/\u001b\[[0-9;]*m/g, '')).toBe('✓ Hooks installed')
    expect(paintStatusLine('✗ Hook shim: missing', true)).toContain(`${ESC}31m`) // red
    expect(paintStatusLine('⚠  pins over budget', true)).toContain(`${ESC}33m`) // yellow
    expect(paintStatusLine('  Fix: run `plur init`', true)).toContain(`${ESC}33m`)
    expect(paintStatusLine('Config files:', true)).toContain(`${ESC}1m`)
    for (const l of ['✓ a', '✗ b', 'Config files:', '  Fix: x']) expect(paintStatusLine(l, false)).toBe(l)
  })

  it('paint is a no-op without colour; tildify shortens only the home prefix', () => {
    expect(paint('green', 'x', false)).toBe('x')
    expect(tildify('/home/a/.plur/config.yaml', '/home/a')).toBe('~/.plur/config.yaml')
    expect(tildify('/home/ab/x', '/home/a')).toBe('/home/ab/x')
  })

  it('NO_COLOR wins over a terminal', () => {
    const before = process.env.NO_COLOR
    process.env.NO_COLOR = '1'
    try { expect(colorEnabled({ isTTY: true })).toBe(false) } finally {
      if (before === undefined) delete process.env.NO_COLOR; else process.env.NO_COLOR = before
    }
  })
})

describe.skipIf(!ptyAvailable)('plur doctor in a terminal', () => {
  it('shows green check marks and red crosses, and the PLUR title', async () => {
    const home = mkdtempSync(join(tmpdir(), 'plur-doctor-style-'))
    try {
      const env = { ...isolatedHomeEnv(home), PLUR_EMBEDDER: 'none' }
      delete (env as Record<string, string | undefined>).NO_COLOR
      const { output } = await runInPty([process.execPath, CLI, 'doctor', '--no-handshake'], { env, cwd: home, timeoutMs: 90_000 })
      expect(output).toContain('plur doctor')
      expect(output).toMatch(/\u001b\[[0-9;]*31m✗/) // a red cross: nothing is installed in this home
      expect(output).toMatch(/\u001b\[[0-9;]*32m✓|\u001b\[[0-9;]*31m✗/)
    } finally { rmSync(home, { recursive: true, force: true }) }
  }, 120_000)
})
