/**
 * What happens when a policy extension is approved but cannot run.
 *
 * Decision taken for 0.25.0, open for the owner to reverse: the operations it
 * polices are refused, because carrying on without it would silently allow
 * what it was installed to stop. An ordinary extension that cannot run is
 * skipped with a warning. To reverse the decision, make {@link policyStandIn}
 * return null: nothing else decides this.
 */
import type { ExtensionHooks, HookName, PlurExtension } from './types.js'

/** The operations an extension can stop: saving, and serving memories. */
export interface Polices { write: boolean; serve: boolean }

/** `beforeWrite` polices saves; `filterServed`, and a `beforeServe` registered as policy, police what is served. */
export function policesOf(hooks: readonly string[], beforeServeMode: unknown): Polices {
  return {
    write: hooks.includes('beforeWrite'),
    serve: hooks.includes('filterServed') || (hooks.includes('beforeServe') && beforeServeMode === 'policy'),
  }
}

/** The hooks an extension object really registers. */
export function registeredHooks(extension: PlurExtension): HookName[] {
  const hooks = (extension.hooks ?? {}) as Record<string, unknown>
  const names: HookName[] = ['beforeWrite', 'afterWrite', 'beforeServe', 'rank', 'filterServed', 'afterServe', 'outcome', 'sessionStart', 'sessionEnd']
  return names.filter(name => typeof hooks[name] === 'function')
}

/**
 * The extension that takes the place of one that cannot run: it refuses what
 * the missing one polices, naming it and how to switch it off. Null when the
 * missing one polices nothing, so it is only skipped.
 */
export function policyStandIn(missing: { name: string; version: string; polices: Polices }, why: string): PlurExtension | null {
  const { name, version, polices } = missing
  if (!polices.write && !polices.serve) return null
  // The way out comes before the cause: a report cuts a long reason at its end.
  const reason = `extension "${name}" decides this and is not running. To go on without it, run in a terminal: plur extensions disable ${name}. Why it is not running: ${why}`
  const hooks: ExtensionHooks = {}
  if (polices.write) hooks.beforeWrite = () => ({ allow: false, reason })
  if (polices.serve) hooks.beforeServe = () => { throw new Error(reason) }
  return { apiVersion: 1, name, version, hooks, beforeServeMode: 'policy' }
}
