import { confirmOwner, isForgetNeedsOwnerError, plurCommand } from '@plur-ai/core'
import { withLockedConfirmation } from '../lib/locked-confirm.js'
import { createPlur, type GlobalFlags } from '../plur.js'
import { shouldOutputJson, outputJson, outputText, outputInfo, exit } from '../output.js'

/**
 * Flags this command accepts. `forget` RETIRES a memory, so the dispatcher
 * `exit(1)`s on any unlisted flag rather than going ahead with a silent
 * misunderstanding. Every flag the parser below handles must be listed here.
 */
export const FLAGS_WITH_VALUES = ['--reason', '--store', '--scope', '--matching', '--ids', '--lift']

export const FLAGS = ['--search', '--reason', '--force', '--store', '--scope', '--matching', '--ids', '--all', '--suppressions', '--lift']

/** `warnings` only when there are any, so an ordinary retire prints what it always did. */
const withWarnings = (w: string[]): { warnings?: string[] } => w.length > 0 ? { warnings: w } : {}
/** A warning changes what the reader should do next — never suppressed by --quiet. */
const printWarnings = (w: string[]): void => { for (const line of w) outputText(`  Warning: ${line}`) }

const USAGE = `Usage: plur forget <id-or-search> [--search] [--reason <reason>] [--store <store>]
       plur forget --matching <value>                          list every memory that carries a value; changes nothing
       plur forget --matching <value> --ids <id,id> | --all    forget those (--all: the exact matches), and refuse the value from now on
       plur forget --suppressions | --lift <id>                show, or lift, what is refused`

/** Forget by content, and the list it leaves. */
async function runByContent(args: string[], flags: GlobalFlags): Promise<void> {
  const value = (flag: string): string | undefined => { const i = args.indexOf(flag); return i === -1 ? undefined : args[i + 1] }
  const json = shouldOutputJson(flags)
  if (args.includes('--suppressions')) {
    const list = createPlur(flags, { readonly: true }).suppressions()
    if (json) return outputJson({ suppressions: list, count: list.length })
    if (list.length === 0) return outputText('Nothing was forgotten by content.')
    for (const s of list) outputText(`${s.id}  ${s.status}  ${s.created_at.slice(0, 10)}  ${s.forgotten.length} forgotten, ${s.kept.length} kept`)
    return
  }
  const lift = value('--lift')
  if (lift !== undefined) {
    const plur = createPlur(flags)
    const answer = await confirmOwner({
      what: `Lifting ${lift}`,
      because: 'the owner asked for that value to stay forgotten',
      byHand: `Nothing was changed. Run this yourself in a terminal: ${plurCommand(['forget', '--lift', lift], { store: plur.getStorageRoot() }) ?? 'plur forget --lift <id>'}`,
      question: `Allow what ${lift} keeps out to be saved again? Type yes to continue: `,
    })
    if (!answer.confirmed) exit(1, answer.reason === 'refused' ? answer.refusal.message : `${lift} was not lifted: not confirmed.`)
    const lifted = plur.liftSuppression(lift)
    return json ? outputJson({ success: true, lifted }) : outputInfo(`Lifted ${lift}. What was forgotten stays forgotten; it can be saved again.`, flags)
  }
  const matching = value('--matching')
  if (!matching) exit(1, USAGE)
  const plur = createPlur(flags)
  const listed = value('--ids')?.split(',').map(s => s.trim()).filter(Boolean)
  const preview = await plur.forgetMatching(matching)
  const ids = args.includes('--all') ? preview.matches.filter(m => m.match === 'exact').map(m => m.id) : listed
  if (ids === undefined) {
    if (json) return outputJson({ dry_run: true, matches: preview.matches, count: preview.matches.length, effect: preview.effect })
    for (const m of preview.matches) outputText(`${m.match.padEnd(5)}  ${m.id}  ${m.statement}${m.locked ? ' [locked]' : ''}`)
    outputText(preview.matches.length === 0 ? 'No memory carries it.' : 'Nothing was changed. Choose with --ids <id,id>, or --all for the exact matches.')
    outputText(`${preview.effect} Only a fingerprint of the value is kept.`)
    return
  }
  const forget = (ownerConfirmed: boolean) => plur.forgetMatching(matching, { ids, ownerConfirmed })
  const result = await withLockedConfirmation(forget).catch(async err => {
    if (!isForgetNeedsOwnerError(err)) throw err
    const answer = await confirmOwner({
      what: 'Forgetting this by content', because: err.because,
      byHand: `${err.effect} Nothing was changed. Run the command yourself in a terminal.`,
      question: `${err.effect} Type yes to continue: `,
    })
    if (!answer.confirmed) exit(1, answer.reason === 'refused' ? answer.refusal.message : 'Nothing was changed: not confirmed.')
    return await forget(true)
  })
  if (result.failed.length > 0) process.exitCode = 1
  if (json) return outputJson({ success: result.failed.length === 0, forgotten: result.forgotten, failed: result.failed, suppression: result.suppression, effect: result.effect })
  outputInfo(result.effect, flags)
  for (const f of result.failed) outputText(`  Not retired where it is stored: ${f.id}: ${f.error}`)
}

export async function run(args: string[], flags: GlobalFlags): Promise<void> {
  if (args.some(a => ['--matching', '--suppressions', '--lift'].includes(a))) return await runByContent(args, flags)
  const plur = createPlur(flags)

  let target = ''
  let reason: string | undefined
  let scope: string | undefined
  let isSearch = false

  let i = 0
  while (i < args.length) {
    const arg = args[i]
    if (arg === '--reason' && i + 1 < args.length) { reason = args[++i]; i++ }
    else if (arg === '--store' || arg === '--scope') {
      // A dangling `--scope` must not become the target or be dropped: an
      // operator who typed it meant to disambiguate, and silently forgetting
      // that is how a scope-targeted retire turns into a first-match-wins one.
      if (i + 1 >= args.length || args[i + 1].trim() === '') exit(1, `${arg} requires a value\n${USAGE}`)
      if (scope !== undefined && scope !== args[i + 1]) exit(1, `--store and --scope name two different stores. Pass --store only.\n${USAGE}`)
      scope = args[++i]; i++
    }
    else if (arg === '--search') { isSearch = true; i++ }
    // Every forget from the command line is a full one; the flag is accepted and changes nothing.
    else if (arg === '--force') i++
    // `--` ends flag parsing: the next token is the target, verbatim, even when
    // it starts with `-`.
    else if (arg === '--') { if (!target && i + 1 < args.length) target = args[i + 1]; break }
    else if (!target) { target = arg; i++ }
    else { i++ }
  }

  if (!target) {
    exit(1, USAGE)
  }

  // If it looks like an ID (ENG-* or ABS-*), use direct forget
  // If --search flag or doesn't look like an ID, use search mode
  if (!isSearch && /^(ENG|ABS|META)-/.test(target)) {
    // With an explicit scope, let forget() do the resolving: rowForChange is
    // first-match-wins across stores, so on a colliding id it can return — and
    // this command would then echo as retired — an engram that is not the one
    // forget() acts on. Same rule as the MCP plur_forget handler.
    const engram = scope ? null : await plur.rowForChange(target)
    if (engram) {
      if (engram.status === 'retired') exit(1, `Already retired: ${target}`)
      // force: `plur forget` is an explicit user-facing forget — same
      // surface as MCP plur_forget. Without force, a multiply-learned engram
      // (reference_count > 1) only decrements and stays active, and a later
      // learn() at a different scope re-matches it and inherits the old scope.
      const { warnings } = await withLockedConfirmation(ownerConfirmed => plur.forget(target, reason, { force: true, ownerConfirmed }))
      if (shouldOutputJson(flags)) {
        outputJson({ success: true, retired: { id: target, ...(plur.mayRead(engram) ? { statement: engram.statement } : {}) }, ...withWarnings(warnings) })
      } else {
        outputInfo(`Retired: [${target}]${plur.mayRead(engram) ? ` ${engram.statement}` : ''}`, flags)
        printWarnings(warnings)
      }
      return
    }

    // Not in the local corpus, or an explicit scope was given — let
    // plur.forget() resolve (the remote cache is cold in a one-shot CLI). It
    // routes by id prefix, walks remotes, and throws on ambiguous, unreachable
    // or missing ids. Nothing is caught here, so a retire that happened is never
    // reported as a failure, nor a failure as a retire. No statement to echo on
    // this path, so the report names the target and, if given, the scope.
    const { warnings } = await withLockedConfirmation(ownerConfirmed => plur.forget(target, reason, { force: true, ownerConfirmed, ...(scope ? { store: scope } : {}) }))
    if (shouldOutputJson(flags)) {
      outputJson({ success: true, retired: { id: target, ...(scope ? { scope } : {}) }, ...withWarnings(warnings) })
    } else {
      outputInfo(`Retired: [${target}]${scope ? ` (scope: ${scope})` : ''}`, flags)
      printWarnings(warnings)
    }
    return
  }

  // Search mode. remote:false — forget-by-search resolves LOCAL
  // retirement targets; dialing every remote host with the search phrase
  // would leak it and could surface un-forgettable remote rows as matches.
  //
  // So the only store a search hit can live in is the local one, and the only
  // `--scope` consistent with that is `primary` (which skips the remote
  // collision probe). A remote scope here would route the LOCAL match's id to
  // that server and retire whatever row shares the id there — while this
  // command echoed the local statement as the thing retired. Refuse it.
  if (scope !== undefined && scope !== 'primary') {
    exit(1, `--scope "${scope}" cannot be combined with search mode: forget-by-search resolves LOCAL engrams only. `
      + 'Pass the exact id to target that store, or --scope primary.')
  }
  const matches = await plur.findForChange(target, { limit: 100 })
  if (matches.length === 0) {
    // Same exit code in both modes: nothing was retired.
    if (shouldOutputJson(flags)) {
      outputJson({ success: false, error: `No active engrams matching "${target}"` })
      process.exitCode = 1
    } else {
      exit(1, `No active engrams matching "${target}"`)
    }
    return
  }
  if (matches.length === 1) {
    // force: explicit user-facing forget — full retirement, not a
    // ref-count decrement (see the direct-ID branch above). `scope` here can
    // only be `primary` (guarded above) and is passed through, not dropped.
    const { warnings } = await withLockedConfirmation(ownerConfirmed => plur.forget(matches[0].id, reason, { force: true, ownerConfirmed, ...(scope ? { store: scope } : {}) }))
    if (shouldOutputJson(flags)) {
      outputJson({ success: true, retired: { id: matches[0].id, statement: matches[0].statement }, ...withWarnings(warnings) })
    } else {
      outputInfo(`Retired: [${matches[0].id}] ${matches[0].statement}`, flags)
      printWarnings(warnings)
    }
    return
  }
  // Multiple matches — show them
  if (shouldOutputJson(flags)) {
    outputJson({
      success: false,
      matches: matches.slice(0, 20).map(e => ({ id: e.id, statement: e.statement })),
      total: matches.length,
      error: `${matches.length} matches. Specify exact ID.`,
    })
  } else {
    outputText(`${matches.length} matches found. Specify exact ID:`)
    for (const e of matches.slice(0, 20)) {
      outputText(`  ${e.id}  ${e.statement}`)
    }
  }
  // Ambiguous: nothing was retired, so the requested mutation did not happen.
  // The JSON already said `success: false`.
  process.exitCode = 1
}
