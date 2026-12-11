/**
 * A Windows account name with a non-English letter (2026-10-22, found by the
 * locked-down first-install proof on a Windows runner, home "Ünïcode Üser home"):
 *
 * - `plur init` crashed Node outright (exit 0xC0000409, no output) while
 *   copying the bundled skills: Node's native fs.cpSync aborts on such a path
 *   on Windows. The copy is now done file by file.
 * - The .cmd launchers (plur-hook.cmd, plur-mcp.cmd) are written as UTF-8, but
 *   cmd.exe reads a batch file in the console code page, so the node and script
 *   paths came out garbled and the launch failed. A launcher whose paths are not
 *   plain ASCII now switches cmd to UTF-8 first; an ASCII one is unchanged.
 */
import { describe, it, expect } from 'vitest'
import { existsSync, readFileSync } from 'fs'
import { dirname, join, relative } from 'path'
import { windowsLauncher } from '../src/commands/init.js'

const SRC = join(__dirname, '..', 'src')

/**
 * Every source file of this package that `entry` runs: the file itself and what it imports by a
 * relative path, file by file. The code `plur init` consists of is spread over several files and
 * moves between them; reading one named file checks nothing once the code has left it.
 */
function sourcesReachableFrom(entry: string): string[] {
  const seen = new Set<string>()
  const todo = [entry]
  while (todo.length > 0) {
    const file = todo.pop()!
    if (seen.has(file) || !existsSync(file)) continue
    seen.add(file)
    for (const m of readFileSync(file, 'utf8').matchAll(/(?:\bfrom|\bimport)\s*\(?\s*['"](\.{1,2}\/[^'"]+)['"]/g)) {
      todo.push(join(dirname(file), m[1]).replace(/\.js$/, '.ts'))
    }
  }
  return [...seen]
}

describe('a home path with a non-English letter on Windows', () => {
  it('init copies no tree with fs.cpSync (it aborts Node on Windows for such paths)', () => {
    const files = sourcesReachableFrom(join(SRC, 'commands', 'init.ts'))
    const text = (f: string) => readFileSync(f, 'utf8')
    // The rule is about the code that copies the bundled skills, so that code has to be among the files read.
    const copiesSkills = files.filter(f => /\bfunction installSkills\b/.test(text(f))).map(f => relative(SRC, f))
    expect(copiesSkills, 'the file that defines installSkills is not among the files plur init runs: this test would check nothing').toHaveLength(1)
    const offenders = files.filter(f => /\bcpSync\s*\(/.test(text(f))).map(f => relative(SRC, f))
    expect(offenders, 'fs.cpSync is called in code that plur init runs').toEqual([])
  })

  it('a launcher whose paths are plain ASCII is byte-for-byte what earlier versions wrote', () => {
    expect(windowsLauncher('C:\\Program Files\\nodejs\\node.exe', 'C:\\Users\\ana\\AppData\\Roaming\\npm\\node_modules\\@plur-ai\\cli\\dist\\index.js'))
      .toBe('@echo off\r\n"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\ana\\AppData\\Roaming\\npm\\node_modules\\@plur-ai\\cli\\dist\\index.js" %*\r\n')
  })

  it('a launcher with a non-ASCII path switches cmd to UTF-8 before the command line, quietly', () => {
    const text = windowsLauncher('C:\\Program Files\\nodejs\\node.exe', 'C:\\Users\\Jože Müller\\AppData\\Roaming\\npm\\node_modules\\@plur-ai\\cli\\dist\\index.js')
    const lines = text.split('\r\n')
    expect(lines[0]).toBe('@echo off')
    expect(lines[1]).toBe('chcp 65001 >nul')
    expect(lines[2]).toBe('"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\Jože Müller\\AppData\\Roaming\\npm\\node_modules\\@plur-ai\\cli\\dist\\index.js" %*')
  })
})
