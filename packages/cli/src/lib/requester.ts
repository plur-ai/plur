import type { Requester } from '@plur-ai/core'

/** `--as <person>` and `--roles a,b`: who is asking, for memories that name their readers. Neither: the instance's own (`PLUR_AS`, the configured identity). */
export function takeRequester(args: readonly string[]): Requester | undefined {
  const end = args.indexOf('--')
  const flags = end === -1 ? args : args.slice(0, end)
  const value = (flag: string): string | undefined => { const i = flags.indexOf(flag); return i === -1 ? undefined : flags[i + 1] }
  const principal = value('--as')
  const roles = value('--roles')?.split(',').map(r => r.trim()).filter(Boolean)
  return principal || roles ? { ...(principal ? { principal } : {}), ...(roles ? { roles } : {}) } : undefined
}
