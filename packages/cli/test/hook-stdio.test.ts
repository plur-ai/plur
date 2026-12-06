import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, realpathSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { pathToFileURL } from 'url'
import { runCli } from './helpers/spawn.js'
import { builtCliPath } from './helpers/built-cli.js'

const CLI = builtCliPath(join(__dirname, '..'))

/** What a hook reads from stdin and leaves on stdout (#1437, #1438, #1448, #1490). */
describe('hook input and output', () => {
  let dir: string
  let env: NodeJS.ProcessEnv

  beforeAll(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'plur-hook-stdio-')))
    mkdirSync(join(dir, 'tmp'))
    mkdirSync(join(dir, '.plur'))
    writeFileSync(join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { plur: { command: 'plur-mcp' } } }))
    env = { ...process.env, HOME: dir, USERPROFILE: dir, TMPDIR: join(dir, 'tmp'), PLUR_PATH: join(dir, '.plur'), PLUR_DISABLE_EMBEDDINGS: '1' }
    delete env.CLAUDE_SESSION_ID
  })
  afterAll(() => { rmSync(dir, { recursive: true, force: true }) })

  const run = (args: string[], input: string, node: string[] = []) =>
    runCli('node', [...node, CLI, ...args], { input, encoding: 'utf-8', timeout: 60_000, env, cwd: dir })

  it('a hook that writes its JSON and then throws still delivers it through a slow pipe', () => {
    // macOS hands a pipe write to the OS later; Linux does it at once. The preload plays macOS here.
    const preload = join(dir, 'slow-pipe.mjs')
    writeFileSync(preload, `
      const real = process.stdout.write.bind(process.stdout)
      let queue = Promise.resolve()
      process.stdout.write = (chunk, enc, cb) => {
        const done = typeof enc === 'function' ? enc : cb
        queue = queue.then(() => new Promise(r => setTimeout(() => real(chunk, () => { done?.(); r() }), chunk ? 300 : 0)))
        if (chunk) throw new Error('thrown after the write')
        return false
      }
    `)
    const r = run(['hook-correction-detect'], JSON.stringify({ prompt: 'no, from now on always use pnpm', cwd: dir }), ['--import', pathToFileURL(preload).href])
    expect(r.stderr).toContain('thrown after the write')
    expect(r.status).toBe(0)
    expect(JSON.parse(r.stdout).hookSpecificOutput.hookEventName).toBe('UserPromptSubmit')
  }, 90_000)

  it('hook-observe prints nothing', () => {
    const input = JSON.stringify({ session_id: 's', cwd: dir, tool_name: 'Bash', tool_input: { command: 'ls' } })
    for (const args of [['hook-observe'], ['hook-observe', '--post'], ['hook-observe', '--failure']]) {
      const r = run(args, input)
      expect(r.stdout, args.join(' ')).toBe('')
      expect(r.status).toBe(0)
    }
  }, 90_000)

  it.each(['hook-inject', 'hook-session-guard', 'hook-session-mark', 'hook-session-end', 'hook-learn-check', 'hook-observe',
    'hook-correction-detect', 'hook-revert-detect'])('%s: a payload that is not an object is an empty payload, not an error', hook => {
    for (const input of ['null', '[]', '"text"', '7', '{broken', '']) {
      const r = run([hook], input)
      expect(r.stderr, `${hook} ${input}`).not.toContain('failed:')
      expect(r.status, `${hook} ${input}`).toBe(0)
    }
  }, 180_000)
})
