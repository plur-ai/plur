import { existsSync } from 'fs'
import {
  describeHeld, describeHeldClaims, describeLeftovers, describeNeedsAction,
  embedderHome, formatPinOverflowLine, groupNeedsActionByReason,
  nextStepCommands, nextStepProse, UPDATE_COMMAND,
} from '@plur-ai/core'
import { CLAUDE_INJECT_TIMEOUT_S } from '@plur-ai/gateway/harness'
import { type GlobalFlags } from '../../plur.js'
import { outputInfo as writeInfo, outputText as writeText } from '../../output.js'
import { colorEnabled, paint, paintStatusLine, tildify } from '../../lib/style.js'
import { plurRoot } from '../../lib/folder-gate.js'
import { PLUR_OPENCODE_PLUGIN } from '../../opencode-config.js'
import { skippedStoreLines } from '../stores.js'
import { repairAdvice } from '../folders.js'
import { hookHarnesses, readyLine } from './checks-install.js'
import { invalidConfigKeyLines, legacyScopeEntryLines, quoted, unregisteredPackLines } from './checks-store.js'
import { embeddingNetworkHint } from './probes.js'
import type { DoctorReport, OpencodeReport } from './types.js'

/**
 * Human-readable text renderer for `plur doctor`, organized by diagnostic section.
 */

export { nextStepProse }

interface FormatCtx {
  color: boolean
  tick: (b: boolean) => string
  outputText: (t: string) => void
  command: (c: string) => void
}

/** The text lines for whether the declared opencode plugin resolves. Exported for tests. */
export function opencodeResolvableLines(oc: Pick<OpencodeReport, 'pluginResolvable' | 'resolvedVia' | 'registry'>): string[] {
  if (oc.pluginResolvable === 'yes') {
    return [`  ✓ ${PLUR_OPENCODE_PLUGIN} resolves (${oc.resolvedVia}) — package available; host loading is not verified.`]
  }
  if (oc.pluginResolvable === 'no') {
    return [
      `  ✗ ${PLUR_OPENCODE_PLUGIN} does NOT resolve — ${oc.registry?.host ?? 'the npm registry'} has no such package.`,
      '    The configured package is unavailable. Check the version and restart OpenCode after installation.',
    ]
  }
  if (oc.registry) {
    return [
      `  ? Could not reach ${oc.registry.host} to check whether ${PLUR_OPENCODE_PLUGIN} is published (${oc.registry.reason}).`,
      '    This is NOT a clean bill of health — re-run doctor once that registry can be reached.',
    ]
  }
  return [
    `  ? Could not verify whether ${PLUR_OPENCODE_PLUGIN} resolves (network unreachable,`,
    '    timed out, or the check was skipped with --no-handshake). This is NOT a clean',
    '    bill of health — re-run doctor with network access to confirm either way.',
  ]
}

function printOutboxAttention(
  o: NonNullable<DoctorReport['outbox']>,
  out: (t: string) => void,
  command: (c: string) => void,
): void {
  const scopes = (o.scopes ?? []) as Array<{ scope: string; count: number; reason?: string; next_step?: string }>
  if (scopes.length === 0) {
    for (const line of describeNeedsAction({ ...o })) out(`  ${line}`)
  } else {
    for (const g of groupNeedsActionByReason(scopes)) {
      out(`  Will not deliver${g.reason ? ` (${g.reason})` : ''}:`)
      const width = Math.max(...g.rows.map(r => String(r.count).length))
      for (const r of g.rows) {
        out(`    ${String(r.count).padStart(width)}  ${r.scope}`)
      }
      if (g.next) {
        const commands = nextStepCommands(g.next)
        out(`  Next: ${nextStepProse(g.next)}${commands.length ? ':' : ''}`)
        for (const c of commands) command(c)
      }
    }
  }
  out('  Nothing is dropped automatically. To list them:')
  command('plur outbox')
}

function printConfigFiles(report: DoctorReport, ctx: FormatCtx): void {
  const { color, tick, outputText } = ctx
  outputText('Config files:')
  for (const c of report.configs) {
    if (!c.exists) {
      outputText(color
        ? paint('dim', `  · ${c.label}: not present (${tildify(c.path)})`, color)
        : `  - ${c.label}: not present (${c.path})`)
      continue
    }
    const items: string[] = []
    if (c.hasPlurMcp) items.push('plur MCP')
    if (c.hasPlurHooks) items.push('plur hooks')
    if (c.hasDatacoreMcp) items.push('datacore MCP')
    outputText(`  ${tick(c.hasPlurMcp || c.hasPlurHooks)} ${c.label}: ${items.length ? items.join(', ') : '(empty)'}`)
    outputText(`     ${color ? paint('dim', tildify(c.path), color) : c.path}`)
    if (c.hooksProblem) {
      outputText(`     ✗ hooks cannot be read: ${c.hooksProblem}. Fix it by hand; \`plur init\` leaves this file alone until then`)
    }
  }
}

function printWiringSection(report: DoctorReport, flags: GlobalFlags | undefined, ctx: FormatCtx): void {
  const { tick, outputText, command } = ctx
  outputText('')
  if (report.folderMap) {
    const m = report.folderMap
    outputText(`✗ Folder map: ${m.file} ${m.problem}`)
    outputText('  Memory is paused in every folder until it is fixed (nothing is read or written).')
    outputText(`  ${repairAdvice(m, flags ?? {})}`)
    if (m.repair_summary) outputText(`  The repair changes ${m.repair_summary}.`)
  }
  if (report.suppressionProblem) outputText(`✗ ${report.suppressionProblem}`)
  outputText(`${tick(report.hooksInstalled)} Hooks installed`)
  for (const h of report.hookTrust ?? []) {
    outputText(`${tick(h.ok)} hooks — ${h.label}: ${h.detail}`)
    if (h.fix) outputText(`  ${h.fix}`)
  }
  for (const w of report.installWarnings ?? []) {
    outputText(`${w.broken ? tick(false) : '⚠ '} ${w.detail}`)
    outputText(`  Fix: ${w.fix}`)
  }
  for (const server of report.serverStores ?? []) {
    for (const c of server.checks) {
      outputText(`${tick(c.result === 'ok')} ${server.url} — ${c.name}: ${c.result === 'could-not-check' ? 'could not check: ' : ''}${c.detail}`)
    }
  }
  for (const e of report.extensions ?? []) {
    outputText(`${e.state === 'approved' ? tick(true) : '!'} Extension ${e.name}${e.version ? ` ${e.version}` : ''}: ${e.state === 'approved' ? 'approved' : 'not running'}${e.note ? `, ${e.note}` : ''}`)
    for (const c of e.checks ?? []) if (c.status !== 'ok') outputText(`  ${c.status}: ${c.check}${c.detail ? `, ${JSON.stringify(c.detail)}` : ''}`)
    if (e.held) outputText(`  ${e.held} held for your review: plur extensions pending`)
  }
  if (report.toolCallRecording) {
    outputText(`ℹ  Tool calls are ${report.toolCallRecording === 'on' ? 'recorded in observations/ (to stop: observations: { capture: false } in config.yaml)' : 'not recorded (observations.capture in config.yaml)'}`)
  }
  if (report.perSaveRecords) outputText(`! Provenance records: ${report.perSaveRecords}`)
  if (report.quarantined) {
    outputText(`${tick(false)} quarantined: ${report.quarantined.count} memories are not read because their record is not valid (${report.quarantined.sample.join('; ')})`)
    outputText(`   They are kept in ${report.quarantined.files.join(', ')}. Fix: correct those fields there.`)
  }
  if (report.scopesMissingCovers) {
    outputText(`${tick(false)} scope covers: the server describes ${quoted(report.scopesMissingCovers)}, config.yaml does not, so saves without a scope cannot be matched to them`)
    outputText('   Fix: copy what the server says:')
    command('plur scopes refresh')
  }
  if (report.outbox?.file_problem) {
    outputText(`${tick(false)} Outbox: outbox.yaml cannot be read (${report.outbox.file_problem}), so its queued team writes are not sent. The file is left as it is; repair it, or restore a copy from backups/.`)
  }
  for (const e of report.outbox?.elsewhere ?? []) {
    outputText(`  ${e.count} team write(s) for ${e.scope} are queued on another machine that syncs with this one. That machine sends them once it runs this version; registering a store for ${e.scope} here sends them from here.`)
  }
  if (report.outbox && report.outbox.pending > 0) {
    const o = report.outbox
    const heldLines = describeHeld({ ...o })
    outputText(`${tick(o.ok)} Outbox: ${o.pending} queued write(s)` + (o.needs_action > 0 ? `, ${o.needs_action} will not deliver by retrying` : heldLines.length > 0 ? ', held on this machine' : ', retrying'))
    if (o.claims_problem) outputText(`  The push-claims folder cannot be written (${o.claims_problem}), so queued writes cannot be sent from here. Check disk space and permissions of the PLUR store's cache folder.`)
    for (const line of heldLines) outputText(`  ${line}`)
    if (!o.ok) printOutboxAttention(o, outputText, command)
  }
  outputText(`${tick(report.mcpRegistered)} plur MCP server registered`)
  const cc = report.claudeCodeMcp
  if (cc?.registered) {
    outputText(`${tick(true)} Claude Code sees the plur MCP server (${cc.scope} scope, ${cc.path})`)
  } else if (cc && (cc.legacySettingsEntry || hookHarnesses(report.configs).includes('Claude Code'))) {
    outputText(`${tick(false)} Claude Code does not see the plur MCP server — the plur_* tools will be missing`)
    if (cc.legacySettingsEntry) outputText('  Its entry is in ~/.claude/settings.json, which Claude Code does not read for MCP servers.')
    if (cc.fix) outputText(`  Fix: ${cc.fix}`)
  }
}

function printHarnessesSection(report: DoctorReport, ctx: FormatCtx): void {
  const { tick, outputText } = ctx
  if (report.cursorProjectDetected) {
    outputText(`${tick(report.cursorWired)} Cursor: this project's .cursor/mcp.json + .cursor/hooks.json wired to plur`)
    if (!report.cursorWired) {
      outputText('  A Claude Code config being healthy elsewhere does NOT cover Cursor —')
      outputText('  this project has a .cursor/ directory but its own config is incomplete.')
      outputText('  Fix: run `plur init --cursor` from this project.')
    }
  }
  if (report.pgliteOrphan) {
    outputText('')
    outputText(`ℹ  ${report.pgliteOrphan.path} exists but PGLite is no longer selected by store size (v0.19).`)
    outputText('   Nothing to do — embeddings rebuild automatically — and this directory is an')
    outputText('   orphaned index you can delete whenever convenient. YAML remains the source of')
    outputText('   truth. (Optional: `plur migrate` ports the old vectors over, skipping the rebuild.)')
  }
  for (const [detected, wired, name, flag] of [
    [report.vibeDetected, report.vibeWired, 'Mistral Vibe', '--vibe'],
    [report.copilotDetected, report.copilotWired, 'GitHub Copilot (VS Code and Copilot CLI)', '--copilot'],
  ] as const) {
    if (!detected) continue
    outputText(`${tick(wired)} ${name}: hooks and MCP server wired to plur`)
    if (!wired) outputText(`  If you use it, run \`plur init ${flag}\`. (Advisory: does not fail the check above.)`)
  }
  if (report.agyDetected) {
    outputText(`${tick(report.agyWired)} Antigravity: ~/.gemini/config hooks.json + mcp_config.json wired to plur`)
    if (!report.agyWired) {
      outputText('  Antigravity CLI (agy) is installed but PLUR is not wired into it — it')
      outputText('  would get no injection, enforcement, or learn nudges. If you use agy,')
      outputText('  run `plur init --antigravity`. (Advisory: does not fail the check above.)')
    }
  }
  if (report.codexDetected) {
    outputText(`${tick(report.codexWired)} Codex: ~/.codex/hooks.json + config.toml wired to plur`)
    if (report.codexCmdShimMcp) {
      outputText('  config.toml registers the old ~/.plur/bin/plur-mcp.cmd shim, which current Node')
      outputText('  cannot start (spawn EINVAL). Fix: run `plur init --codex`. It replaces a plain entry')
      outputText('  through `codex mcp remove` + `codex mcp add`; an entry that also carries other settings')
      outputText('  (env, other keys, a multi-line args array) is left alone, and init prints the command')
      outputText('  and args lines to change by hand so those settings are kept.')
    } else if (!report.codexWired) {
      outputText('  Codex is installed on this machine but PLUR is not wired into it — it')
      outputText('  would get MCP tools with no injection, enforcement, or learn nudges.')
      outputText('  If you use Codex, run `plur init --codex`. (Advisory: this does not')
      outputText('  fail the check above — having Codex installed is not the same as')
      outputText('  using it on this project.)')
    } else {
      outputText('  Note: wired ≠ running. Codex skips hooks it has not been told to trust,')
      outputText('  silently. If memory never loads, open Codex, run /hooks, and trust the')
      outputText('  PLUR entries.')
    }
  }
  if (report.opencode) {
    const oc = report.opencode
    outputText(`${tick(oc.pluginDeclared)} opencode: plugin declared (${oc.configPath})`)
    outputText(`${tick(oc.mcpPlurDeclared)} opencode: mcp.plur declared`)
    if (oc.mcpPlurMissingPaths.length > 0) {
      outputText('  ✗ opencode\'s mcp.plur points at a path that no longer exists:')
      for (const m of oc.mcpPlurMissingPaths) outputText(`     ${m}`)
      outputText('    The node binary path is version-specific, so a Node upgrade or a version-manager')
      outputText('    switch breaks it. Fix: re-run `plur init`, which rewrites the entry.')
    }
    if (!oc.ok) {
      outputText('  Config exists but PLUR could not safely read it — invalid JSON/JSONC or a')
      outputText('  `plugin`/`mcp` field in an unexpected shape. Run `plur init --opencode` after')
      outputText('  fixing it by hand.')
    }
    if (oc.pluginUpgrade) {
      outputText(`! opencode: ${oc.pluginUpgrade.from} is older than ${oc.pluginUpgrade.to}. Run \`plur init --opencode\` to upgrade (omit --keep-opencode-plugin).`)
    }
    if (oc.mcpPlurDisabled) outputText('  The PLUR MCP server is explicitly disabled in OpenCode; plur init preserves that choice.')
    if (oc.pluginDeclared) {
      outputText('  OpenCode V2 requires @plur-ai/opencode 0.21.4 or later. After upgrading, restart OpenCode and its background service.')
      for (const line of opencodeResolvableLines(oc)) outputText(line)
    } else if (oc.pluginDisabled) {
      outputText('  The plugin is disabled by an OpenCode removal directive; plur init preserves that choice.')
    } else if (oc.ok) {
      outputText('  opencode is configured but the plugin entry is not declared — memory is not')
      outputText('  automatic here. Run `plur init --opencode` to add it.')
    }
  }
  if (report.datacoreCollision) {
    outputText('')
    outputText('⚠  datacore MCP server detected alongside plur.')
    outputText('   plur and datacore are SEPARATE MCP servers with separate tool namespaces.')
    outputText('   plur tools are prefixed plur_* (plur_learn, plur_recall, etc.).')
    outputText('   datacore tools are prefixed datacore_*. They do NOT share memory.')
    outputText('   If your agent confuses them, this is the cause.')
  }
}

function printShimsAndLaunchSection(report: DoctorReport, ctx: FormatCtx): void {
  const { outputText, command } = ctx
  outputText('')
  outputText(report.hookShim.valid ? `✓ Hook shim: ${report.hookShim.shimPath}` : `✗ Hook shim: ${report.hookShim.error}`)
  if (report.staleEventTimeouts?.length) {
    outputText('')
    const list = [...new Set(report.staleEventTimeouts.map(s => `${s.event} (${s.timeout}s)`))].join(', ')
    outputText(`⚠  Event hooks have a timeout below ${CLAUDE_INJECT_TIMEOUT_S}s: ${list}.`)
    outputText('   They still inject (keyword fallback inside the old timeout). To give the meaning-model search its full time, run:')
    command('plur init')
  }
  if (report.staleNpxHooks) {
    outputText('')
    outputText('⚠  Hooks still use npx — slow (200-2000ms per hook) and vulnerable to cache corruption.')
    outputText('   Fix: run `plur init` to migrate to the local hook binary (<5ms per hook).')
  }
  outputText(report.mcpShim.valid ? `✓ MCP shim:  ${report.mcpShim.shimPath}` : `✗ MCP shim:  ${report.mcpShim.error}`)
  for (const editor of report.windowsHookFallback ?? []) {
    outputText('')
    outputText(`✗ ${editor} hooks: the PLUR hook path has a space or a special character and no plain 8.3 short name,`)
    outputText(editor === 'Antigravity'
      ? '   and Antigravity runs hooks through cmd /C, where no quoted path works — its hooks will not run.'
      : '   so init wrote PowerShell\'s `& "<path>"` form, which runs only if the editor uses PowerShell.')
    outputText('   Fix: enable 8.3 names on the volume (`fsutil 8dot3name set`), or install to a path without spaces,')
    outputText('   then re-run `plur init`.')
  }
  for (const b of report.brokenNodeMcp) {
    outputText('')
    outputText(`✗ plur MCP entry in ${b.label} (${b.path}) points at a path that no longer exists:`)
    for (const m of b.missing) outputText(`   ${m}`)
    outputText('   The node binary path is version-specific, so a Node upgrade or a version-manager')
    outputText('   switch breaks it. Fix: re-run `plur init`, which rewrites the entry.')
  }
  if (report.staleNpxMcp) {
    outputText('')
    outputText('⚠  plur MCP still launched via npx — vulnerable to ENOTEMPTY cache corruption on version bumps.')
    outputText('   Hooks had the same problem and were fixed. Symptom: Claude Code')
    outputText('   sessions silently lose PLUR memory after a new @plur-ai/mcp publish.')
    outputText('   Fix: install @plur-ai/mcp@latest globally next to the CLI')
    outputText(`   (${UPDATE_COMMAND.replace(/ && plur init$/, '')}), then run \`plur init\` to`)
    outputText('   switch to the local MCP binary (no npx, no race).')
  }
}

function printStoreUpkeepSection(report: DoctorReport, flags: GlobalFlags | undefined, ctx: FormatCtx): void {
  const { outputText, command } = ctx
  if (report.pgliteGemmaReembedNeeded) {
    outputText('')
    outputText('⚠  PGLite backend + embedding-gemma: stored vectors may be stale.')
    outputText('   embedding-gemma\'s role prefixes were corrected in 0.14.0, but the PGLite')
    outputText('   backend keys its embedding cache on vector dimension (unchanged at 768d), so it')
    outputText('   does NOT auto-rebuild — recall keeps serving the old (wrong-prefix) embedding')
    outputText('   space silently. The SQLite/flat-file backend auto-rebuilds; PGLite cannot.')
    outputText('   Fix: run `plur sync --reembed --full` once to rebuild the vectors.')
  }
  if (report.pinOverflowError) {
    outputText('')
    outputText(`⚠  could not read the pin report: ${report.pinOverflowError}`)
  }
  if (report.pinOverflow && report.pinOverflow.overflow_count > 0) {
    outputText('')
    outputText(`⚠  ${formatPinOverflowLine(report.pinOverflow).replace(/\s*—\s*see `plur pin`\.?$/, '.')}`)
    outputText('   Pins over the share are skipped at injection. Raise the priority of the ones that matter,')
    outputText('   unpin situational ones, or raise injection_budget / injection.pinned_ratio.')
    outputText('   See each pin\'s cost and priority:')
    command('plur pin')
    outputText('   Ask which pins apply to every task (a proposal; changes nothing):')
    command('plur pin audit')
  }
  if (report.upkeep && !report.upkeep.schema.ok) {
    outputText('')
    outputText(`✗ Store schema: ${report.upkeep.schema.detail}`)
    if (report.upkeep.schema.pending > 0) command('plur migrate up')
  }
  const leftovers = report.upkeep ? describeLeftovers(report.upkeep, report.upkeep.root) : null
  if (leftovers) {
    outputText('')
    outputText(`⚠  ${leftovers}`)
  }
  if (report.staleContentHashes > 0) {
    outputText('')
    outputText(`⚠  ${report.staleContentHashes} engram${report.staleContentHashes === 1 ? '' : 's'} have a stale content_hash.`)
    outputText('   An older PLUR version wrote them, or the text was edited by hand. Saved again, such a')
    outputText('   memory may be stored a second time.')
    outputText('   Fix: run `plur migrate` (it recomputes them after a backup)')
    outputText('   or `plur reindex-hashes --apply` for the repair alone.')
  }
  if (report.ignoredDuplicateStores.length > 0) {
    const n = report.ignoredDuplicateStores.length
    outputText('')
    outputText(`⚠  config.yaml lists ${n} store entr${n === 1 ? 'y' : 'ies'} that ${n === 1 ? 'is' : 'are'} ignored at load:`)
    for (const d of report.ignoredDuplicateStores) outputText(`   - "${d.scope}" (${d.path}): the same file as ${d.duplicateOf}`)
    outputText(n === 1
      ? '   Loading it would inject the same engrams twice, so plur skips it and warns on every run.'
      : '   Loading them would inject the same engrams twice, so plur skips them and warns on every run.')
    if (report.ignoredDuplicateStores.some(d => d.primary)) outputText('   Fix: run `plur stores prune` to remove the entries that name the primary store file.')
    if (report.ignoredDuplicateStores.some(d => !d.primary)) outputText('   Remove an entry that repeats another store\'s file and scope from config.yaml by hand.')
  }
  for (const line of legacyScopeEntryLines(report.legacyScopeEntries ?? [])) outputText(line)
  for (const line of describeHeldClaims(report.heldServerClaims ?? [])) outputText(`\n⚠  ${line}`)
  for (const p of report.storeProblems ?? []) {
    outputText('')
    outputText(`⚠  ${p.detail}`)
    outputText(`   Fix: ${p.fix}`)
    if (p.command) command(p.command)
  }
  const invalidLines = invalidConfigKeyLines(report.invalidConfigKeys ?? [], report.invalidConfigKeysError)
  if (invalidLines.length > 0) {
    outputText('')
    for (const line of invalidLines) outputText(line)
  }
  const packLines = unregisteredPackLines({ dirs: report.unregisteredPacks ?? [], ...(report.packRegistryError ? { registry_error: report.packRegistryError } : {}) })
  if (packLines.length > 0) {
    outputText('')
    for (const line of packLines) outputText(line)
  }
  for (const line of skippedStoreLines(report.skippedProjectStores, plurRoot(flags))) outputText(line.startsWith('Found') ? `⚠  ${line}` : line)
}

function printRemoteStoreSection(report: DoctorReport, ctx: FormatCtx): void {
  const { outputText, command } = ctx
  if (report.tokenEnvUnset.length > 0) {
    outputText('')
    for (const t of report.tokenEnvUnset) {
      outputText(`✗ remote store: ${t.url} — ${t.detail}`)
      outputText(`   Fix: ${t.fix}`)
    }
  }
  const entryOnly = (report.tokenEnvFound ?? []).filter(t => !t.inShell)
  if (entryOnly.length > 0) {
    outputText('')
    for (const t of entryOnly) {
      outputText(`✓ remote store: ${t.url} — its token comes from ${t.variable}, set in the env of: ${t.sources.join('; ')}.`)
      outputText(`   ${t.variable} is not set in this shell, so \`plur\` commands run here queue that store's saves in the outbox.`)
    }
  }
  const remotes = report.remoteStores ?? []
  if (remotes.length > 0) {
    outputText('')
    for (const r of remotes) {
      const where = `${r.server}${r.scopes.length ? ` (${quoted(r.scopes)})` : ''}`
      if (r.result === 'ok') outputText(`✓ remote store ${where}: ${r.detail}`)
      else if (r.result === 'fail') {
        outputText(`✗ remote store ${where}: ${r.detail}`)
        if (!r.detail.startsWith('its key variable')) {
          outputText('   Fix: sign in to that server again:')
          command(`plur login ${r.server}`)
        }
      } else outputText(`? remote store ${where}: could not be checked — ${r.detail}`)
    }
  }
}

function printShimsAndStoreSection(report: DoctorReport, flags: GlobalFlags | undefined, ctx: FormatCtx): void {
  printShimsAndLaunchSection(report, ctx)
  printStoreUpkeepSection(report, flags, ctx)
  printRemoteStoreSection(report, ctx)
}

function printHandshakeAndEmbedderSection(report: DoctorReport, ctx: FormatCtx): void {
  const { outputText, command } = ctx
  outputText('')
  if (report.handshake.ok) {
    outputText(`✓ MCP handshake: ${report.handshake.serverName} v${report.handshake.serverVersion}`)
    if (report.versionSplit) {
      outputText(`⚠  Version split: the memory server is ${report.versionSplit.mcp}, this CLI is ${report.versionSplit.cli}. Your editor runs a different PLUR version than this command line.`)
      outputText('   Fix: point the editor at this version, then restart the editor:')
      command('plur init')
    }
  } else if (report.handshake.skipped) {
    outputText('? MCP handshake: not run (--no-handshake) — the memory connection is unverified.')
    outputText('  Run `plur doctor` without --no-handshake to check it.')
  } else {
    outputText(`✗ MCP handshake failed: ${report.handshake.error}`)
    outputText('  Likely causes:')
    outputText('    - npx not on PATH (Claude Desktop launches GUI without your shell PATH)')
    outputText('    - @plur-ai/mcp not yet downloaded — first run can take a few seconds')
    outputText('    - Network blocked — try `npx -y @plur-ai/mcp` manually')
  }
  if (report.handshake.ok && report.handshake.toolCount !== undefined) {
    outputText(`MCP tools exposed (default/full profile): ${report.handshake.toolCount}`)
  }
  if (report.cursorHandshake?.ok && report.cursorHandshake.toolCount !== undefined) {
    outputText(`MCP tools exposed (PLUR_TOOL_PROFILE=cursor): ${report.cursorHandshake.toolCount}`)
  }
  if (report.cursorProjectDetected && report.handshake.ok && report.handshake.toolCount !== undefined && report.handshake.toolCount > 15) {
    outputText(
      `  Cursor caps a workspace at ~40 MCP tools total across every server. If .cursor/mcp.json's ` +
      `plur entry doesn't set PLUR_TOOL_PROFILE=cursor in its env, Cursor is getting the full ` +
      `${report.handshake.toolCount}-tool surface above, not the ~11-tool one. Run \`plur init --cursor\` to fix, ` +
      `or set the env var directly if you registered the server by hand.`,
    )
  }

  outputText('')
  if (report.embedder.disabled) {
    outputText(`○ Embedding layer DISABLED — ${report.embedder.disabledReason ?? 'embeddings disabled'}`)
    outputText('  Hybrid recall is running in BM25-only mode (this is intentional).')
    outputText('  Re-enable: unset PLUR_DISABLE_EMBEDDINGS or set embeddings.enabled: true in ~/.plur/config.yaml')
  } else if (report.embeddingLibrary === null && !report.embedder.modelLoaded) {
    outputText('○ Embedding library not installed — search is keyword only')
    outputText(`  Fix: run \`plur init\`, which installs it into ${embedderHome()} (about 85 MB), then \`plur doctor\` to download the model.`)
    if (process.platform === 'linux' && existsSync('/etc/alpine-release')) outputText('  The runtime has no build for Alpine Linux; keyword search is what works there.')
  } else if (report.embedder.modelLoaded) {
    outputText('✓ Embedding model loaded — hybrid search is fully operational')
    if (report.embeddingLibrary) outputText(`  Library: ${report.embeddingLibrary.source === 'embedder' ? embedderHome() : report.embeddingLibrary.path}`)
  } else {
    outputText('✗ Embedding model NOT loaded — hybrid search will silently degrade to BM25-only')
    if (report.embedder.lastError) outputText(`  Last error: ${report.embedder.lastError}`)
    const vc = report.embedder.vcRuntime
    if (vc) {
      outputText(vc.missing
        ? `  The Microsoft Visual C++ Redistributable is not installed: ${vc.missing.join(', ')} missing from ${vc.folder}.`
        : '  The Microsoft Visual C++ Redistributable is probably not installed (a module the ONNX runtime needs could not be found).')
      outputText('  The ONNX runtime that loads the model needs it. Install it with:')
      outputText('    winget install --id Microsoft.VCRedist.2015+.x64')
      outputText('  or download https://aka.ms/vs/17/release/vc_redist.x64.exe, then run `plur doctor` again.')
    }
    for (const line of embeddingNetworkHint(report.embedder.lastError)) outputText(line)
    if (!vc) {
      outputText('  Likely causes:')
      outputText('    - First-run download not completed (try again in a few seconds)')
      outputText('    - Network blocked HuggingFace Hub — check huggingface.co connectivity')
      outputText('    - @huggingface/transformers package failed to load (ONNX runtime issue)')
      outputText('    - pnpm hoisting: onnxruntime-node not findable from transformers package root')
    }
    outputText('  To opt out (run BM25-only intentionally): set PLUR_DISABLE_EMBEDDINGS=1')
    outputText('    or write `embeddings: { enabled: false }` to ~/.plur/config.yaml')
  }
}

function printOverallSection(report: DoctorReport, ctx: FormatCtx): void {
  const { outputText } = ctx
  const remotes = report.remoteStores ?? []
  outputText('')
  if (report.overall === 'unverified' && !report.handshake.skipped) {
    const n = remotes.filter(r => r.result !== 'ok').length
    outputText(`? Unverified: the other checks passed, but ${n} remote store${n === 1 ? '' : 's'} could not be checked (see above).`)
    outputText(`  Run \`plur doctor\` again once ${n === 1 ? 'it answers' : 'they answer'}.`)
  } else if (report.overall === 'unverified') {
    outputText('? Unverified: the other checks passed, but the memory connection was not checked (--no-handshake).')
    outputText('  Run `plur doctor` without --no-handshake to verify it.')
  } else if (report.overall === 'ok') {
    outputText(readyLine(hookHarnesses(report.configs), report.codexDetected && !report.codexWired ? ['Codex'] : []))
  } else {
    outputText('✗ Issues detected.')
    if (!report.hooksInstalled || !report.mcpRegistered) {
      outputText('  Fix: run `npx @plur-ai/plur init`')
    } else if (report.claudeCodeMcp && !report.claudeCodeMcp.registered && hookHarnesses(report.configs).includes('Claude Code')) {
      outputText(`  Fix: ${report.claudeCodeMcp.fix ?? 'run `plur init`'}`)
    }
    if (report.hooksInstalled && report.mcpRegistered && !report.handshake.ok && !report.handshake.skipped) {
      outputText('  Fix: ensure `npx` is reachable from Claude Desktop')
      outputText('       — try launching Claude from your terminal once,')
      outputText('       — or replace the plur entry command with an absolute path to your shell.')
    }
    if (report.outbox && !report.outbox.ok && !report.outbox.file_problem) {
      outputText(report.outbox.claims_problem
        ? '  Fix: make the PLUR store\'s cache/outbox-claims folder writable (disk space, permissions), then `plur outbox --flush`.'
        : '  Fix: see the Outbox line above — queued team writes need a person to act.')
    }
    for (const t of report.tokenEnvUnset ?? []) outputText(`  Fix: ${t.fix}`)
    if (report.folderMap) outputText(`  Fix: ${report.folderMap.fixable ? `run \`${report.folderMap.repair}\`` : 'edit the folder map by hand'} — see the Folder map line above.`)
    if (report.cursorProjectDetected && !report.cursorWired) {
      outputText('  Fix: run `plur init --cursor` from this project — this project\'s own')
      outputText('       .cursor/ config is incomplete even though other checks above passed.')
    }
    if (report.embedder.vcRuntime) {
      outputText(`  Fix: ${report.embedder.vcRuntime.fix}`)
    } else if (!report.embedder.modelLoaded && !report.embedder.disabled && report.embeddingLibrary !== null) {
      outputText('  Fix: from the @plur-ai/core package directory, run a script that imports')
      outputText('       @huggingface/transformers and calls pipeline() once to trigger the')
      outputText('       BGE-small-en-v1.5 download (~130MB).')
    }
  }
}

/**
 * Render the report in text mode. With --quiet, only the banner is dropped;
 * every finding, including passing lines, always prints.
 */
export function printText(report: DoctorReport, flags?: GlobalFlags): void {
  const color = colorEnabled()
  const fixCommands: string[] = []
  let problems = false
  const outputText = (t: string) => {
    if (/^\s*(✗|⚠)/u.test(t)) problems = true
    for (const m of t.matchAll(/`((?:plur|npx) [^`]+)`/g)) if (!fixCommands.includes(m[1])) fixCommands.push(m[1])
    writeText(paintStatusLine(t, color))
  }
  const command = (c: string) => {
    if (!fixCommands.includes(c)) fixCommands.push(c)
    writeText(`      ${paint('cyan', c, color)}`)
  }
  const ctx: FormatCtx = { color, tick: b => (b ? '✓' : '✗'), outputText, command }

  writeInfo(`${paint('bold', 'plur doctor', color)} ${paint('dim', '— Claude Code / Claude Desktop / Cursor / Codex / Antigravity / opencode / Vibe / Copilot diagnostic', color)}`, flags)
  writeInfo('', flags)
  printConfigFiles(report, ctx)
  printWiringSection(report, flags, ctx)
  printHarnessesSection(report, ctx)
  printShimsAndStoreSection(report, flags, ctx)
  printHandshakeAndEmbedderSection(report, ctx)
  printOverallSection(report, ctx)

  if (problems && fixCommands.length > 0) {
    writeText('')
    writeText(paint('bold', 'Commands to run:', color))
    for (const c of fixCommands) writeText(`    ${paint('cyan', c, color)}`)
  }
}
