/**
 * The one module that turns a value into a shell argument and a list of
 * arguments into a `plur …` command line (src/shell.ts).
 *
 * Three kinds of evidence:
 *  1. a table of hostile values with the exact form, or null, per platform;
 *  2. on POSIX, every non-null form is run through real `sh -c` and
 *     `bash -c` and must arrive byte for byte, creating no canary file;
 *  3. PowerShell round trips, only when PLUR_TEST_PWSH names a PowerShell
 *     binary (its start-up is slow enough to stall a default run).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { spawnSync } from 'child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { homedir, tmpdir } from 'os'
import { join } from 'path'
import { shellArg, shellArgProblem, isBareShellWord, isDisplaySafeText, plurCommand, escapedText, SCOPE_GRAMMAR } from '../src/shell.js'

const RLO = '\u202e'
const ZWSP = '\u200b'
const CURLY_SINGLE = '\u2019'
const CURLY_DOUBLE = '\u201d'

/** value, POSIX form for any shell, POSIX form for a known sh, Windows form. `=` means "same as the column to its left". */
type Row = [name: string, value: string, posix: string | null, sh: string | null | '=', win32: string | null]
const TABLE: Row[] = [
  ['a plain path', '/home/x/proj', '/home/x/proj', '=', '/home/x/proj'],
  ['a plain Windows path with forward slashes', 'C:/Users/x/proj', 'C:/Users/x/proj', '=', 'C:/Users/x/proj'],
  ['a leading dash', '--on', '--on', '=', '--on'],
  ['a space', '/home/x/my proj', `'/home/x/my proj'`, '=', `"/home/x/my proj"`],
  ['a single quote', `O'Brien`, null, `'O'\\''Brien'`, `"O'Brien"`],
  ['a single quote that would end the argument', `x'; touch CANARY; #`, null, `'x'\\''; touch CANARY; #'`, `"x'; touch CANARY; #"`],
  ['a double quote', 'say "hi"', `'say "hi"'`, '=', null],
  ['an ampersand', 'a&touch CANARY', `'a&touch CANARY'`, '=', `"a&touch CANARY"`],
  ['a dollar expansion', 'x$(touch CANARY)', `'x$(touch CANARY)'`, '=', null],
  ['a dollar variable', '$HOME', `'$HOME'`, '=', null],
  ['backticks', 'x`touch CANARY`', `'x\`touch CANARY\`'`, '=', null],
  ['parentheses', 'x(1)', `'x(1)'`, '=', `"x(1)"`],
  ['a percent sign', '%PATH%', `'%PATH%'`, '=', null],
  ['an exclamation mark', 'hey!', `'hey!'`, '=', null],
  ['a semicolon', 'a;touch CANARY', `'a;touch CANARY'`, '=', `"a;touch CANARY"`],
  ['a pipe', 'a|touch CANARY', `'a|touch CANARY'`, '=', `"a|touch CANARY"`],
  ['redirection', 'a>CANARY', `'a>CANARY'`, '=', `"a>CANARY"`],
  ['a comment sign', '#x', `'#x'`, '=', `"#x"`],
  ['a glob', '*.txt', `'*.txt'`, '=', `"*.txt"`],
  ['braces', '{a,b}', `'{a,b}'`, '=', `"{a,b}"`],
  ['a comma (a PowerShell array)', 'a,b', `'a,b'`, '=', `"a,b"`],
  ['a leading at sign (PowerShell splatting)', '@x', `'@x'`, '=', `"@x"`],
  ['an equals sign', 'a=~', `'a=~'`, '=', `"a=~"`],
  ['a leading tilde', '~/x', `'~/x'`, '=', `"~/x"`],
  ['a caret', 'a^b', `'a^b'`, '=', `"a^b"`],
  ['a letter outside ASCII', '/tmp/\u00fcn\u00ef', `'/tmp/\u00fcn\u00ef'`, '=', `"/tmp/\u00fcn\u00ef"`],
  ['a newline', 'a\ntouch CANARY', null, '=', null],
  ['a carriage return', 'a\rb', null, '=', null],
  ['a tab', 'a\tb', null, '=', null],
  ['NUL', 'a\u0000b', null, '=', null],
  ['DEL', 'a\u007fb', null, '=', null],
  ['NEL', 'a\u0085b', null, '=', null],
  ['a line separator', 'a\u2028b', null, '=', null],
  ['a right-to-left override', `a${RLO}b`, null, '=', null],
  ['a zero-width space', `a${ZWSP}b`, null, '=', null],
  ['a byte order mark', 'a\ufeffb', null, '=', null],
  ['nothing at all', '', null, '=', null],
  ['a path ending in a backslash', 'C:\\dir\\', `'C:\\dir\\'`, '=', null],
  ['a Windows path', 'C:\\Users\\x\\proj', `'C:\\Users\\x\\proj'`, '=', `"C:\\Users\\x\\proj"`],
  ['a network path (two backslashes in a row)', '\\\\server\\share\\proj', `'\\\\server\\share\\proj'`, '=', null],
  ['a tilde inside a word (an 8.3 short name with forward slashes)', 'C:/Users/JOHNW~1/.plur', `'C:/Users/JOHNW~1/.plur'`, '=', 'C:/Users/JOHNW~1/.plur'],
  ['an 8.3 short name with a parenthesis', 'C:\\Users\\JOHN(W~1', `'C:\\Users\\JOHN(W~1'`, '=', `"C:\\Users\\JOHN(W~1"`],
  ['an 8.3 short name with a single quote', `C:\\Users\\O'BRIE~1`, null, `'C:\\Users\\O'\\''BRIE~1'`, `"C:\\Users\\O'BRIE~1"`],
  ['an 8.3 short name with an ampersand', 'C:\\Users\\A&BCO~1', `'C:\\Users\\A&BCO~1'`, '=', `"C:\\Users\\A&BCO~1"`],
  ['a curly single quote', `x${CURLY_SINGLE};touch CANARY;#`, null, `'x${CURLY_SINGLE};touch CANARY;#'`, `"x${CURLY_SINGLE};touch CANARY;#"`],
  ['a curly double quote', `x${CURLY_DOUBLE}; ni CANARY; #`, `'x${CURLY_DOUBLE}; ni CANARY; #'`, '=', null],
]

describe('shellArg: the exact form, or null, for every hostile value', () => {
  it.each(TABLE)('%s', (_name, value, posix, sh, win32) => {
    for (const platform of ['linux', 'darwin'] as const) {
      expect(shellArg(value, platform)).toBe(posix)
      expect(shellArg(value, platform, { shell: 'sh' })).toBe(sh === '=' ? posix : sh)
    }
    expect(shellArg(value, 'win32')).toBe(win32)
    // A known sh changes nothing on Windows.
    expect(shellArg(value, 'win32', { shell: 'sh' })).toBe(win32)
  })

  it('names why a value has no safe form', () => {
    expect(shellArgProblem('', 'linux')).toBe('empty')
    expect(shellArgProblem('a\nb', 'linux')).toBe('line')
    expect(shellArgProblem(`a${RLO}b`, 'win32')).toBe('invisible')
    expect(shellArgProblem(`O'Brien`, 'linux')).toBe('quote')
    expect(shellArgProblem(`O'Brien`, 'linux', { shell: 'sh' })).toBeNull()
    expect(shellArgProblem(`O'Brien`, 'win32')).toBeNull()
    expect(shellArgProblem('x$(y)', 'win32')).toBe('shell')
    expect(shellArgProblem('x$(y)', 'linux')).toBeNull()
    expect(shellArgProblem('C:\\', 'win32')).toBe('backslash')
    expect(shellArgProblem('\\\\server\\share', 'win32')).toBe('double-backslash')
    expect(shellArgProblem('\\\\server\\share', 'linux')).toBeNull()
    expect(shellArgProblem('/home/x', 'linux')).toBeNull()
  })

  it('shellArg is null exactly when there is a problem', () => {
    for (const [, value] of TABLE) {
      for (const platform of ['linux', 'win32'] as const) {
        expect(shellArg(value, platform) === null).toBe(shellArgProblem(value, platform) !== null)
      }
    }
  })

  it('a bare word holds only characters no shell of the platform reads specially', () => {
    for (const platform of ['linux', 'darwin', 'win32'] as const) {
      expect(isBareShellWord('/home/x/proj-1_a.b:c', platform)).toBe(true)
      for (const v of ['', 'a b', '~', '~/x', 'a,b', '@x', 'a=b', 'a+b', 'a\\b', `a'b`, 'a$b', 'a(b', 'a&b']) {
        expect(isBareShellWord(v, platform)).toBe(false)
      }
    }
    // A tilde inside a word: zsh may read it as a pattern, the Windows shells do not.
    expect(isBareShellWord('a~b', 'linux')).toBe(false)
    expect(isBareShellWord('C:/Users/JOHNW~1/.plur/bin/plur-hook.cmd', 'win32')).toBe(true)
  })
})

describe('plurCommand: a whole plur command line, or null', () => {
  const home = join(homedir(), '.plur')

  it('joins quoted arguments after plur', () => {
    expect(plurCommand(['folders', 'set', '/w/my proj', '--on'], { platform: 'linux' })).toBe(`plur folders set '/w/my proj' --on`)
    expect(plurCommand(['folders', 'set', 'C:\\w\\my proj', '--on'], { platform: 'win32' })).toBe(`plur folders set "C:\\w\\my proj" --on`)
  })

  it('is null when any argument cannot be quoted, never a partial line', () => {
    expect(plurCommand(['trust', `/w/O'Brien`], { platform: 'linux' })).toBeNull()
    expect(plurCommand(['trust', '/w/a\nb'], { platform: 'linux' })).toBeNull()
    expect(plurCommand(['trust', 'C:/w/%PATH%'], { platform: 'win32' })).toBeNull()
    expect(plurCommand(['trust', ''], { platform: 'linux' })).toBeNull()
    expect(plurCommand([], { platform: 'linux' })).toBeNull()
  })

  it('a known sh may carry a single quote', () => {
    expect(plurCommand(['trust', `/w/O'Brien`], { platform: 'linux', shell: 'sh' })).toBe(`plur trust '/w/O'\\''Brien'`)
  })

  it('names a store that is not ~/.plur with --path, and only then', () => {
    expect(plurCommand(['trust', '/w/x'], { platform: 'linux', store: home })).toBe('plur trust /w/x')
    expect(plurCommand(['trust', '/w/x'], { platform: 'linux', store: `${home}/` })).toBe('plur trust /w/x')
    expect(plurCommand(['trust', '/w/x'], { platform: 'linux' })).toBe('plur trust /w/x')
    expect(plurCommand(['trust', '/w/x'], { platform: 'linux', store: '/srv/team store' })).toBe(`plur --path '/srv/team store' trust /w/x`)
  })

  it('a store that cannot be quoted gives no command', () => {
    expect(plurCommand(['trust', '/w/x'], { platform: 'linux', store: `/srv/it's` })).toBeNull()
    expect(plurCommand(['trust', '/w/x'], { platform: 'linux', store: `/srv/a${RLO}b` })).toBeNull()
  })

  it('a scope argument must fit the scope grammar and is quoted like any other', () => {
    expect(plurCommand(['folders', 'set', '/w/x', '--scope', { scope: 'group:acme/eng' }], { platform: 'linux' }))
      .toBe('plur folders set /w/x --scope group:acme/eng')
    expect(plurCommand(['folders', 'set', '/w/x', '--scope', { scope: 'user:a@b' }], { platform: 'linux' }))
      .toBe(`plur folders set /w/x --scope 'user:a@b'`)
    expect(plurCommand(['folders', 'set', '/w/x', '--scope', { scope: 'user:a@b' }], { platform: 'win32' }))
      .toBe(`plur folders set /w/x --scope "user:a@b"`)
    for (const scope of ['project:x$(touch CANARY)', 'project:x y', 'project:x;touch CANARY', 'Project:x', '', 'project:x\n']) {
      expect(SCOPE_GRAMMAR.test(scope)).toBe(false)
      expect(plurCommand(['folders', 'set', '/w/x', '--scope', { scope }], { platform: 'linux' })).toBeNull()
      expect(plurCommand(['folders', 'set', '/w/x', '--scope', { scope }], { platform: 'win32' })).toBeNull()
    }
  })

  it('a placeholder is printed as written, and only in the <name> form', () => {
    expect(plurCommand(['trust', { placeholder: '<dir>' }], { platform: 'linux' })).toBe('plur trust <dir>')
    expect(plurCommand(['trust', { placeholder: '<dir>' }], { platform: 'win32' })).toBe('plur trust <dir>')
    expect(plurCommand(['trust', { placeholder: '$(touch CANARY)' }], { platform: 'linux' })).toBeNull()
    expect(plurCommand(['trust', { placeholder: '<a b>' }], { platform: 'linux' })).toBeNull()
  })
})

describe('escapedText: text named in a sentence, never runnable and never a second line', () => {
  it('is JSON for plain text', () => {
    expect(escapedText('/home/x/my proj')).toBe('"/home/x/my proj"')
    expect(escapedText('C:\\Users\\x')).toBe('"C:\\\\Users\\\\x"')
  })

  it('escapes what JSON leaves raw and what a shell would run', () => {
    const hostile = `a\nb${RLO}c${ZWSP}d\u2028e\u0085f\u007fg$(x)\`y\`'z${CURLY_SINGLE}${CURLY_DOUBLE}`
    const out = escapedText(hostile)
    expect(out).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff$`'\u2018-\u201e]/)
    expect(JSON.parse(out)).toBe(hostile)
  })

  it('isDisplaySafeText is false exactly for text that would break a line or hide what it is', () => {
    for (const ok of ['/home/x/my proj', `O'Brien $(x) \`y\``, 'C:\\Users\\x', '/tmp/\u00fcn\u00ef']) expect(isDisplaySafeText(ok)).toBe(true)
    for (const bad of ['a\nb', 'a\rb', 'a\u0000b', 'a\u007fb', 'a\u0085b', 'a\u2028b', 'a\u2029b', `a${RLO}b`, `a${ZWSP}b`, 'a\ufeffb', 'a\u2066b']) {
      expect(isDisplaySafeText(bad)).toBe(false)
    }
  })

  it('cuts text longer than max and says so', () => {
    const out = escapedText('a'.repeat(5000), { max: 1024 })
    expect(out).toBe(`"${'a'.repeat(1024)}…"`)
    expect(escapedText('abc', { max: 1024 })).toBe('"abc"')
  })
})

describe('published as @plur-ai/core/shell, with nothing of the engine behind it', () => {
  const pkgDir = join(__dirname, '..')

  it('package.json exports ./shell and the build has the entry', () => {
    const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'))
    expect(pkg.exports['./shell']).toEqual({ types: './dist/shell.d.ts', import: './dist/shell.js' })
    expect(readFileSync(join(pkgDir, 'tsup.config.ts'), 'utf8')).toMatch(/src\/shell\.ts/)
  })

  it('imports Node built-ins only, so a hook can load it without the engine', () => {
    const source = readFileSync(join(pkgDir, 'src', 'shell.ts'), 'utf8')
    const imported = [...source.matchAll(/^\s*(?:import|export)\b[^'"\n]*from\s+['"]([^'"]+)['"]/gm)].map(m => m[1])
    expect(imported.sort()).toEqual(['os', 'path'])
    expect(source).not.toMatch(/\bimport\s*\(|\brequire\s*\(/)
  })
})

// ---------------------------------------------------------------------------
// Real shells. Windows has no /bin/sh, so this block runs on POSIX only; on
// POSIX a missing bash is a failure, not a skip.
// ---------------------------------------------------------------------------
const posix = process.platform !== 'win32'

describe.skipIf(!posix)('POSIX: every offered form reaches the program byte for byte in sh and bash', () => {
  let work: string
  beforeAll(() => { work = mkdtempSync(join(tmpdir(), 'plur-shell-')) })
  afterAll(() => { rmSync(work, { recursive: true, force: true }) })

  const SHELLS = ['sh', 'bash'] as const

  /** Runs `script` with `<shell> -c` in an empty directory; returns stdout bytes and what the run left behind. */
  function run(shell: string, script: string): { out: Buffer; left: string[] } {
    const cwd = mkdtempSync(join(work, 'run-'))
    const r = spawnSync(shell, ['-c', script], { cwd, env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: cwd } })
    expect(r.error, `${shell} could not be started: ${r.error?.message}`).toBeUndefined()
    expect(r.status, r.stderr?.toString()).toBe(0)
    return { out: r.stdout, left: readdirSync(cwd) }
  }

  it.each(SHELLS)('%s is installed (a missing shell fails this suite, it is not skipped)', (shell) => {
    const r = spawnSync(shell, ['-c', 'printf ok'], { encoding: 'utf8' })
    expect(r.error, `${shell} is not installed: these tests need it`).toBeUndefined()
    expect(r.stdout).toBe('ok')
  })

  const forms = TABLE.flatMap(([name, value, , ,]) => {
    const any = shellArg(value, 'linux')
    const sh = shellArg(value, 'linux', { shell: 'sh' })
    return [
      ...(any !== null ? [[`${name} (any shell)`, value, any] as const] : []),
      ...(sh !== null && sh !== any ? [[`${name} (known sh)`, value, sh] as const] : []),
    ]
  })

  it('the table offers a form for the cases that matter', () => {
    // Guards the loop below against passing because it ran nothing.
    expect(forms.length).toBeGreaterThanOrEqual(30)
    expect(forms.some(([n]) => n === 'a single quote (known sh)')).toBe(true)
    expect(forms.some(([n]) => n === 'a dollar expansion (any shell)')).toBe(true)
  })

  it.each(forms)('%s', (_name, value, form) => {
    for (const shell of SHELLS) {
      const { out, left } = run(shell, `printf '%s' ${form}`)
      expect(out.equals(Buffer.from(value, 'utf8')), `${shell}: got ${JSON.stringify(out.toString())}`).toBe(true)
      expect(left).toEqual([])
    }
  })

  // On Windows the agent's shell is often Git Bash, so the Windows forms must
  // be exact in bash as well as in cmd and PowerShell.
  const win32Forms = TABLE.flatMap(([name, value]) => {
    const form = shellArg(value, 'win32')
    return form !== null ? [[name, value, form] as const] : []
  })
  it.each(win32Forms)('the Windows form in bash: %s', (_name, value, form) => {
    const { out, left } = run('bash', `printf '%s' ${form}`)
    expect(out.equals(Buffer.from(value, 'utf8')), `got ${JSON.stringify(out.toString())}`).toBe(true)
    expect(left).toEqual([])
  })

  // The same through a whole command line, with `plur` a function that prints
  // each argument followed by NUL.
  const STUB = `plur() { for a in "$@"; do printf '%s\\0' "$a"; done; }`
  const COMMANDS: Array<[name: string, args: Parameters<typeof plurCommand>[0], store: string | undefined, argv: string[]]> = [
    ['a folder holding a command substitution', ['folders', 'set', '/w/x$(touch CANARY)', '--on', '--nonce', '0123'], undefined,
      ['folders', 'set', '/w/x$(touch CANARY)', '--on', '--nonce', '0123']],
    ['a folder holding backticks and a store with a space', ['trust', '/w/`touch CANARY`'], '/srv/team store',
      ['--path', '/srv/team store', 'trust', '/w/`touch CANARY`']],
    ['a scope with an at sign', ['folders', 'set', '/w/a b', '--scope', { scope: 'user:a@b' }], undefined,
      ['folders', 'set', '/w/a b', '--scope', 'user:a@b']],
    ['a folder ending in a backslash', ['folders', 'set', '/w/x\\', '--on'], undefined, ['folders', 'set', '/w/x\\', '--on']],
  ]
  it.each(COMMANDS)('plurCommand: %s', (_name, args, store, argv) => {
    const command = plurCommand(args, { platform: 'linux', ...(store ? { store } : {}) })
    expect(command).not.toBeNull()
    for (const shell of SHELLS) {
      const { out, left } = run(shell, `${STUB}; ${command}`)
      expect(out.toString('utf8').split('\0').slice(0, -1)).toEqual(argv)
      expect(left).toEqual([])
    }
  })

  // Values for which no command is offered: nothing to run, so nothing can go wrong.
  it.each([
    ['a curly single quote', ['folders', 'set', `/w/x${CURLY_SINGLE};touch CANARY;#`, '--on']],
    ['a single quote', ['folders', 'set', `/w/O'Brien`, '--on']],
    ['a newline', ['folders', 'set', '/w/a\ntouch CANARY', '--on']],
    ['a right-to-left override', ['folders', 'set', `/w/a${RLO}b`, '--on']],
    ['a scope holding a command substitution', ['folders', 'set', '/w/x', '--scope', { scope: 'project:x$(touch CANARY)' }]],
  ] as Array<[string, Parameters<typeof plurCommand>[0]]>)('no command at all for %s', (_name, args) => {
    expect(plurCommand(args, { platform: 'linux' })).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// PowerShell, opt-in: PLUR_TEST_PWSH=<path to pwsh>. Not looked up on PATH: a
// slow PowerShell (the snap build) stalls the whole run.
// ---------------------------------------------------------------------------
const PWSH = process.env.PLUR_TEST_PWSH

describe.skipIf(!PWSH)('PowerShell (opt-in, PLUR_TEST_PWSH): the any-shell POSIX form and the Windows form arrive byte for byte', () => {
  it('every offered form', () => {
    const dir = mkdtempSync(join(tmpdir(), 'plur-shell-pwsh-'))
    try {
      // The receiver writes its one argument, as JSON, to the file named first.
      const receiver = join(dir, 'recv.cjs')
      writeFileSync(receiver, `require('fs').writeFileSync(process.argv[2], JSON.stringify(process.argv.slice(3)))`)
      const cases: Array<{ value: string; form: string; out: string }> = []
      for (const [, value] of TABLE) {
        for (const platform of ['linux', 'win32'] as const) {
          const form = shellArg(value, platform)
          if (form !== null) cases.push({ value, form, out: join(dir, `out-${cases.length}.json`) })
        }
      }
      expect(cases.length).toBeGreaterThanOrEqual(40)
      const run = join(dir, 'cwd')
      const script = [`New-Item -ItemType Directory -Path '${run}' | Out-Null`, `Set-Location -LiteralPath '${run}'`,
        ...cases.map(c => `& '${process.execPath}' '${receiver}' '${c.out}' ${c.form}`)].join('\n')
      const file = join(dir, 'all.ps1')
      writeFileSync(file, script)
      const r = spawnSync(PWSH!, ['-NoProfile', '-NonInteractive', '-File', file], { encoding: 'utf8', timeout: 300000 })
      expect(r.error, `PLUR_TEST_PWSH (${PWSH}) could not be started`).toBeUndefined()
      expect(r.status, r.stderr).toBe(0)
      for (const c of cases) {
        expect(existsSync(c.out), `no output for ${JSON.stringify(c.form)}`).toBe(true)
        expect(JSON.parse(readFileSync(c.out, 'utf8'))).toEqual([c.value])
      }
      expect(readdirSync(run)).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 320000)
})
