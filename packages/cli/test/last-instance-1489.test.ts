// In the built CLI the dispatcher and the commands see one Plur instance (#1489).
import { afterEach, beforeEach, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import { runCli } from './helpers/spawn.js'
import { builtCliPath } from './helpers/built-cli.js'
import { isolatedHomeEnv } from './helpers/isolated-env.js'

const CLI = builtCliPath(join(__dirname, '..'))
let home: string
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'plur-1489-')) })
afterEach(() => rmSync(home, { recursive: true, force: true }))

it('the dispatcher\'s copy of the module sees the instance a command made', () => {
  // dist/plur-*.js is what dist/index.js imports; dist/commands/ has its own copy.
  const probe = join(home, 'probe.mjs')
  writeFileSync(probe, `
    import { readdirSync, readFileSync } from 'fs'
    const dist = ${JSON.stringify(dirname(CLI))}
    const of = (dir, test) => dir + '/' + readdirSync(dir).find(f => test(f, f.endsWith('.js') ? readFileSync(dir + '/' + f, 'utf8') : ''))
    const { createPlur } = await import(of(dist + '/commands', (f, t) => f.startsWith('chunk-') && t.includes('function createPlur(')))
    createPlur({ path: ${JSON.stringify(join(home, '.plur'))} }, { readonly: true })
    const { getLastPlurInstance } = await import(of(dist, f => f.startsWith('plur-') && f.endsWith('.js')))
    console.log(getLastPlurInstance() ? 'SEEN' : 'NULL')
  `)
  const r = runCli(process.execPath, [probe], { encoding: 'utf-8', cwd: home, env: { ...isolatedHomeEnv(home), PLUR_DISABLE_EMBEDDINGS: '1' }, input: '' })
  expect(r.stdout, String(r.stderr)).toContain('SEEN')
}, 60_000)
