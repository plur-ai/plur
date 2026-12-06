// `plur doctor` names pending migrations and is not ok while there are any (#1170).
import { afterEach, beforeEach, expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { runCli } from './helpers/spawn.js'
import { builtCliPath } from './helpers/built-cli.js'

const CLI = builtCliPath(join(__dirname, '..'))
let home: string
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'plur-doctor-1170-')); mkdirSync(join(home, '.plur')) })
afterEach(() => rmSync(home, { recursive: true, force: true }))

it('doctor on a store with pending migrations says so, with the command', () => {
  writeFileSync(join(home, '.plur', 'engrams.yaml'), 'engrams:\n  - id: ENG-2026-0105-001\n    statement: Deploy on Mondays\n    type: behavioral\n    scope: global\n    status: active\n')
  writeFileSync(join(home, '.plur', 'config.yaml'), 'schema_version: 0\n')
  const r = runCli(process.execPath, [CLI, 'doctor', '--no-handshake', '--json'], {
    encoding: 'utf-8', cwd: home, input: '',
    env: { ...process.env, HOME: home, USERPROFILE: home, PLUR_PATH: join(home, '.plur'), PLUR_DISABLE_EMBEDDINGS: '1' },
  })
  const report = JSON.parse(r.stdout as string)
  expect(report.upkeep.schema.ok).toBe(false)
  expect(report.upkeep.schema.detail).toMatch(/^schema 0 of \d+ — \d+ migration\(s\) pending\. Run: plur migrate up$/)
  expect(report.overall).toBe('fail')
}, 60_000)
