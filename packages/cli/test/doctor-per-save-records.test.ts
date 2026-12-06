/** `plur doctor` tells someone who still has `provenance.generate: always` that nothing writes those records. */
import { afterEach, expect, it, vi } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { printText } from '../src/commands/doctor.js'
import { builtCliPath } from './helpers/built-cli.js'

let home: string
afterEach(() => rmSync(home, { recursive: true, force: true }))

it('warns in text and in JSON, and says nothing for another setting', () => {
  home = mkdtempSync(join(tmpdir(), 'plur-doctor-records-'))
  const doctor = (generate: string, ...args: string[]): string => {
    writeFileSync(join(home, 'config.yaml'), `backend: yaml\nembeddings:\n  enabled: false\nprovenance:\n  generate: ${generate}\n`)
    const env = { ...process.env, HOME: home, USERPROFILE: home, PLUR_PATH: home, PLUR_DISABLE_EMBEDDINGS: '1', PLUR_NO_UPDATE_CHECK: '1', PLUR_EXTENSIONS: '' }
    return spawnSync(process.execPath, [builtCliPath(join(__dirname, '..')), 'doctor', '--no-handshake', ...args], { cwd: home, env, encoding: 'utf8' }).stdout
  }
  const report = JSON.parse(doctor('always', '--json'))
  expect(report.perSaveRecords).toContain('plur extensions approve plur-provenance')
  let text = ''
  const write = vi.spyOn(process.stdout, 'write').mockImplementation(chunk => { text += String(chunk); return true })
  const log = vi.spyOn(console, 'log').mockImplementation((...a) => { text += `${a.join(' ')}\n` })
  try { printText(report) } finally { write.mockRestore(); log.mockRestore() }
  expect(text).toMatch(/! Provenance records: .*plur extensions add plur-provenance/)
  expect(JSON.parse(doctor('never', '--json')).perSaveRecords).toBeUndefined()
}, 120_000)
