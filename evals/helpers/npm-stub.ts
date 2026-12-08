// A stand-in for npm that records every time PLUR asks it something.
//
// The MCP server's update check runs `node npm-cli.js view ...` in a child
// process, which setup.ts and a blocked `fetch` cannot see. PLUR looks for the
// npm that started it (npm_execpath), then the one beside Node, then PATH, so
// the stand-in is put in the first place and at the front of PATH.
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'

export interface NpmStub {
  /** Set these on a child process; `install()` sets them on this one. */
  env: { npm_execpath: string; PATH: string }
  install(): void
  /** The arguments of every call so far. */
  asked(): string[]
  /** How many calls have been answered. */
  answered(): number
  /** Wait until every call has been answered and none came for `quietMs`; gives up after `ms`. */
  settle(quietMs?: number, ms?: number): Promise<void>
  restore(): void
}

/** `offline`: fails as npm does with no internet. Otherwise: the version npm says is the latest. */
export function npmStub(answer: 'offline' | string): NpmStub {
  const dir = mkdtempSync(join(tmpdir(), 'plur-eval-npm-'))
  const script = join(dir, 'npm-cli.js'), log = join(dir, 'asked.log')
  const reply = answer === 'offline'
    ? `process.stdout.write(JSON.stringify({ error: { code: 'ENOTFOUND', summary: 'request to https://registry.npmjs.org/ failed, reason: getaddrinfo ENOTFOUND registry.npmjs.org' } })); process.exitCode = 1`
    : `process.stdout.write(${JSON.stringify(JSON.stringify(answer))})`
  writeFileSync(join(dir, 'package.json'), '{"type":"commonjs"}')
  writeFileSync(script, `#!/usr/bin/env node
const fs = require('fs')
fs.appendFileSync(${JSON.stringify(log)}, 'asked ' + process.argv.slice(2).join(' ') + '\\n')
${reply}
fs.appendFileSync(${JSON.stringify(log)}, 'answered\\n')
`, { mode: 0o755 })
  symlinkSync(script, join(dir, 'npm'))
  const env = { npm_execpath: script, PATH: `${dir}${delimiter}${process.env.PATH ?? ''}` }
  const saved = { npm_execpath: process.env.npm_execpath, PATH: process.env.PATH }
  const lines = () => existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : []
  const asked = () => lines().filter(l => l.startsWith('asked ')).map(l => l.slice(6))
  const answered = () => lines().filter(l => l === 'answered').length
  return {
    env, asked, answered,
    install() { Object.assign(process.env, env) },
    async settle(quietMs = 1000, ms = 15_000) {
      const end = Date.now() + ms
      let seen = lines().length, since = Date.now()
      while (Date.now() < end) {
        await new Promise(r => setTimeout(r, 50))
        const n = lines().length
        if (n !== seen) { seen = n; since = Date.now() }
        if (answered() === asked().length && Date.now() - since >= quietMs) return
      }
    },
    restore() {
      for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
      rmSync(dir, { recursive: true, force: true })
    },
  }
}
