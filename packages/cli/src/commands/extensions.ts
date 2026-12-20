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

interface ExtCtx {
  root: string
  flags: GlobalFlags
  json: boolean
  values: ReturnType<typeof parseFlags<typeof FLAG_SPEC>>['values']
  ask: AskOwner
  fail: (message: string) => never
  done: (message: string, data?: Record<string, unknown>) => void
}

function describeExtensionEntry(e: ReturnType<typeof inspectExtensions>[number]) {
  return {
    name: e.name,
    state: e.state,
    ...(e.reason ? { reason: e.reason } : {}),
    version: e.manifest?.version ?? e.approval?.version ?? null,
    package: e.manifest?.package ?? e.approval?.package ?? null,
    permissions: e.manifest?.permissions ?? e.approval?.permissions ?? [],
    needs_local_records: e.manifest?.needsLocalRecords ?? false,
  }
}

function printExtensionRow(e: ReturnType<typeof describeExtensionEntry>): void {
  const status = e.state === 'approved' ? 'approved' : `not running, ${plain(e.reason ?? e.state)}`
  outputText(`${e.name} ${e.version ?? '(no version)'}: ${status}`)
  if (e.needs_local_records) outputText('  needs records on this machine: not loaded in a folder set to remote-only')
  if (e.state === 'not-approved' || e.state === 'changed') outputText(`  Review it: plur extensions approve ${e.name}`)
}

function runList(c: ExtCtx): void {
  const off = extensionsSwitchedOff()
  const extensions = (existsSync(c.root) ? inspectExtensions(c.root) : []).map(describeExtensionEntry)
  if (c.json) return outputJson({ extensions, switched_off: off })
  if (off) outputText(`${EXTENSIONS_ENV} is set: no extension runs in this environment.`)
  if (extensions.length === 0) return outputText('No extensions. Add one: plur extensions add <package>')
  for (const e of extensions) printExtensionRow(e)
}

function buildJobFilter(values: ExtCtx['values']) {
  const filter: { name?: string; job?: string; scopes?: string[] } = {}
  if (values.name !== undefined) filter.name = values.name
  if (values.job !== undefined) filter.job = values.job
  if (values.scope !== undefined) filter.scopes = [values.scope]
  return filter
}

function formatJobLine(j: { extension: string; job: string; status: string; ms: number; error?: string }): string {
  const label = j.status === 'running' ? 'still running from an earlier start, left alone' : j.status
  const suffix = j.error ? `: ${plain(j.error)}` : ''
  return `${j.extension} ${j.job}: ${label} (${j.ms} ms)${suffix}`
}

async function runJobs(c: ExtCtx): Promise<void> {
  // What a scheduler calls. It loads the approved extensions, as a save does.
  const llm = resolveLlmOrExit({})
  const plur = createPlur(c.flags, llm ? { extensionLlm: llm.llm } : {})
  const jobs = await plur.runExtensionJobs(buildJobFilter(c.values))
  const problems = plur.extensionProblems()
  const targeted = c.values.name !== undefined || c.values.job !== undefined
  if (jobs.some(j => j.status === 'failed') || (jobs.length === 0 && targeted)) process.exitCode = 1
  if (c.json) return outputJson({ jobs, ...(problems.length ? { problems } : {}) })
  for (const p of problems) process.stderr.write(`${plain(p)}\n`)
  if (jobs.length === 0) outputText('No jobs to run here. An extension runs only when approved, and only in a folder where memory is on (plur folders).')
  for (const j of jobs) outputText(formatJobLine(j))
}

type DoctorRow = {
  name: string; state: string; reason?: string; version: string | null
  hooks: string[]; jobs: Array<{ name: string; schedule?: string }>
  checks: Array<{ check: string; status: string; detail?: string }>
  held: number; receipt?: string
}

function printDoctorRow(e: DoctorRow): void {
  const status = e.state === 'approved' ? 'approved' : `not running, ${plain(e.reason ?? e.state)}`
  outputText(`${e.name} ${e.version ?? '(no version)'}: ${status}`)
  if (e.hooks.length) outputText(`  hooks: ${e.hooks.join(', ')}`)
  for (const j of e.jobs) outputText(`  job ${j.name}${j.schedule ? ` (${plain(j.schedule)})` : ''}`)
  for (const ch of e.checks) outputText(`  ${ch.status}: ${ch.check}${ch.detail ? `, ${plain(ch.detail)}` : ''}`)
  if (e.held) outputText(`  ${e.held} held for your review: plur extensions pending`)
  if (e.receipt) outputText(`  says: ${plain(e.receipt)}`)
}

async function collectDoctorState(c: ExtCtx) {
  const listed = existsSync(c.root) ? inspectExtensions(c.root) : []
  const reads = listed.length > 0 && memoryRefusal({ root: c.root }) === null
  if (!reads) return { listed, checks: [], sections: {} as Record<string, string>, running: [] as Array<{ name: string; jobs: Array<{ name: string; schedule?: string }> }>, held: [] as Array<{ held_by: string }>, problems: [] as string[] }
  const plur = createPlur(c.flags, { autoDiscover: false })
  const [checks, sections, running, held] = await Promise.all([
    plur.extensionChecks(), plur.extensionReceiptSections(), plur.describeExtensions(), plur.heldDrafts(),
  ])
  return { listed, checks, sections, running, held, problems: plur.extensionProblems() }
}

function toDoctorRow(
  e: ReturnType<typeof inspectExtensions>[number],
  state: Awaited<ReturnType<typeof collectDoctorState>>,
): DoctorRow {
  const row: DoctorRow = {
    name: e.name, state: e.state,
    version: e.manifest?.version ?? e.approval?.version ?? null,
    hooks: e.manifest?.hooks ?? [],
    jobs: state.running.find(r => r.name === e.name)?.jobs ?? [],
    checks: state.checks.filter(ch => ch.extension === e.name).map(({ check, status, detail }) => ({ check, status, ...(detail ? { detail } : {}) })),
    held: state.held.filter(h => h.held_by === e.name).length,
  }
  if (e.reason) row.reason = e.reason
  if (state.sections[e.name]) row.receipt = state.sections[e.name]
  return row
}

async function runDoctor(c: ExtCtx): Promise<void> {
  // Loads the approved extensions to run their own checks, each within 2 seconds.
  const state = await collectDoctorState(c)
  const extensions = state.listed.map(e => toDoctorRow(e, state))
  if (state.checks.some(ch => ch.status === 'fail')) process.exitCode = 1
  if (c.json) return outputJson({ extensions, problems: state.problems, switched_off: extensionsSwitchedOff() })
  if (extensions.length === 0) return outputText('No extensions.')
  for (const e of extensions) printDoctorRow(e)
  for (const p of state.problems) outputText(plain(p))
}

async function runPending(c: ExtCtx): Promise<void> {
  const plur = createPlur(c.flags, { autoDiscover: false })
  const pending = await plur.heldDrafts()
  const sent = Object.values((await plur.receipt({ days: 30 })).extensions ?? {}).reduce((n, a) => n + a.sent_for_review, 0)
  if (c.json) return outputJson({ pending, sent_to_team_servers: sent })
  if (sent > 0) outputText(`${sent} held team save${sent === 1 ? '' : 's'} went to a team server as drafts in the last 30 days. They are reviewed there.`)
  if (pending.length === 0) return outputText('Nothing is held for your review on this machine.')
  for (const d of pending) outputText(`${d.id} (${d.scope}) held by ${d.held_by}: ${JSON.stringify(d.statement)}`)
  outputText('Keep one: plur extensions release <id>. Drop one: plur extensions reject <id>.')
}

async function runDraftDecision(c: ExtCtx, sub: 'release' | 'reject', target: string): Promise<void> {
  const plur = createPlur(c.flags)
  const draft = (await plur.heldDrafts()).find(d => d.id === target)
  if (!draft) return c.fail(`${target} is not a draft an extension holds. See: plur extensions pending`)
  const action = sub === 'release' ? 'Keep it as a memory, and send it if its scope is a team\'s' : 'Drop it'
  const answer = await c.ask({ what: `plur extensions ${sub}`, question: `${JSON.stringify(draft.statement)}\n  scope ${draft.scope}, held by the extension ${draft.held_by}\n\n${action}? Type yes to continue: ` })
  if (!answer.ok) return c.fail(answer.message)
  if (sub === 'reject') {
    await plur.forget(draft.id, `rejected by the owner (held by the extension ${draft.held_by})`)
    return c.done(`Dropped ${draft.id}.`, { id: draft.id, released: false })
  }
  const { delivery } = await plur.releaseHeldDraft(draft.id, { ownerConfirmed: true })
  const note = delivery ? ` Team delivery: ${delivery.outcome}${delivery.error ? `, ${plain(delivery.error)}` : ''}.` : ''
  return c.done(`${draft.id} is now a memory.${note}`, { id: draft.id, released: true, ...(delivery ? { delivery } : {}) })
}

function listRecordStreams(c: ExtCtx, target: string, streams: ReturnType<typeof recordStreams>): void {
  if (c.json) return outputJson({ extension: target, streams })
  outputText(streams.length ? `Records of ${target}:` : `${target} has no records.`)
  for (const s of streams) {
    const part = s.partition !== undefined ? ` --partition ${JSON.stringify(s.partition)}` : ''
    outputText(`  --kind ${s.kind}${part}`)
  }
}

async function runRecords(c: ExtCtx, target: string): Promise<void> {
  const streams = recordStreams(c.root, target)
  if (c.values.kind === undefined) return listRecordStreams(c, target, streams)
  const limit = c.values.limit === undefined ? 50 : Number(c.values.limit)
  if (!Number.isInteger(limit) || limit < 1) return c.fail('--limit needs a whole number of 1 or more.')
  const records = await extensionRecords(new FileAppendLog(extensionsDir(c.root)), target, {}, c.values.partition).list(c.values.kind, { limit })
  if (c.json) return outputJson({ extension: target, kind: c.values.kind, partition: c.values.partition ?? null, records })
  for (const r of records) outputText(`${r.timestamp} ${JSON.stringify(r.data)}`)
}

function formatPurgeListing(root: string, target: string, hasFolder: boolean, streams: ReturnType<typeof recordStreams>, memories: number): string {
  const lines = ['This deletes, and cannot be undone:']
  if (hasFolder) {
    lines.push(`  - the records in ${recordsFolder(root, target)}`)
    for (const s of streams) lines.push(`      ${s.kind}${s.partition !== undefined ? ` (partition ${JSON.stringify(s.partition)})` : ''}`)
  }
  if (memories > 0) lines.push(`  - structured_data.${target} on ${memories} memor${memories === 1 ? 'y' : 'ies'} (the memories stay)`)
  lines.push('Backups and the change journal are not rewritten.')
  return lines.join('\n')
}

async function runPurge(c: ExtCtx, target: string, owner: (what: string, question?: string) => Promise<void>): Promise<void> {
  if (extensionInUse(c.root, target)) return c.fail(`Remove ${target} first: plur extensions remove ${target}`)
  const streams = recordStreams(c.root, target)
  const hasStore = existsSync(join(c.root, 'config.yaml')) || existsSync(join(c.root, 'engrams.yaml'))
  const plur = hasStore ? createPlur(c.flags, { autoDiscover: false }) : null
  const memories = plur ? await plur.countExtensionSlots(target) : 0
  const hasFolder = existsSync(recordsFolder(c.root, target))
  if (!hasFolder && memories === 0) return c.done(`${target} has no data here.`, { name: target, records: [], memories: 0 })
  await owner('plur extensions purge', `${formatPurgeListing(c.root, target, hasFolder, streams, memories)}\n\nDelete it? Type yes to continue: `)
  if (memories > 0) await plur!.purgeExtensionSlots(target)
  purgeRecords(c.root, target)
  return c.done(`Deleted the data of ${target}.`, { name: target, records: streams, memories })
}

async function runExtensionMutation(
  c: ExtCtx,
  sub: string,
  target: string,
  owner: (what: string, question?: string) => Promise<void>,
): Promise<void> {
  const command = `plur extensions ${sub}`
  if (sub === 'add') {
    await owner(command)
    const manifest = installExtension(c.root, target)
    configureExtension(c.root, manifest.name, manifest.defaultPolicies)
    return c.done(`Installed ${manifest.name} ${manifest.version}. None of its code has run. To use it, review and approve it: plur extensions approve ${manifest.name}`,
      { name: manifest.name, version: manifest.version, approved: false })
  }
  if (sub === 'approve') {
    const request = approvalRequest(c.root, target)
    await owner(command, `${approvalText(request)}\n\nApprove ${target} ${request.manifest.version}? Type yes to continue: `)
    approveExtension(c.root, request, new Date())
    return c.done(`Approved ${target} ${request.manifest.version}.`, { name: target, version: request.manifest.version, hash: request.hash })
  }
  if (sub === 'disable' || sub === 'enable') {
    await owner(command)
    if (!setExtensionEnabled(c.root, target, sub === 'enable')) return c.fail(`Extension "${target}" is not in ${join(c.root, 'config.yaml')}.`)
    const msg = sub === 'disable' ? `${target} is switched off. Its approval and its data stay.` : `${target} is switched on. It runs if its files are the ones you approved.`
    return c.done(msg, { name: target, enabled: sub === 'enable' })
  }
  if (sub === 'remove') {
    await owner(command)
    if (!removeExtension(c.root, target)) return c.fail(`Extension "${target}" is not installed.`)
    return c.done(`Removed ${target}. Its data stays, unused. To delete it: plur extensions purge ${target}`, { name: target })
  }
  return runPurge(c, target, owner)
}

const NO_TARGET_SUBCOMMANDS: Record<string, (c: ExtCtx) => void | Promise<void>> = {
  list: runList,
  'run-jobs': runJobs,
  doctor: runDoctor,
  pending: runPending,
}

const VALID_SUBCOMMANDS = new Set(['list', 'add', 'approve', 'disable', 'enable', 'remove', 'purge', 'records', 'run-jobs', 'doctor', 'pending', 'release', 'reject'])

export async function run(args: string[], flags: GlobalFlags, ask: AskOwner = askOwner): Promise<void> {
  const parsed = parseFlags(args, FLAG_SPEC)
  if (parsed.error) return exit(1, `${parsed.error}\n${USAGE}`)
  const [sub = 'list', target, ...rest] = parsed.positionals
  if (!VALID_SUBCOMMANDS.has(sub) || rest.length > 0) return exit(1, USAGE)
  const json = shouldOutputJson(flags)
  const fail = (message: string): never => {
    if (json) { outputJson({ success: false, error: message }); process.exit(1) }
    return exit(1, message)
  }
  const done = (message: string, data: Record<string, unknown> = {}): void => {
    if (json) outputJson({ success: true, ...data })
    else outputText(message)
  }
  const c: ExtCtx = { root: resolve(plurRoot(flags.path)), flags, json, values: parsed.values, ask, fail, done }

  const noTarget = NO_TARGET_SUBCOMMANDS[sub]
  if (noTarget) {
    if (target !== undefined) return exit(1, USAGE)
    return noTarget(c)
  }
  if (target === undefined) return exit(1, USAGE)
  if (sub === 'release' || sub === 'reject') return runDraftDecision(c, sub, target)
  if (sub !== 'add') {
    const problem = extensionNameProblem(target)
    if (problem) return fail(`Cannot use this name: ${problem}.`)
  }
  if (sub === 'records') return runRecords(c, target)
  const owner = async (what: string, question?: string): Promise<void> => {
    const answer = await ask(question === undefined ? { what } : { what, question })
    if (!answer.ok) fail(answer.message)
  }
  return runExtensionMutation(c, sub, target, owner)
}
