/**
 * Terminal styling for human-readable output (`plur doctor`, `plur --help`).
 *
 * Colour is on only when stdout is a terminal and NO_COLOR is unset (or
 * FORCE_COLOR asks for it), so piped output, JSON consumers and tests see the
 * plain text unchanged. Built on node:util styleText; no dependency.
 */
import { styleText } from 'node:util'
import { homedir } from 'node:os'

type Format = Parameters<typeof styleText>[0]

export function colorEnabled(stream: { isTTY?: boolean } = process.stdout): boolean {
  if (process.env.NO_COLOR !== undefined && process.env.NO_COLOR !== '') return false
  const force = process.env.FORCE_COLOR
  if (force !== undefined && force !== '' && force !== '0' && force !== 'false') return true
  return stream.isTTY === true
}

/** Apply `format` when colour is on; otherwise return the text as it is. */
export function paint(format: Format, text: string, on = colorEnabled()): string {
  if (!on || text === '') return text
  // validateStream: false — the on/off decision above is the only one.
  return styleText(format, text, { validateStream: false })
}

/** A path with the home directory written as `~`, for display only. */
export function tildify(p: string, home = homedir()): string {
  if (!home || home === '/') return p
  if (p === home) return '~'
  return p.startsWith(home + '/') || p.startsWith(home + '\\') ? '~' + p.slice(home.length) : p
}

/**
 * Colour one report line by its leading mark: ✓ green, ✗ red, ⚠ yellow;
 * a `Fix:` line yellow; a section heading (no indent, ends with ":") bold.
 * The text itself is unchanged, so a plain line reads exactly as before.
 */
export function paintStatusLine(line: string, on = colorEnabled()): string {
  if (!on) return line
  const m = /^(\s*)(✓|✗|⚠️?|ℹ)(\s*)(.*)$/su.exec(line)
  if (m) {
    const [, indent, mark, gap, rest] = m
    const color: Format = mark === '✓' ? 'green' : mark === '✗' ? 'red' : mark.startsWith('⚠') ? 'yellow' : 'cyan'
    const body = mark === '✗' ? paint('bold', rest, on) : rest
    return `${indent}${paint(['bold', color], mark, on)}${gap}${body}`
  }
  const fix = /^(\s*)(Fix:)(.*)$/s.exec(line)
  if (fix) return `${fix[1]}${paint(['bold', 'yellow'], fix[2], on)}${fix[3]}`
  if (/^[A-Z][^:]{0,60}:$/.test(line)) return paint('bold', line, on)
  return line
}
