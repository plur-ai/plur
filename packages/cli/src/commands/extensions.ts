/**
 * `plur extensions`: install, approve, switch off and remove extensions.
 *
 * Only `run-jobs`, `doctor`, `release` and `reject` load extensions; every other subcommand works for one that
 * hangs or throws. Every subcommand that changes something needs the owner at a
 * terminal (extension-owner.ts).
 */
import { existsSync } from 'fs'
import { join, resolve } from 'path'
import {
  plurRoot,
  approvalRequest, approveExtension, configureExtension, extensionInUse, extensionNameProblem, extensionRecords, extensionsDir, extensionsSwitchedOff, EXTENSIONS_ENV,
  FileAppendLog, inspectExtensions, memoryRefusal, PERMISSIONS, purgeRecords, recordsFolder, recordStreams, removeExtension, setExtensionEnabled,
  type ApprovalRequest, type ExtensionPermission,
} from '@plur-ai/core'
import { createPlur, type GlobalFlags } from '../plur.js'
import { exit, outputJson, outputText, shouldOutputJson } from '../output.js'
import { installExtension } from '../lib/extension-install.js'
import { askOwner, type AskOwner } from '../lib/extension-owner.js'
import { resolveLlmOrExit } from '../lib/llm-bridge.js'
import { deriveFlags, parseFlags, type FlagSpec } from '../lib/parse-flags.js'

export const FLAG_SPEC = {
  kind: { flag: '--kind', kind: 'string' },
  partition: { flag: '--partition', kind: 'string' },
  limit: { flag: '--limit', kind: 'string' },
  name: { flag: '--name', kind: 'string' },
  job: { flag: '--job', kind: 'string' },
  scope: { flag: '--scope', kind: 'string' },
} as const satisfies FlagSpec

export const { FLAGS, FLAGS_WITH_VALUES } = deriveFlags(FLAG_SPEC)

const USAGE = `Usage:
  plur extensions list
  plur extensions add <package | folder | file.tgz>
  plur extensions approve <name>
  plur extensions disable <name>
  plur extensions enable <name>
  plur extensions remove <name>
  plur extensions purge <name>
  plur extensions run-jobs [--name <name>] [--job <job>] [--scope <scope>]
  plur extensions doctor
  plur extensions pending
  plur extensions release|reject <memory id>
  plur extensions records <name> [--kind <kind>] [--partition <key>] [--limit <n>]
${EXTENSIONS_ENV}=off starts PLUR without any extension.`

/** Text from a package, safe to print: no control characters, which could redraw the question. */
const plain = (s: string): string => s.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, '?').slice(0, 300)

/** What the owner reads before approving. */
export function approvalText({ manifest, hash, files, policies, previous }: ApprovalRequest): string {
  const on = manifest.policyHooks.filter(h => !policies || policies.includes(h))
  const off = manifest.policyHooks.filter(h => !on.includes(h))
  const isNew = (had: boolean | undefined): string => (previous && !had ? '  (NEW since your last approval)' : '')
  const permissions = (Object.keys(PERMISSIONS) as ExtensionPermission[]).map(p => manifest.permissions.includes(p)
    ? `  - ${PERMISSIONS[p]}${isNew(previous?.permissions.includes(p))}` : null).filter(line => line !== null)
  const { polices } = manifest
  const decides = [
    polices.write ? `  - can refuse or hold a save${isNew(previous?.polices.write)}` : null,
    polices.serve ? `  - can hide memories or refuse a search${isNew(previous?.polices.serve)}` : null,
  ].filter(line => line !== null)
  return [
    `Extension:  ${manifest.name}`,
    `Version:    ${manifest.version}${previous && previous.version !== manifest.version ? ` (approved before: ${previous.version})` : ''}`,
    `Source:     ${plain(manifest.source)}${manifest.resolved ? `\n            ${plain(manifest.resolved)}` : ''}`,
    `Files:      ${files}, ${hash}`,
    `Network:    ${manifest.permissions.includes('network') || manifest.permissions.includes('model-calls') ? 'declared' : 'not declared'}`,
    `Memory text: ${manifest.permissions.includes('memory-text') ? 'declared' : 'not declared'}`,
    ...(manifest.policyHooks.length ? [`Decisions:  ${on.join(', ') || 'none'} on${off.length ? `; available but off: ${off.join(', ')} (policies in config.yaml)` : ''}`] : []),
    '',
    'It says that it:',
    ...(permissions.length || decides.length ? [...permissions, ...decides] : ['  - needs nothing in particular']),
    '',
    'PLUR does not enforce this list. An approved extension is a program that runs as you:',
    'it can read and change your files and use the network, whatever it declares.',
    'Approve it only if you trust whoever made it. PLUR checks its files each time it starts,',
    'and asks you again if any changed. A PLUR already running keeps the code it loaded.',
  ].join('\n')
}

export async function run(args: string[], flags: GlobalFlags, ask: AskOwner = askOwner): Promise<void> {
  const parsed = parseFlags(args, FLAG_SPEC)
  if (parsed.error) return exit(1, `${parsed.error}\n${USAGE}`)
  const values = parsed.values
  const [sub = 'list', target, ...rest] = parsed.positionals
  const json = shouldOutputJson(flags)
  const root = resolve(plurRoot(flags.path))
  const fail = (message: string): never => {
    if (json) { outputJson({ success: false, error: message }); process.exit(1) }
    return exit(1, message)
  }
  const done = (message: string, data: Record<string, unknown> = {}): void => {
    if (json) outputJson({ success: true, ...data })
    else outputText(message)
  }
  if (!['list', 'add', 'approve', 'disable', 'enable', 'remove', 'purge', 'records', 'run-jobs', 'doctor', 'pending', 'release', 'reject'].includes(sub) || rest.length > 0) return exit(1, USAGE)

  if (sub === 'list') {
    if (target !== undefined) return exit(1, USAGE)
    const off = extensionsSwitchedOff()
    const extensions = (existsSync(root) ? inspectExtensions(root) : []).map(e => ({
      name: e.name, state: e.state, ...(e.reason ? { reason: e.reason } : {}),
      version: e.manifest?.version ?? e.approval?.version ?? null, package: e.manifest?.package ?? e.approval?.package ?? null,
      permissions: e.manifest?.permissions ?? e.approval?.permissions ?? [], needs_local_records: e.manifest?.needsLocalRecords ?? false,
    }))
    if (json) return outputJson({ extensions, switched_off: off })
    if (off) outputText(`${EXTENSIONS_ENV} is set: no extension runs in this environment.`)
    if (extensions.length === 0) return outputText('No extensions. Add one: plur extensions add <package>')
    for (const e of extensions) {
      outputText(`${e.name} ${e.version ?? '(no version)'}: ${e.state === 'approved' ? 'approved' : `not running, ${plain(e.reason ?? e.state)}`}`)
      if (e.needs_local_records) outputText('  needs records on this machine: not loaded in a folder set to remote-only')
      if (e.state === 'not-approved' || e.state === 'changed') outputText(`  Review it: plur extensions approve ${e.name}`)
    }
    return
  }

  if (sub === 'run-jobs') {
    // What a scheduler calls. It loads the approved extensions, as a save does.
    if (target !== undefined) return exit(1, USAGE)
    const llm = resolveLlmOrExit({})
    const plur = createPlur(flags, llm ? { extensionLlm: llm.llm } : {})
    const jobs = await plur.runExtensionJobs({
      ...(values.name !== undefined ? { name: values.name } : {}),
      ...(values.job !== undefined ? { job: values.job } : {}),
      ...(values.scope !== undefined ? { scopes: [values.scope] } : {}),
    })
    const problems = plur.extensionProblems()
    if (jobs.some(j => j.status === 'failed') || (jobs.length === 0 && (values.name ?? values.job) !== undefined)) process.exitCode = 1
    if (json) return outputJson({ jobs, ...(problems.length ? { problems } : {}) })
    for (const p of problems) process.stderr.write(`${plain(p)}\n`)
    if (jobs.length === 0) outputText('No jobs to run here. An extension runs only when approved, and only in a folder where memory is on (plur folders).')
    for (const j of jobs) outputText(`${j.extension} ${j.job}: ${j.status === 'running' ? 'still running from an earlier start, left alone' : j.status} (${j.ms} ms)${j.error ? `: ${plain(j.error)}` : ''}`)
    return
  }

  if (sub === 'doctor') {
    // Loads the approved extensions to run their own checks, each within 2 seconds.
    if (target !== undefined) return exit(1, USAGE)
    const listed = existsSync(root) ? inspectExtensions(root) : []
    const reads = listed.length > 0 && memoryRefusal({ root }) === null
    const plur = reads ? createPlur(flags, { autoDiscover: false }) : null
    const checks = plur ? await plur.extensionChecks() : []
    const sections = plur ? await plur.extensionReceiptSections() : {}
    const running = plur ? await plur.describeExtensions() : []
    const held = plur ? await plur.heldDrafts() : []
    const extensions = listed.map(e => ({
      name: e.name, state: e.state, ...(e.reason ? { reason: e.reason } : {}), version: e.manifest?.version ?? e.approval?.version ?? null,
      hooks: e.manifest?.hooks ?? [], jobs: running.find(r => r.name === e.name)?.jobs ?? [],
      checks: checks.filter(c => c.extension === e.name).map(({ check, status, detail }) => ({ check, status, ...(detail ? { detail } : {}) })),
      held: held.filter(h => h.held_by === e.name).length,
      ...(sections[e.name] ? { receipt: sections[e.name] } : {}),
    }))
    const problems = plur?.extensionProblems() ?? []
    if (checks.some(c => c.status === 'fail')) process.exitCode = 1
    if (json) return outputJson({ extensions, problems, switched_off: extensionsSwitchedOff() })
    if (extensions.length === 0) return outputText('No extensions.')
    for (const e of extensions) {
      outputText(`${e.name} ${e.version ?? '(no version)'}: ${e.state === 'approved' ? 'approved' : `not running, ${plain(e.reason ?? e.state)}`}`)
      if (e.hooks.length) outputText(`  hooks: ${e.hooks.join(', ')}`)
      for (const j of e.jobs) outputText(`  job ${j.name}${j.schedule ? ` (${plain(j.schedule)})` : ''}`)
      for (const c of e.checks) outputText(`  ${c.status}: ${c.check}${c.detail ? `, ${plain(c.detail)}` : ''}`)
      if (e.held) outputText(`  ${e.held} held for your review: plur extensions pending`)
      if (e.receipt) outputText(`  says: ${plain(e.receipt)}`)
    }
    for (const p of problems) outputText(plain(p))
    return
  }

  if (sub === 'pending') {
    if (target !== undefined) return exit(1, USAGE)
    const plur = createPlur(flags, { autoDiscover: false })
    const pending = await plur.heldDrafts()
    const sent = Object.values((await plur.receipt({ days: 30 })).extensions ?? {}).reduce((n, a) => n + a.sent_for_review, 0)
    if (json) return outputJson({ pending, sent_to_team_servers: sent })
    if (sent > 0) outputText(`${sent} held team save${sent === 1 ? '' : 's'} went to a team server as drafts in the last 30 days. They are reviewed there.`)
    if (pending.length === 0) return outputText('Nothing is held for your review on this machine.')
    for (const d of pending) outputText(`${d.id} (${d.scope}) held by ${d.held_by}: ${JSON.stringify(d.statement)}`)
    return outputText('Keep one: plur extensions release <id>. Drop one: plur extensions reject <id>.')
  }

  if (target === undefined) return exit(1, USAGE)
  if (sub === 'release' || sub === 'reject') {
    const plur = createPlur(flags)
    const draft = (await plur.heldDrafts()).find(d => d.id === target)
    if (!draft) return fail(`${target} is not a draft an extension holds. See: plur extensions pending`)
    const answer = await ask({ what: `plur extensions ${sub}`, question: `${JSON.stringify(draft.statement)}\n  scope ${draft.scope}, held by the extension ${draft.held_by}\n\n${sub === 'release' ? 'Keep it as a memory, and send it if its scope is a team\'s' : 'Drop it'}? Type yes to continue: ` })
    if (!answer.ok) return fail(answer.message)
    if (sub === 'reject') {
      await plur.forget(draft.id, `rejected by the owner (held by the extension ${draft.held_by})`)
      return done(`Dropped ${draft.id}.`, { id: draft.id, released: false })
    }
    const { delivery } = await plur.releaseHeldDraft(draft.id, { ownerConfirmed: true })
    return done(`${draft.id} is now a memory.${delivery ? ` Team delivery: ${delivery.outcome}${delivery.error ? `, ${plain(delivery.error)}` : ''}.` : ''}`, { id: draft.id, released: true, ...(delivery ? { delivery } : {}) })
  }
  if (sub !== 'add') {
    const problem = extensionNameProblem(target)
    if (problem) return fail(`Cannot use this name: ${problem}.`)
  }

  if (sub === 'records') {
    const streams = recordStreams(root, target)
    const kind = values.kind
    if (kind === undefined) {
      if (json) return outputJson({ extension: target, streams })
      outputText(streams.length ? `Records of ${target}:` : `${target} has no records.`)
      for (const s of streams) outputText(`  --kind ${s.kind}${s.partition !== undefined ? ` --partition ${JSON.stringify(s.partition)}` : ''}`)
      return
    }
    const limit = values.limit === undefined ? 50 : Number(values.limit)
    if (!Number.isInteger(limit) || limit < 1) return fail('--limit needs a whole number of 1 or more.')
    const records = await extensionRecords(new FileAppendLog(extensionsDir(root)), target, {}, values.partition).list(kind, { limit })
    if (json) return outputJson({ extension: target, kind, partition: values.partition ?? null, records })
    for (const r of records) outputText(`${r.timestamp} ${JSON.stringify(r.data)}`)
    return
  }

  const owner = async (what: string, question?: string): Promise<void> => {
    const answer = await ask(question === undefined ? { what } : { what, question })
    if (!answer.ok) fail(answer.message)
  }
  const command = `plur extensions ${sub}`

  if (sub === 'add') {
    await owner(command)
    const manifest = installExtension(root, target)
    configureExtension(root, manifest.name, manifest.defaultPolicies)
    return done(`Installed ${manifest.name} ${manifest.version}. None of its code has run. To use it, review and approve it: plur extensions approve ${manifest.name}`,
      { name: manifest.name, version: manifest.version, approved: false })
  }
  if (sub === 'approve') {
    const request = approvalRequest(root, target)
    await owner(command, `${approvalText(request)}\n\nApprove ${target} ${request.manifest.version}? Type yes to continue: `)
    approveExtension(root, request, new Date())
    return done(`Approved ${target} ${request.manifest.version}.`, { name: target, version: request.manifest.version, hash: request.hash })
  }
  if (sub === 'disable' || sub === 'enable') {
    await owner(command)
    if (!setExtensionEnabled(root, target, sub === 'enable')) return fail(`Extension "${target}" is not in ${join(root, 'config.yaml')}.`)
    return done(sub === 'disable' ? `${target} is switched off. Its approval and its data stay.` : `${target} is switched on. It runs if its files are the ones you approved.`, { name: target, enabled: sub === 'enable' })
  }
  if (sub === 'remove') {
    await owner(command)
    if (!removeExtension(root, target)) return fail(`Extension "${target}" is not installed.`)
    return done(`Removed ${target}. Its data stays, unused. To delete it: plur extensions purge ${target}`, { name: target })
  }

  // purge
  if (extensionInUse(root, target)) return fail(`Remove ${target} first: plur extensions remove ${target}`)
  const streams = recordStreams(root, target)
  const plur = existsSync(join(root, 'config.yaml')) || existsSync(join(root, 'engrams.yaml')) ? createPlur(flags, { autoDiscover: false }) : null
  const memories = plur ? await plur.countExtensionSlots(target) : 0
  const hasFolder = existsSync(recordsFolder(root, target))
  if (!hasFolder && memories === 0) return done(`${target} has no data here.`, { name: target, records: [], memories: 0 })
  const listed = [
    'This deletes, and cannot be undone:',
    ...(hasFolder ? [`  - the records in ${recordsFolder(root, target)}`, ...streams.map(s => `      ${s.kind}${s.partition !== undefined ? ` (partition ${JSON.stringify(s.partition)})` : ''}`)] : []),
    ...(memories > 0 ? [`  - structured_data.${target} on ${memories} memor${memories === 1 ? 'y' : 'ies'} (the memories stay)`] : []),
    'Backups and the change journal are not rewritten.',
  ].join('\n')
  await owner(command, `${listed}\n\nDelete it? Type yes to continue: `)
  if (memories > 0) await plur!.purgeExtensionSlots(target)
  purgeRecords(root, target)
  return done(`Deleted the data of ${target}.`, { name: target, records: streams, memories })
}
