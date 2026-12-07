/**
 * A home on a drive that keeps no file modes (a Windows drive mounted in WSL):
 * every folder reads 0777 whatever chmod does, so no folder there is private.
 * The folder question is still asked, and memory still loads.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { folderCodeFallbackDir } from '@plur-ai/core'
import { runCli } from './helpers/spawn.js'
import { builtCliPath } from './helpers/built-cli.js'
import { isolatedHomeEnv } from './helpers/isolated-env.js'

const CLI = builtCliPath(join(__dirname, '..'))
const FS = join(__dirname, 'setup', 'no-modes-fs.mjs')
let base: string, home: string, store: string, work: string, codes: string
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'plur-mounted-')))
  home = join(base, 'home'); store = join(home, '.plur'); work = join(home, 'work')
  for (const d of [store, join(home, 'tmp'), join(work, '.git')]) mkdirSync(d, { recursive: true })
  writeFileSync(join(store, 'config.yaml'), 'embeddings:\n  enabled: false\nindex: false\n')
  codes = folderCodeFallbackDir(store)!
  expect(cli(['learn', 'At the general session start the okapi linker is slow', '--scope', 'global'], { cwd: home }).status).toBe(0)
})
afterEach(() => { rmSync(base, { recursive: true, force: true }); rmSync(codes, { recursive: true, force: true }) })

function cli(args: string[], o: { input?: unknown; cwd?: string; noModes?: string[] } = {}) {
  return runCli(process.execPath, ['--import', FS, CLI, ...args], {
    encoding: 'utf-8', cwd: o.cwd ?? work, input: o.input ? JSON.stringify(o.input) : '',
    env: { ...isolatedHomeEnv(home), TMPDIR: join(home, 'tmp'), PLUR_HOOK_HYBRID: 'off', NO_MODES: [base, ...(o.noModes ?? [])].join(':') },
  })
}
const HOOKS = ['hook-inject', 'hook-codex-inject', 'hook-cursor-session-start', 'hook-agy-pre-invocation']
const ask = (hook: string, noModes?: string[], id = `mounted-${hook}`) => cli([hook], { noModes, input: {
  session_id: id, conversation_id: id, conversationId: id, cwd: work, workspace_roots: [work], workspacePaths: [work], invocationNum: 0,
  hook_event_name: 'UserPromptSubmit', prompt: 'which linker is slow, the okapi one?',
} })

describe.skipIf(process.platform === 'win32')('home on a drive that keeps no file modes', { timeout: 120_000 }, () => {
  it.each(HOOKS)('%s asks, and the answer it offers works once', hook => {
    const r = ask(hook)
    expect(r.stdout, r.stderr).toContain('no decision for this folder yet')
    expect(r.stdout).not.toContain('okapi linker is slow')
    const nonce = /--on --nonce ([0-9a-f]{32})/.exec(r.stdout)![1]
    expect(cli(['folders', 'set', work, '--on', '--nonce', nonce]).status).toBe(0)
    expect(readFileSync(join(store, 'folders.yaml'), 'utf8')).toMatch(/^ +plur: '?on'?$/m)
    expect(cli(['folders', 'set', work, '--off', '--nonce', nonce]).status).toBe(1)
  })

  it.each(HOOKS)('%s asks without a code when no private place exists, once, and no agent can answer for the owner', hook => {
    const r = ask(hook, [codes])
    expect(r.stdout, r.stderr).toContain('no decision for this folder yet')
    expect(r.stdout).toContain(`folders set ${work} --on`)
    expect(r.stdout).toContain('in a terminal')
    expect(r.stdout).not.toContain('--nonce')
    expect(cli(['folders', 'set', work, '--on'], { noModes: [codes] }).status).toBe(1)
    expect(existsSync(join(store, 'folders.yaml'))).toBe(false)
    if (hook === 'hook-inject') expect(ask(hook, [codes]).stdout).not.toContain('no decision for this folder yet')
  })

  it.each(HOOKS)('%s still loads memory in a folder that is on', hook => {
    writeFileSync(join(store, 'folders.yaml'), `version: 1\nfolders:\n  - path: ${work}\n    plur: on\n`)
    const r = ask(hook, [codes])
    expect(r.stdout, r.stderr).toContain('okapi linker is slow')
  })

  it('the session\'s codes are removed when it ends', () => {
    ask('hook-inject')
    expect(readdirSync(codes)).toHaveLength(1)
    cli(['hook-session-end'], { input: { session_id: 'mounted-hook-inject', cwd: work } })
    expect(readdirSync(codes)).toHaveLength(0)
  })
})
