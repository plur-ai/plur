/**
 * What `plur init` (and so `plur-mcp init`, which runs it) does with the hooks
 * and instruction sections older versions left, and with the user's own beside
 * them. These cases came from the tests of plur-mcp's former installer
 * (#1279, #1300, #1303, #1347, #1270, #1520).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { SHIPPED_PLUR_SECTIONS } from '@plur-ai/core'
import { buildClaudeHooks } from '@plur-ai/gateway/harness'
import { _mergeClaudeHooks, PLUR_INSTRUCTIONS_MARKER, writePlurSection } from '../src/commands/init.js'

type Entry = { matcher?: string; hooks: Array<Record<string, unknown>> }
type Hooks = Record<string, Entry[]>
const POSIX = '/home/u/.plur/bin/plur-hook'
const LAUNCHERS = ['npx @plur-ai/cli', POSIX, 'C:\\Users\\Test\\.plur\\bin\\plur-hook.cmd', '"C:\\Users\\Test User\\.plur\\bin\\plur-hook.cmd"']
const build = (launcher: string) => buildClaudeHooks(launcher) as unknown as Hooks
const merge = (hooks: Hooks, launcher = POSIX): Hooks => _mergeClaudeHooks(JSON.parse(JSON.stringify({ hooks })), build(launcher) as never).hooks as unknown as Hooks
const of = (entries: Entry[], matcher: string) => entries.filter(e => e.matcher === matcher)
const rehydrate = (launcher: string) => ({ type: 'command', command: `${launcher} hook-inject --rehydrate`, timeout: 15 })
const mine = { type: 'command', command: 'echo compacted >> ~/compact.log' }
const myStart = { matcher: 'startup', hooks: [{ type: 'command', command: 'echo hi' }] }
const myStop = { matcher: '*', hooks: [{ type: 'command', command: 'say done' }] }

describe('the hook set', () => {
  it('rehydrates on SessionStart(compact), not PostCompact; pairs resume with SessionEnd; runs the guard first', () => {
    const h = build(POSIX)
    expect(h.PostCompact).toBeUndefined()
    expect(of(h.SessionStart, 'compact')).toEqual([{ matcher: 'compact', hooks: [{ ...rehydrate(POSIX), timeout: 20 }] }])
    expect(of(h.SessionStart, 'resume')).toEqual([{ matcher: 'resume', hooks: [{ type: 'command', command: `${POSIX} hook-session-resume`, timeout: 3 }] }])
    expect(h.SessionEnd).toBeDefined()
    expect(h.PreToolUse[0].hooks[0].command).toBe(`${POSIX} hook-session-guard`)
  })
})

describe('hooks an older version left', () => {
  it('a fresh install adds every hook after the user\'s own', () => {
    const h = merge({ Stop: [myStop] })
    expect(h.Stop).toEqual([myStop, ...build(POSIX).Stop])
    expect(h.SessionStart).toEqual(build(POSIX).SessionStart)
  })

  it.each(LAUNCHERS)('a stale PostCompact rehydrate moves to SessionStart, and an emptied PostCompact goes — %s', (launcher) => {
    const old = { UserPromptSubmit: build(launcher).UserPromptSubmit, PostCompact: [{ matcher: 'auto|manual', hooks: [rehydrate(launcher)] }], SessionStart: [myStart] }
    const h = merge(old, launcher)
    expect(h.PostCompact).toBeUndefined()
    expect(h.SessionStart).toEqual([myStart, ...build(launcher).SessionStart])
    expect(h.UserPromptSubmit).toEqual(build(launcher).UserPromptSubmit)
  })

  it('a user hook sharing an entry with it, and one in another PostCompact entry, stay', () => {
    const other = { matcher: 'auto', hooks: [mine] }
    expect(merge({ PostCompact: [{ matcher: 'auto|manual', hooks: [rehydrate(POSIX), mine] }, other] }).PostCompact)
      .toEqual([{ matcher: 'auto|manual', hooks: [mine] }, other])
  })

  it('an install with SessionEnd but no resume hook gets one, once, after the user\'s hook', () => {
    const all = build(POSIX)
    const old = { SessionStart: [myStart, ...of(all.SessionStart, 'compact')], SessionEnd: all.SessionEnd }
    const once = merge(old), twice = merge(once)
    expect(of(once.SessionStart, 'resume')).toHaveLength(1)
    expect(once.SessionStart[0]).toEqual(myStart)
    expect(twice).toEqual(once)
  })

  it.each(LAUNCHERS)('#1303: three runs leave the hooks of one — %s', (launcher) => {
    expect(merge(merge(merge({}, launcher), launcher), launcher)).toEqual(build(launcher))
  })

  it('a rehydrate written in another case and spacing is recognised', () => {
    const shim = 'C:\\Users\\U\\.plur\\bin\\plur-hook.cmd'
    const h = merge({ SessionStart: [{ matcher: 'compact', hooks: [{ type: 'command', command: `"${shim}" HOOK-INJECT  --REHYDRATE` }] }] }, shim)
    expect(of(h.SessionStart, 'compact')).toEqual(of(build(shim).SessionStart, 'compact'))
  })

  it.each([
    ['a look-alike script in PLUR\'s folder', { type: 'command', command: 'pwsh ~/.plur/bin/plur-hook-backup.ps1 hook-inject' }],
    ['another plur command', { type: 'command', command: 'npx @plur-ai/cli doctor >> ~/log' }],
    ['a prompt hook', { type: 'prompt', prompt: 'be nice' }],
    ['an agent hook', { type: 'agent', agent: 'x' }],
  ])('%s is the user\'s and stays', (_name, hook) => {
    expect(merge({ PostCompact: [{ matcher: 'auto', hooks: [hook] }] }).PostCompact).toEqual([{ matcher: 'auto', hooks: [hook] }])
  })
})

describe('Windows exec-form hooks (#1270)', () => {
  const NODE = 'C:\\Program Files\\nodejs\\node.exe'
  const ENTRY = 'C:\\npm\\node_modules\\@plur-ai\\cli\\dist\\index.js'
  const exec = (...args: string[]) => ({ type: 'command', command: NODE, args: [ENTRY, ...args], timeout: 15 })
  const userNode = { type: 'command', command: NODE, args: ['C:\\scripts\\mine.js', 'hook-inject'] }
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE }
  let home: string
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'plur-exec-'))
    process.env.HOME = home; process.env.USERPROFILE = home
    mkdirSync(join(home, '.plur', 'bin'), { recursive: true })
    writeFileSync(join(home, '.plur', 'bin', 'plur-hook.meta.json'), JSON.stringify({ entrypoints: [ENTRY] }))
  })
  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
    rmSync(home, { recursive: true, force: true })
  })

  it('are replaced, not doubled; a stale PostCompact one goes, and a user node hook beside it stays', () => {
    const h = merge({
      UserPromptSubmit: [{ hooks: [exec('hook-inject')] }, { hooks: [userNode] }],
      PostCompact: [{ matcher: 'auto|manual', hooks: [exec('hook-inject', '--rehydrate'), userNode] }],
    })
    expect(h.UserPromptSubmit).toEqual([{ hooks: [userNode] }, ...build(POSIX).UserPromptSubmit])
    expect(h.PostCompact).toEqual([{ matcher: 'auto|manual', hooks: [userNode] }])
  })
})

describe('instruction sections an older version left', () => {
  let dir: string, path: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'plur-section-')); path = join(dir, 'CLAUDE.md') })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  const section = SHIPPED_PLUR_SECTIONS.find(s => s.includes(PLUR_INSTRUCTIONS_MARKER) && s.includes('A PreToolUse guard enforces'))!
  const write = (input: string) => { writeFileSync(path, input); return { status: writePlurSection(path, section, '# CLAUDE.md'), text: readFileSync(path, 'utf8') } }
  const headings = (md: string) => (md.replace(/^\uFEFF/, '').match(/^## PLUR Memory[ \t]*\r?$/gm) ?? []).length
  const VIA_MCP = readFileSync(join(__dirname, '..', '..', 'mcp', 'test', 'fixtures', 'mcp-claude-md-section-pre-v4.md'), 'utf8')
  const VIA_CLI = readFileSync(join(__dirname, 'fixtures', 'instructions-pre-v4', 'cli-claude-md-section.md'), 'utf8')

  it.each([['plur-mcp init', VIA_MCP], ['plur init', VIA_CLI]])('the section %s wrote is upgraded in place, once, with a backup, and the text around it stays', (_who, old) => {
    const input = `# Mine\n\nFirst.\n\n${old}\nNever deploy without approval.\n\n### Team rules\n\nX\n`
    const r = write(input)
    expect(r.status).toMatch(/^upgraded in .*backup: /)
    expect(headings(r.text)).toBe(1)
    expect(r.text.startsWith('# Mine\n\nFirst.\n\n')).toBe(true)
    expect(r.text).toContain('Never deploy without approval.\n\n### Team rules\n\nX\n')
    const backup = readdirSync(dir).filter(f => f.includes('.plur-backup-'))
    expect(backup.map(f => readFileSync(join(dir, f), 'utf8'))).toEqual([input])
    expect(writePlurSection(path, section, '# CLAUDE.md')).toMatch(/^already in/)
  })

  it.each([['plur-mcp init', VIA_MCP], ['plur init', VIA_CLI]])('one %s wrote and the user edited is kept, and the line says so', (_who, old) => {
    const edited = old.replace('### When corrected', 'Our own rule.\n\n### When corrected')
    const r = write(edited)
    expect(r.status).toContain('left 1 older "## PLUR Memory" section untouched')
    expect(r.text.startsWith(edited.trimEnd())).toBe(true)
  })

  it.each([
    ['a code block after it', `${VIA_CLI}\nRun:\n\n\`\`\`bash\n# install\nnpm i\n\`\`\`\n`, ['```bash\n# install\nnpm i\n```'], 1],
    ['only an example of it in a code block', '# Examples\n\n```md\n## PLUR Memory\nEXAMPLE\n```\n\nAFTER\n', ['```md\n## PLUR Memory\nEXAMPLE\n```\n\nAFTER'], 2],
    ['a byte order mark', `\uFEFF${VIA_CLI}\n## After\n\nKeep.\n`, ['## After\n\nKeep.'], 1],
    ['CRLF line ends', `# Mine\n\n${VIA_CLI}\n## After\n\nKeep.\n`.replace(/\n/g, '\r\n'), ['## After\r\n\r\nKeep.'], 1],
    ['two copies around user text', `${VIA_CLI}\n## User\n\nKEEP\n\n${VIA_CLI}`, ['## User\n\nKEEP'], 1],
    ['the marker named in user text', `${VIA_CLI}\nUse \`${PLUR_INSTRUCTIONS_MARKER}\` as a delimiter.\n`, [`Use \`${PLUR_INSTRUCTIONS_MARKER}\` as a delimiter.`], 1],
  ])('%s: the user\'s text stays and there is one current section', (_name, input, kept, count) => {
    const { text } = write(input)
    for (const k of kept) expect(text).toContain(k)
    expect(headings(text)).toBe(count)
    expect(text.startsWith('\uFEFF')).toBe(input.startsWith('\uFEFF'))
    if (input.includes('\r\n')) expect(text.replace(/\r\n/g, '')).not.toContain('\n')
  })
})
