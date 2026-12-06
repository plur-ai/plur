// `plur audit --source hermes` reads Hermes's own memory files (#1143).
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { builtCliPath } from './helpers/built-cli.js'

const CLI = builtCliPath(join(__dirname, '..'))
let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'plur-audit-hermes-')) })
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const run = (...args: string[]) => execFileSync(process.execPath, [CLI, ...args, '--path', join(dir, 'store')], {
  encoding: 'utf8', env: { ...process.env, HERMES_HOME: join(dir, 'hermes'), PLUR_DISABLE_EMBEDDINGS: '1' },
})

it('lists every entry of MEMORY.md and USER.md with a classification', () => {
  mkdirSync(join(dir, 'hermes/memories'), { recursive: true })
  writeFileSync(join(dir, 'hermes/memories/MEMORY.md'), 'Open the EventLog as winston\n§\nTwo lines\r\nof one entry\n')
  writeFileSync(join(dir, 'hermes/memories/USER.md'), 'Prefers short answers')
  run('learn', 'The EventLog is never opened as another principal such as winston', '--json')
  const report = JSON.parse(run('audit', '--source', 'hermes', '--json'))
  expect(report).toMatchObject({ source: 'hermes', scanned: 3 })
  expect(report.findings.map((f: any) => [f.entry.source, f.entry.description])).toEqual([
    ['hermes:MEMORY.md', 'Open the EventLog as winston'], ['hermes:MEMORY.md', 'Two lines of one entry'], ['hermes:USER.md', 'Prefers short answers'],
  ])
  expect(report.findings[0].matchedEngrams).toHaveLength(1)
  for (const f of report.findings) expect(f.classification).toBeTruthy()
}, 60_000)

it('without Hermes memory it says where it looked', () => {
  const out = run('audit', '--source', 'hermes')
  expect(out).toContain(join(dir, 'hermes', 'memories'))
  expect(out).not.toContain('stub')
}, 60_000)
