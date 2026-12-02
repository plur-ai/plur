/**
 * #2003 — the CLI applies core's one scope-name rule, and PLUR_SCOPE.
 * `plur rescope --to agent:<name>` used to refuse a scope `plur learn` writes.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { execFileSync } from 'child_process'
import { builtCliPath } from './helpers/built-cli.js'

const CLI = builtCliPath(join(__dirname, '..'))

describe('plur CLI and the scope-name rule (#2003)', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'plur-cli-scope-rule-')) })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

  function run(args: string[], env: Record<string, string | undefined> = {}): string {
    const childEnv: NodeJS.ProcessEnv = { ...process.env, ...env }
    for (const [k, v] of Object.entries(env)) if (v === undefined) delete childEnv[k]
    return execFileSync('node', [CLI, ...args, '--path', dir, '--json'], {
      encoding: 'utf-8', timeout: 20000, env: childEnv,
    }).trim()
  }

  it('rescope --to agent:<name> moves the engram in place', () => {
    const id = JSON.parse(run(['learn', 'cli agent rescope', '--scope', 'global'], { PLUR_SCOPE: undefined })).id
    const out = JSON.parse(run(['rescope', id, '--to', 'agent:hermes-1']))
    expect(out.success).toBe(true)
    expect(out.results[0]).toMatchObject({ id, status: 'rescoped', to_scope: 'agent:hermes-1' })
  })

  it('learn without --scope lands in PLUR_SCOPE', () => {
    const e = JSON.parse(run(['learn', 'cli operator scope write'], { PLUR_SCOPE: 'agent:hermes-1' }))
    expect(e.scope).toBe('agent:hermes-1')
  })

  it('learn without --scope and without PLUR_SCOPE keeps global', () => {
    const e = JSON.parse(run(['learn', 'cli no operator scope'], { PLUR_SCOPE: undefined }))
    expect(e.scope).toBe('global')
  })

  it('a PLUR_SCOPE outside the rule fails the unscoped write', () => {
    let failed = false
    try {
      run(['learn', 'cli bad operator scope'], { PLUR_SCOPE: 'Agent:hermes-1' })
    } catch (err: any) {
      failed = true
      expect(String(err.stdout ?? '') + String(err.stderr ?? '')).toMatch(/PLUR_SCOPE/)
    }
    expect(failed).toBe(true)
    const listed = JSON.parse(run(['list'], { PLUR_SCOPE: undefined }))
    expect((listed.engrams ?? listed).length).toBe(0)
  })
})
