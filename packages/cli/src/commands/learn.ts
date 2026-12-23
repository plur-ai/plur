import { assessLearnCompleteness, changeWarnings, heldBy, type Epistemic, type LearnContext, type MeasuredUnder, type Verticals } from '@plur-ai/core'
import { extensionFields } from '../lib/extension-output.js'
import { hintsOption, takeHint } from '../lib/hints.js'
import { withLockedConfirmation } from '../lib/locked-confirm.js'
import type { FlagValues } from '../lib/parse-flags.js'
import { parseReaders, scopeArg } from '@plur-ai/core'
import { deriveFlags, parseFlags, type FlagSpec } from '../lib/parse-flags.js'
import { createPlur, type GlobalFlags } from '../plur.js'
import { shouldOutputJson, outputJson, outputText, outputInfo, exit } from '../output.js'

/**
 * Flags this command accepts. Anything else is refused rather than silently
 * dropped.
 */
export const FLAG_SPEC = {
  scope: { flag: '--scope', kind: 'string' },
  type: { flag: '--type', kind: 'string' },
  domain: { flag: '--domain', kind: 'string' },
  source: { flag: '--source', kind: 'string' },
  rationale: { flag: '--rationale', kind: 'string' },
  tags: { flag: '--tags', kind: 'string' },
  visibility: { flag: '--visibility', kind: 'string' },
  readers: { flag: '--readers', kind: 'string' },
  abstract: { flag: '--abstract', kind: 'string' },
  derivedFrom: { flag: '--derived-from', kind: 'string' },
  knowledgeAnchors: { flag: '--knowledge-anchors', kind: 'string' },
  dualCoding: { flag: '--dual-coding', kind: 'string' },
  supersedes: { flag: '--supersedes', kind: 'string' },
  license: { flag: '--license', kind: 'string' },
  claimClass: { flag: '--claim-class', kind: 'string' },
  assertedBy: { flag: '--asserted-by', kind: 'string' },
  body: { flag: '--body', kind: 'string' },
  kind: { flag: '--kind', kind: 'string' },
  outcome: { flag: '--outcome', kind: 'string' },
  commitment: { flag: '--commitment', kind: 'string' },
  lockedReason: { flag: '--locked-reason', kind: 'string' },
  contraindications: { flag: '--contraindications', kind: 'string' },
  measuredUnder: { flag: '--measured-under', kind: 'string' },
  verticals: { flag: '--verticals', kind: 'string' },
  epistemic: { flag: '--epistemic', kind: 'string' },
  reconsiderWhen: { flag: '--reconsider-when', kind: 'string' },
  strict: { flag: '--strict', kind: 'boolean' },
  hint: { flag: '--hint', kind: 'strings' },
} as const satisfies FlagSpec

export const { FLAGS, FLAGS_WITH_VALUES } = deriveFlags(FLAG_SPEC)

type LearnFlagValues = FlagValues<typeof FLAG_SPEC>

function parseJsonFlag<T>(flag: string, raw: string): T {
  try {
    return JSON.parse(raw) as T
  } catch {
    exit(1, `Error: ${flag} expects valid JSON, got: ${raw}`)
    throw new Error('unreachable')
  }
}

function oneOf<T extends string>(flag: string, raw: string | undefined, allowed: readonly T[]): T | undefined {
  if (raw === undefined) return undefined
  if (!(allowed as readonly string[]).includes(raw)) exit(1, `Unknown ${flag} "${raw}". One of: ${allowed.join(', ')}.`)
  return raw as T
}

function parseListFlag(flag: string, raw: string): string[] {
  const trimmed = raw.trim()
  if (trimmed.startsWith('[')) {
    const parsed = parseJsonFlag<unknown>(flag, trimmed)
    if (!Array.isArray(parsed) || !parsed.every(x => typeof x === 'string')) {
      exit(1, `Error: ${flag} JSON must be an array of strings, got: ${raw}`)
    }
    return parsed.map(s => s.trim()).filter(Boolean)
  }
  return trimmed.split(';').map(s => s.trim()).filter(Boolean)
}

function parseCommitmentFlags(v: LearnFlagValues): Partial<LearnContext> {
  const out: Partial<LearnContext> = {}
  const commitment = oneOf('--commitment', v.commitment, ['exploring', 'leaning', 'decided', 'locked', 'draft'] as const)
  if (commitment !== undefined) out.commitment = commitment
  if (v.lockedReason !== undefined) out.locked_reason = v.lockedReason
  if (v.strict) out.strict = true
  return out
}

function parseRichMetadataFlags(v: LearnFlagValues): Partial<LearnContext> {
  const out: Partial<LearnContext> = {}
  if (v.contraindications !== undefined) out.contraindications = parseListFlag('--contraindications', v.contraindications)
  if (v.measuredUnder !== undefined) out.measured_under = parseJsonFlag<MeasuredUnder>('--measured-under', v.measuredUnder)
  if (v.verticals !== undefined) out.verticals = parseJsonFlag<Verticals>('--verticals', v.verticals)
  if (v.epistemic !== undefined) out.epistemic = parseJsonFlag<Epistemic>('--epistemic', v.epistemic)
  if (v.reconsiderWhen !== undefined) out.reconsider_when = parseListFlag('--reconsider-when', v.reconsiderWhen)
  return out
}

/**
 * How long `plur learn` waits for a team server before saving to the outbox,
 * in ms. The save itself is never cut short; only the server leg is.
 */
export const REMOTE_WRITE_TIMEOUT_MS = 5_000

export async function run(args: string[], flags: GlobalFlags): Promise<void> {
  const plur = createPlur(flags)
  const parsed = parseFlags(args, FLAG_SPEC)
  if (parsed.error) exit(1, parsed.error)
  const v = parsed.values

  const hints: Record<string, unknown> = {}
  for (const h of v.hint) takeHint(h, hints)
  let statement = parsed.positionals[0] ?? ''
  // No hardcoded scope: when --scope is absent the scope key is OMITTED
  // from the LearnContext entirely so it flows through the unscoped-routing logic
  // (_guardSensitiveScope → _resolveUnscopedScope → auto-route or unscoped_default,
  // default global). Passing scope:'global' here would bypass that.
  const scope = v.scope
  const scopeProvided = v.scope !== undefined
  const domain = v.domain
  const source = v.source
  const rationale = v.rationale
  const tags = v.tags !== undefined ? v.tags.split(',').map(t => t.trim()).filter(Boolean) : undefined
  const readers = v.readers
  const abstract = v.abstract
  const derivedFrom = v.derivedFrom
  const supersedes = v.supersedes !== undefined ? v.supersedes.split(',').map(t => t.trim()).filter(Boolean) : undefined
  const body = v.body
  const outcome = v.outcome

  const type = oneOf('--type', v.type, ['behavioral', 'terminological', 'procedural', 'architectural'] as const) ?? 'behavioral'
  const visibility = oneOf('--visibility', v.visibility, ['private', 'public', 'template'] as const)
  const claimClass = oneOf('--claim-class', v.claimClass, ['observed', 'documented', 'structural', 'asserted', 'inferred', 'revised'] as const)
  const kind = oneOf('--kind', v.kind, ['rule', 'tool', 'fact', 'preference', 'experience', 'failure_lesson'] as const)
  const knowledgeAnchors = v.knowledgeAnchors !== undefined
    ? parseJsonFlag<Array<{ path: string; relevance?: string; snippet?: string }>>('--knowledge-anchors', v.knowledgeAnchors)
    : undefined
  const dualCoding = v.dualCoding !== undefined
    ? parseJsonFlag<{ example?: string; analogy?: string }>('--dual-coding', v.dualCoding)
    : undefined
  const richFlags: Partial<LearnContext> = { ...parseCommitmentFlags(v), ...parseRichMetadataFlags(v) }

  let license: string | undefined
  if (v.license !== undefined) {
    license = v.license.trim()
    if (!license) exit(1, '--license needs a licence identifier, for example cc-by-4.0.')
  }
  let assertedBy: string | undefined
  if (v.assertedBy !== undefined) {
    assertedBy = v.assertedBy.trim()
    if (!assertedBy) exit(1, '--asserted-by needs a name, for example local:maintainer.')
  }

  if (!statement && !process.stdin.isTTY) {
    const chunks: Buffer[] = []
    for await (const chunk of process.stdin) chunks.push(chunk)
    statement = Buffer.concat(chunks).toString('utf-8').trim()
  }

  if (!statement) {
    exit(1, 'Usage: plur learn <statement> [--scope <scope>] [--type <type>] [--domain <domain>] ' +
      '[--source <s>] [--rationale <r>] [--tags a,b,c] [--visibility private|public|template] [--readers <who>] ' +
      '[--abstract <id>] [--derived-from <id>] [--knowledge-anchors <json>] [--dual-coding <json>] ' +
      '[--supersedes id1,id2] [--license <spdx-id>] [--claim-class <kind>] [--asserted-by <who>] ' +
      '[--body <text>] [--kind <kind>] [--outcome <o>] [--commitment <exploring|leaning|decided|locked|draft>] ' +
      '[--locked-reason <reason>] [--contraindications <json-or-semicolon-list>] [--measured-under <json>] ' +
      '[--verticals <json>] [--epistemic <json>] [--reconsider-when <json-or-semicolon-list>] [--strict]\n' +
      '       plur learn [flags] -- <statement>   (a statement that starts with "-")\n\n' +
      '  --license      which licence governs reuse of this memory, e.g. cc-by-4.0.\n' +
      '                 Leave it out and a default applies that nobody chose, and\n' +
      '                 a provenance record will say so.\n' +
      '  --claim-class  observed | documented | structural | asserted | inferred | revised.\n' +
      '                 Whether somebody stated this or a model worked it out.\n' +
      '  --asserted-by  who is answerable for it. Any address: a local name, a\n' +
      '                 Decentralized Identifier, or an identifier for a process.\n' +
      '  --readers      who may read it inside its scope: author, or names separated by\n' +
      '                 commas, a role as role:<name>. A filter on this machine, not a\n' +
      '                 lock: whoever can open the store files reads everything. The\n' +
      '                 memory is not sent to a team server, a shared repository or a pack.\n' +
      '  --body         the structured form: When / Asks / Do / Why / Pitfalls / Anchors,\n' +
      '                 about 300 tokens at most. Indexed for recall.\n' +
      '  --kind         rule | tool | fact | preference | experience | failure_lesson.\n' +
      '  --outcome      success | failure, or a short stated result — only when stated.\n' +
      '  --commitment   exploring | leaning | decided | locked | draft.\n' +
      '  --locked-reason    why this memory is locked (used with --commitment locked).\n' +
      '  --contraindications  JSON string array or semicolon-separated list of when NOT to apply.\n' +
      '  --measured-under     JSON object of measurement dimensions (model, dataset, hardware, ...).\n' +
      '  --verticals          JSON object of namespaced vertical bags (e.g. {"trading":{...}}).\n' +
      '  --epistemic          JSON epistemic block ({"status":"falsified",...}).\n' +
      '  --reconsider-when    JSON string array or semicolon-separated trigger conditions.\n' +
      '  --strict             reject writes missing rationale, claim_class, kind, or domain.')
  }

  // Build the context conditionally: when --scope is absent, OMIT the scope key
  // (not scope:'global', not scope:undefined) — _guardSensitiveScope checks
  // `context?.scope == null`, which is true for an absent key, reaching the
  // unscoped routing path. When --scope is present it is honored as-is.
  // Forward the parsed context fields. Only include a key when it was actually
  // provided so an absent flag stays absent in the LearnContext (matches the
  // scope-omission contract above and avoids planting undefined keys that the
  // core defaults would otherwise resolve).
  const ctx = {
    type,
    domain,
    source,
    ...(license !== undefined ? { license } : {}),
    ...(claimClass !== undefined ? { claim_class: claimClass } : {}),
    ...(assertedBy !== undefined ? { attribution: { asserted_by: assertedBy } } : {}),
    ...(scopeProvided ? { scope } : {}),
    ...(rationale !== undefined ? { rationale } : {}),
    ...(tags !== undefined ? { tags } : {}),
    ...(visibility !== undefined ? { visibility } : {}),
    ...(readers !== undefined ? { readers: parseReaders(readers) } : {}),
    ...(abstract !== undefined ? { abstract } : {}),
    ...(derivedFrom !== undefined ? { derived_from: derivedFrom } : {}),
    ...(knowledgeAnchors !== undefined ? { knowledge_anchors: knowledgeAnchors } : {}),
    ...(dualCoding !== undefined ? { dual_coding: dualCoding } : {}),
    ...(supersedes !== undefined ? { supersedes } : {}),
    ...(body !== undefined || kind !== undefined || outcome !== undefined
      ? { structured_data: {
          ...(body !== undefined ? { body } : {}),
          ...(kind !== undefined ? { kind: kind as 'rule' } : {}),
          ...(outcome !== undefined ? { outcome } : {}),
        } }
      : {}),
    ...richFlags,
    // A CLI invocation is a session too, so sources[].session_id is never null.
    // PLUR_SESSION_ID lets a wrapping harness thread its own id through;
    // otherwise the run identifies itself as a CLI run.
    session_id: process.env.PLUR_SESSION_ID || `cli:${process.pid}`,
    ...hintsOption(hints),
  }

  // ALWAYS use learnRouted (not learn): learn() stamps _demoted but does NOT do
  // remote-outbox routing for shared scopes; only learnRouted() does — so an
  // explicit `--scope group:engineering` on learn() would silently drop the
  // remote push.
  //
  // The deadline lives in core and covers the server request only. Do not race
  // the whole call against a timer and exit: that would cut short local writes
  // into large stores, leave the store lock behind, and exit before core's
  // outbox fallback runs. A server that does not answer in time takes the
  // outbox; this awaits whatever core does. Exit 1 only when core throws.
  const engram = await withLockedConfirmation(ownerConfirmed => plur.learnRouted(statement, ctx, { remoteTimeoutMs: REMOTE_WRITE_TIMEOUT_MS, ownerConfirmed }))

  // Where the engram went — remote, outbox or local. A shared scope that
  // stayed local also carries a warning, because nothing else would tell the
  // user their team save never left this machine.
  const delivered = plur.deliveryOf(engram, scopeProvided ? scope : undefined)
  // Report the id in the form the read paths hand back, as the MCP plur_learn
  // does. A server-minted id is bare and can collide with ids minted on this
  // machine the same day; the namespaced form (`ENG-GTE-…`) names the store. An
  // outbox row keeps its local id: it sits in the local store until the retry lands.
  // So does a save an extension holds for review.
  const held = heldBy(engram)
  const reportedId = delivered.delivery === 'outbox' || held ? engram.id : plur.readIdFor(engram)

  // Surface a scope demotion instead of swallowing it silently.
  // When learnRouted demotes a sensitive shared-scope write to local/private it
  // stamps structured_data._demoted; mirror the MCP display contract (tools.ts)
  // so the CLI user sees why the engram did not land at the requested scope.
  const demoted = (engram as { structured_data?: { _demoted?: { from: string; to: string; patterns: string } } })
    .structured_data?._demoted

  // Missing-domain nudge — mirrors the MCP domain_hint
  // contract in tools.ts. An engram without a `domain` cannot auto-route (the
  // domain-prefix channel is the only signal that reliably clears the
  // auto-route threshold). Fire only when routing was on the table: no
  // --domain, no --scope, the write did NOT auto-route, and at least one
  // registered scope declares covers. Advisory only — never fails the write.
  let domainHint: string | undefined
  const routed = (engram as { structured_data?: { _routed?: { scope: string; confidence: number; reason: string } } })
    .structured_data?._routed
  // Both routing outcomes are reported: each changes where the engram ended up,
  // which a write command must be able to say.
  const routeRefused = (engram as { structured_data?: { _routeRefused?: { scope: string; confidence: number; reason: string } } })
    .structured_data?._routeRefused
  if (!domain && !scopeProvided && !routed) {
    try {
      const coversScopes = plur.listScopeMetadata()
        .filter(md => (md.covers?.length ?? 0) > 0)
        .map(md => md.scope)
      if (coversScopes.length > 0) {
        domainHint =
          `No domain set — without a dotted domain this engram cannot auto-route to a covers-declaring scope ` +
          `(${coversScopes.join(', ')}). Pass --domain "<org>.<team>.<area>" (e.g. "plur.engineering.mcp").`
      }
    } catch { /* advisory only */ }
  }

  // With learn.reinforce_exact on, an exact restatement
  // reinforced an existing engram instead of writing a new one.
  const reinforced = plur.reinforcementOf(engram)
  const completeness = assessLearnCompleteness(engram)

  if (shouldOutputJson(flags)) {
    outputJson({
      id: reportedId,
      ...(reinforced ? { decision: 'REINFORCE', existing_id: reinforced.existing_id, swallowed: reinforced.swallowed } : {}),
      statement: engram.statement,
      scope: engram.scope,
      type: engram.type,
      domain: engram.domain ?? null,
      completeness,
      delivery: delivered.delivery,
      ...(held ? { held_by: held } : {}),
      ...extensionFields({ extensions: plur.extensionsOf(engram) }),
      destination: delivered.destination,
      ...(delivered.reason ? { delivery_reason: delivered.reason, delivery_reason_code: delivered.reason_code } : {}),
      ...(delivered.warning ? { delivery_warning: delivered.warning } : {}),
      // Include the demotion only when it happened; include requested_scope ONLY
      // when --scope was passed, to avoid a confusing requested_scope on an
      // unscoped write that demoted from the resolved default.
      ...(demoted
        ? { demoted: { from: demoted.from, to: demoted.to, patterns: demoted.patterns }, ...(scopeProvided ? { requested_scope: demoted.from } : {}) }
        : {}),
      ...(domainHint ? { domain_hint: domainHint } : {}),
      ...(changeWarnings([], engram.statement).length ? { warnings: changeWarnings([], engram.statement) } : {}),
      ...(routed ? { routed: { scope: routed.scope, confidence: routed.confidence, reason: routed.reason } } : {}),
      ...(routeRefused ? { route_refused: { scope: routeRefused.scope, confidence: routeRefused.confidence, reason: routeRefused.reason } } : {}),
    })
  } else {
    // Confirmation of a requested mutation → suppressed by --quiet.
    outputInfo(reinforced
      ? `Reinforced the existing engram: "${engram.statement}" (your text "${reinforced.swallowed}" says the same)`
      : `Learned: "${engram.statement}"`, flags)
    outputInfo(`  ID: ${reportedId} | Scope: ${engram.scope} | Type: ${engram.type}${engram.domain ? ` | Domain: ${engram.domain}` : ''}`, flags)
    // Not in use yet, whatever "Learned" suggests: never suppressed.
    if (held) outputText(`  Waiting for review: the extension "${held}" holds it as a draft, so it is not loaded automatically.`)
    if (delivered.delivery === 'outbox') {
      // Not where a reader assumes a team save went — never suppressed.
      // The reason names the scope and the cause, so there is no "Saved:" line.
      outputText(`  Queued in the outbox: ${delivered.reason ?? `saved on this machine and queued for ${engram.scope}.`}`)
    } else if (delivered.explained) {
      outputText(`  Saved: ${delivered.destination}`)
    } else outputInfo(`  Saved: ${delivered.destination}`, flags)
    if (demoted) {
      // The write landed somewhere OTHER than requested — never suppressed.
      outputText(
        `  Warning: Sensitive content (${demoted.patterns}) detected — stored at ` +
        `${demoted.to}/private instead of ${demoted.from}; re-scope deliberately if false positive.`,
      )
    }
    if (delivered.warning) {
      // Same class as the demotion: the write is not where a reader of the
      // command would assume, so it is never suppressed by --quiet.
      outputText(`  Warning: ${delivered.warning}`)
    }
    if (routed) {
      // Where it landed, when the caller did not choose — same class as the
      // demotion above: the write is not where a reader of the command would
      // assume, so it is stated rather than hinted.
      outputText(
        `  Note: No scope was given — auto-routed to ${routed.scope} ` +
        `(confidence ${routed.confidence}) because its content matched that scope's covers. ` +
        `Pass --scope to choose deliberately.`,
      )
    }
    if (routeRefused) {
      outputText(
        `  Warning: No scope was given. This content matched the shared scope ${routeRefused.scope} ` +
        `(confidence ${routeRefused.confidence}), which unscoped writes are never auto-routed into — ` +
        `it was stored at ${engram.scope} instead. Pass --scope ${scopeArg(routeRefused.scope) ?? '<that scope>'} if it belongs to ` +
        `the team, or move it with plur rescope.`,
      )
    }
    for (const w of changeWarnings([], engram.statement)) outputInfo(`  Warning: ${w}`, flags)
    for (const w of completeness.warnings) outputInfo(`  Completeness: ${w}`, flags)
    if (domainHint) {
      outputInfo(`  Hint: ${domainHint}`, flags)
    }
  }
}
