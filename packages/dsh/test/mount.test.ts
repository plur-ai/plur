/**
 * Mounting the plugin the way DeepSeek Harness actually mounts it.
 *
 * Every other suite calls `apply(ctx, config, plur)` directly. That bypasses
 * Cordis's dependency machinery entirely — and Cordis THROWS on merely reading a
 * service that the plugin did not declare in `inject`. A `typeof ctx.skills?.x`
 * guard cannot save you, because the property access throws before the guard
 * runs.
 *
 * That is not hypothetical: it took down a real `dsh --profile test` boot with
 * `cannot get property "skills" without inject`, after 189 green tests, a clean
 * typecheck, a passing conformance suite, and a successful `dsh plugin add`.
 * Booting for real was the only thing that caught it.
 *
 * These tests mount through `ctx.plugin()` so the inject contract is enforced.
 */
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'
import { describe, expect, it } from 'vitest'
import * as plugin from '../src/index.js'
import { cfg } from './helpers/config.js'
import { withToolExecutor } from './helpers/host.js'

const settle = () => new Promise(r => setTimeout(r, 300))

describe('mounting through ctx.plugin(), as dsh does', () => {
  it('activates on a base composition without throwing', async () => {
    const ctx = new Context() as Context & Record<string, any>
    ctx.plugin(SystemPrompt, {})
    ctx.plugin(Tools, {})
    await withToolExecutor(ctx)
    const fiber = ctx.plugin(plugin, cfg())
    await expect(Promise.resolve(fiber)).resolves.toBeDefined()
    await settle()
    // Its work is visible: the tool registry accepted our definitions.
    expect(ctx.tools.get('plur_recall')).toBeDefined()
  })

  it('does NOT require a skills registry to be present', async () => {
    // The crash. A minimal profile composes no skill registry, and reading
    // ctx.skills without declaring it kills the whole boot.
    const ctx = new Context() as Context & Record<string, any>
    ctx.plugin(SystemPrompt, {})
    ctx.plugin(Tools, {})
    await withToolExecutor(ctx)
    ctx.plugin(plugin, cfg())
    await settle()
    expect(ctx.tools.get('plur_status')).toBeDefined()
  })

  it('does NOT require a command registry to be present', async () => {
    const ctx = new Context() as Context & Record<string, any>
    ctx.plugin(SystemPrompt, {})
    ctx.plugin(Tools, {})
    await withToolExecutor(ctx)
    ctx.plugin(plugin, cfg())
    await settle()
    expect(ctx.tools.get('plur_learn')).toBeDefined()
  })

  it('declares only the services it hard-requires', () => {
    // skills/commands must NOT be here — they mount via scoped ctx.inject(),
    // so the plugin still works on a profile that composes neither.
    expect(plugin.inject).toEqual(['systemPrompt', 'tools'])
  })

  it('mounts with injection disabled without touching the prompt', async () => {
    const ctx = new Context() as Context & Record<string, any>
    ctx.plugin(SystemPrompt, {})
    ctx.plugin(Tools, {})
    await withToolExecutor(ctx)
    ctx.plugin(plugin, cfg({ injectionMode: 'off' }))
    await settle()
    const assembled = await ctx.systemPrompt.assemble({})
    const names = (assembled.sections as Array<{ name: string }>).map(s => s.name)
    expect(names).not.toContain('plur:memory')
  })

  it('an invalid config stops the plugin activating, rather than half-mounting it', async () => {
    // Cordis does not throw here — it declines to activate the entry. Verified
    // against the real container: a bad config leaves the tool registry empty
    // rather than registering a partially configured plugin.
    const ctx = new Context() as Context & Record<string, any>
    ctx.plugin(SystemPrompt, {})
    ctx.plugin(Tools, {})
    await withToolExecutor(ctx)
    // Raw, NOT through cfg(): the helper runs the same schema and would throw
    // here, testing the helper instead of the container. dsh hands Cordis
    // whatever is in the user's config file, so that is what goes in.
    ctx.plugin(plugin, { timeoutMs: 0 } as never)
    await settle()
    expect(ctx.tools.get('plur_recall')).toBeUndefined()
  })

  // The /plur-memory + real-command-registry case lives in
  // host-conformance.test.ts, which boots the REAL @deepseek-ai/dsh-commands
  // rather than a hand-written Service. A fake registry here accepted whatever
  // shape we passed, which is precisely how `execute` (the wrong field) shipped.
})
