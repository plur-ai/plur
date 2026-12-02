/**
 * #2003 — one scope-name rule, and the operator's default scope (PLUR_SCOPE).
 *
 * The rule: a scope names somewhere PLUR can put an engram without a store
 * entry when it is `local`, `global`, `project:<name>`, `user:<name>` or
 * `agent:<name>` (case as written). Any other scope must be a configured
 * store's scope. Learn already writes `agent:<name>` and `user:<name>` to this
 * machine (they are personal, `isPersonalScope`); rescope, forget and feedback
 * refused them. Now every target check uses the same helper.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import yaml from 'js-yaml'
import { Plur, isStorelessScope, operatorScopeProblem } from '../src/index.js'

describe('isStorelessScope — the one scope-name rule', () => {
  it.each(['local', 'global', 'project:app', 'project:example/app', 'user:alice', 'user:acme:alice', 'agent:hermes-1'])(
    'accepts %s',
    s => expect(isStorelessScope(s)).toBe(true),
  )
  it.each(['Global', 'LOCAL', 'Agent:bot', 'agent:', 'user:', 'project:', 'agent:has space', 'group:eng', 'team:x',
    'fooo', '', 'primary'])(
    'refuses %j',
    s => expect(isStorelessScope(s)).toBe(false),
  )
})

describe('targets follow the rule', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'plur-scope-rule-')) })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

  it('rescope moves an engram to agent:<name> and user:<name> in place', async () => {
    const plur = new Plur({ path: dir })
    const a = await plur.learn('rescope to an agent scope', { scope: 'global' })
    const b = await plur.learn('rescope to a user scope', { scope: 'global' })
    const ra = await plur.rescope(a.id, 'agent:hermes-1')
    const rb = await plur.rescope(b.id, 'user:alice')
    expect(ra.results[0]).toMatchObject({ status: 'rescoped', to_scope: 'agent:hermes-1', new_id: a.id })
    expect(rb.results[0]).toMatchObject({ status: 'rescoped', to_scope: 'user:alice', new_id: b.id })
  })

  it('rescope still refuses a mistyped family and names the families it accepts', async () => {
    const plur = new Plur({ path: dir })
    const e = await plur.learn('rescope typo', { scope: 'global' })
    await expect(plur.rescope(e.id, 'Agent:hermes-1')).rejects.toThrow(
      /Valid targets: local, global, project:\*, user:\*, agent:\*/,
    )
    await expect(plur.rescope(e.id, 'group:unconfigured')).rejects.toThrow(/no configured store matches/)
  })

  it('forget and feedback accept an agent:<name> scope that learn wrote', async () => {
    const plur = new Plur({ path: dir })
    const e = await plur.learn('agent scoped engram for feedback and forget', { scope: 'agent:hermes-1' })
    await expect(plur.feedback(e.id, 'positive', 'agent:hermes-1')).resolves.not.toThrow()
    await expect(plur.forget(e.id, 'done', { scope: 'agent:hermes-1' })).resolves.not.toThrow()
  })
})

describe('PLUR_SCOPE — the operator default scope', () => {
  let dir: string
  const saved = process.env.PLUR_SCOPE
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'plur-operator-scope-'))
    delete process.env.PLUR_SCOPE
  })
  afterEach(() => {
    if (saved === undefined) delete process.env.PLUR_SCOPE
    else process.env.PLUR_SCOPE = saved
    rmSync(dir, { recursive: true, force: true })
  })

  it('unset: an unscoped write keeps today\'s default', async () => {
    const plur = new Plur({ path: dir })
    const e = await plur.learn('no operator scope here')
    expect(e.scope).toBe('global')
  })

  it('set: an unscoped write lands in it', async () => {
    process.env.PLUR_SCOPE = 'agent:hermes-1'
    const plur = new Plur({ path: dir })
    const e = await plur.learn('operator scoped write')
    expect(e.scope).toBe('agent:hermes-1')
    const routed = await plur.learnRouted('operator scoped routed write')
    expect(routed.scope).toBe('agent:hermes-1')
  })

  it('is read once, when the instance starts', async () => {
    process.env.PLUR_SCOPE = 'agent:hermes-1'
    const plur = new Plur({ path: dir })
    process.env.PLUR_SCOPE = 'global'
    const e = await plur.learn('read once')
    expect(e.scope).toBe('agent:hermes-1')
  })

  it('a session scope set later does not replace it', async () => {
    process.env.PLUR_SCOPE = 'agent:hermes-1'
    const plur = new Plur({ path: dir })
    plur.setSessionScope('project:elsewhere')
    const e = await plur.learn('session scope cannot move the default')
    expect(e.scope).toBe('agent:hermes-1')
  })

  it('an explicit scope on one write is still that write\'s scope', async () => {
    process.env.PLUR_SCOPE = 'agent:hermes-1'
    const plur = new Plur({ path: dir })
    const e = await plur.learn('explicit wins for this write', { scope: 'project:app' })
    expect(e.scope).toBe('project:app')
  })

  it('a configured store scope is accepted', async () => {
    writeFileSync(join(dir, 'config.yaml'), yaml.dump({
      index: false,
      stores: [{ path: join(dir, 'team.yaml'), scope: 'group:acme/eng', shared: true }],
    }))
    process.env.PLUR_SCOPE = 'group:acme/eng'
    const plur = new Plur({ path: dir })
    expect(operatorScopeProblem('group:acme/eng', plur.config.stores ?? [])).toBeNull()
  })

  it('a name outside the rule refuses the unscoped write rather than falling back to global', async () => {
    process.env.PLUR_SCOPE = 'Global'
    const plur = new Plur({ path: dir })
    await expect(plur.learn('must not land in global')).rejects.toThrow(/PLUR_SCOPE/)
    expect((await plur.list()).length).toBe(0)
    // An explicit scope does not depend on the operator default.
    const e = await plur.learn('explicit is fine', { scope: 'local' })
    expect(e.scope).toBe('local')
  })

  it('operatorScopeProblem uses the same rule', () => {
    expect(operatorScopeProblem('agent:hermes-1', [])).toBeNull()
    expect(operatorScopeProblem('group:unconfigured', [])).toMatch(/Valid: local, global, project:\*, user:\*, agent:\*/)
  })
})
