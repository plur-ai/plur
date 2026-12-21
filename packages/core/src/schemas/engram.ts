import { z } from 'zod'

// === Core sub-schemas ===

export const ActivationSchema = z.object({
  retrieval_strength: z.number().min(0).max(1),
  storage_strength: z.number().min(0).max(1),
  frequency: z.number().int().min(0),
  last_accessed: z.string().describe('Date or ISO 8601 timestamp of last access.'),
}).describe('ACT-R activation parameters driving decay and ranking. STABLE.')

export const KnowledgeTypeSchema = z.object({
  memory_class: z.enum(['semantic', 'episodic', 'procedural', 'metacognitive']),
  cognitive_level: z.enum(['remember', 'understand', 'apply', 'analyze', 'evaluate', 'create'])
    .describe("Bloom's taxonomy level."),
})

export const KnowledgeAnchorSchema = z.object({
  path: z.string().describe('Path to a grounding document/file.'),
  relevance: z.enum(['primary', 'supporting', 'example']).default('supporting'),
  snippet: z.string().max(200).optional(),
  snippet_extracted_at: z.string().optional(),
})

export const AssociationSchema = z.object({
  target_type: z.enum(['engram', 'document']),
  target: z.string().describe('ID or path of the association target.'),
  strength: z.number().min(0).max(0.95),
  type: z.enum(['semantic', 'temporal', 'causal', 'co_accessed']),
  updated_at: z.string().optional(),
})

export const DualCodingSchema = z.object({
  example: z.string().optional(),
  analogy: z.string().optional(),
}).describe('Worked example and/or analogy (dual coding). At least one of example or analogy MUST be provided (enforced at runtime by the Zod .refine below).').refine(
  d => d.example || d.analogy,
  'At least one of example or analogy must be provided'
)

export const RelationsSchema = z.object({
  broader: z.array(z.string()).default([]),
  narrower: z.array(z.string()).default([]),
  related: z.array(z.string()).default([]),
  conflicts: z.array(z.string()).default([]),
  /** IDs of engrams this one intentionally replaces (skipped by tension scan). */
  supersedes: z.array(z.string()).default([]),
  /** Reverse edge of `supersedes`: IDs of engrams that replace this one. */
  superseded_by: z.array(z.string()).default([]),
}).describe('Typed graph edges between engram IDs.')

export const ProvenanceSchema = z.object({
  origin: z.string(),
  chain: z.array(z.string()).default([]),
  signature: z.string().nullable().default(null)
    .describe('RESERVED. Detached signature over the engram. Algorithm and canonicalization not yet specified — see ENGRAM-STANDARD-v1.md §7.'),
  license: z.string().default('cc-by-sa-4.0'),
}).describe('Origin and signing chain. STABLE for origin/chain/license; signature is RESERVED (see ENGRAM-STANDARD-v1.md §7).')

/** Fallback `attribution.asserted_by` when no identity is configured (never taken from the OS account). */
export const ATTRIBUTION_UNIDENTIFIED = 'unidentified'

export const AttributionSchema = z.object({
  asserted_by: z.string().optional()
    .describe('Address of who or what asserted this. Any form. Use ATTRIBUTION_UNIDENTIFIED when nobody was identified.'),
  runtime: z.object({
    name: z.string(),
    version: z.string().optional(),
  }).optional().describe('The calling app or agent runtime, with its version when known. Omitted when unknown.'),
  model: z.object({
    name: z.string(),
    prompt_id: z.string().optional(),
    prompt_version: z.string().optional(),
    prompt_sha256: z.string().optional(),
  }).optional().describe('The model behind a decision, and which prompt it ran. Prompt TEXT is never stored, only a hash.'),
  tool: z.object({
    name: z.string(),
    version: z.string().optional(),
  }).optional().describe('The tool that wrote this engram, such as plur-core, an extractor or an importer.'),
  on_behalf_of: z.string().optional()
    .describe('The party the runtime acted for. Becomes prov:actedOnBehalfOf.'),
}).describe('Who is answerable for this engram. All fields optional; omit rather than guess.')

/** Who may read a memory inside its scope. See readers.ts. */
export const ReadersSchema = z.object({
  mode: z.enum(['author', 'named', 'scope']),
  principals: z.array(z.string().min(1)).optional(),
  roles: z.array(z.string().min(1)).optional(),
}).describe('Who may read this engram inside its scope: its author, named principals and roles, or everyone in the scope. Absent means everyone in the scope. A reader that cannot interpret the value MUST NOT serve the engram. On a local store this is a filter, not access control.')

/** Epistemic provenance of the claim; reused by the repository extractor. */
export const ClaimClassSchema = z.enum([
  'observed',    // a plain record of something that happened
  'documented',  // taken from prose a human wrote
  'structural',  // read off the shape of an artifact
  'asserted',    // stated outright by a person or agent
  'inferred',    // worked out by a model from other engrams
  'revised',     // a rewrite of an earlier version
]).describe('What kind of claim this is. Omitted when it genuinely cannot be determined.')

export const FeedbackSignalsSchema = z.object({
  positive: z.number().int().default(0),
  negative: z.number().int().default(0),
  neutral: z.number().int().default(0),
  /** How many of the ratings above a hook worked out from a reply. Ranking counts those at half weight; confidence and fading leave them out. */
  auto: z.object({
    positive: z.number().int().default(0),
    negative: z.number().int().default(0),
    neutral: z.number().int().default(0),
  }).optional(),
})

// === Structured entity extraction ===

export const EntityRefSchema = z.object({
  name: z.string(),
  type: z.enum([
    'person', 'organization', 'technology',
    'concept', 'project', 'tool', 'place',
    'event', 'standard', 'other',
  ]),
  uri: z.string().url().optional(),
})

// === Temporal anchoring (Zep-inspired bi-temporal) ===

export const TemporalSchema = z.object({
  learned_at: z.string(),
  valid_from: z.string().optional(),
  valid_until: z.string().optional(),
  ingested_at: z.string().optional(),
}).describe('Bi-temporal anchoring (Zep-inspired). When is this knowledge true?')

// === Usage tracking (hit/miss) ===

export const UsageStatsSchema = z.object({
  injections: z.number().int().default(0),
  hits: z.number().int().default(0),
  misses: z.number().int().default(0),
  last_hit_at: z.string().optional(),
})

// === Episodic memory fields ===

export const EpisodicFieldsSchema = z.object({
  emotional_weight: z.number().int().min(1).max(10).default(5),
  confidence: z.number().int().min(1).max(10).default(5),
  trigger_context: z.string().optional(),
  journal_ref: z.string().optional(),
})

// === Version lineage ===

export const PreviousVersionRefSchema = z.object({
  event_id: z.string(),
  changed_at: z.string(),
})

// === Exchange metadata (marketplace fitness) ===

export const ExchangeMetadataSchema = z.object({
  fitness_score: z.number().min(0).max(1).optional(),
  environmental_diversity: z.number().int().default(0),
  adoption_count: z.number().int().default(0),
  contradiction_rate: z.number().min(0).max(1).default(0),
})

// === Memory-stream insight engrams ===

/** Serendipity objective = unexpectedness × relevance (Kotkov et al., JCST 2020). */
export const SerendipitySchema = z.object({
  unexpectedness: z.number().min(0).max(1),
  relevance: z.number().min(0).max(1),
  score: z.number().min(0).max(1),
})

/** Downstream fate of a surfaced insight (substrate for acted-upon rate). */
export const InsightFateSchema = z.enum([
  'surfaced',   // shown in a briefing; no downstream action yet
  'promoted',   // became a durable engram / zettel
  'cited',      // referenced in later journal/work
  'tasked',     // converted to a GTD task
  'dismissed',  // user/LLM rejected it
  'expired',    // decayed out of the buffer unused
])

export const InsightFieldSchema = z.object({
  /** Synthesis operation: `distill`, `consolidate`, `dream` (speculative, never auto-promoted), or on-demand lenses. */
  operation: z.enum(['distill', 'consolidate', 'dream', 'connect', 'emerge', 'drift']),
  synthesized_at: z.string(),

  /** Grounding state: `ungrounded` is never surfaced; `speculative` dreams cannot be promoted until re-grounded to `verified`. */
  grounding: z.enum(['verified', 'unverified', 'ungrounded', 'speculative']).default('unverified'),
  /** The episode-log slice this insight was distilled from (evidence trail). */
  source_episode_ids: z.array(z.string()).default([]),

  /** Distinct objective for connect/emerge/dream insights. */
  serendipity: SerendipitySchema.optional(),

  fate: InsightFateSchema.default('surfaced'),
  /** Engram id / zettel path / task id the insight became, if acted upon. */
  fate_ref: z.string().optional(),
  fate_at: z.string().optional(),
  /** How many briefings have surfaced this insight (acted-upon-rate denominator). */
  surfaced_count: z.number().int().min(0).default(0),
}).refine(
  i => i.fate !== 'promoted' || i.grounding === 'verified',
  { message: 'A promoted insight must be grounded (grounding=verified); speculative dreams cannot be promoted until re-grounded.', path: ['grounding'] },
)

// ETL extraction provenance in `structured_data.extraction`.
// Never seed `extraction.confidence` from feedback-derived `computeConfidence()` or `episodic.confidence`.
export const ExtractionProvenanceSchema = z.object({
  confidence: z.number().min(0).max(1).optional()
    .describe('0-1 classifier confidence at extraction time. Frozen at write; distinct from feedback-derived computeConfidence() and from episodic.confidence.'),
  source_commit: z.string().optional()
    .describe('Git SHA of the source repository at extraction time (reproducibility).'),
  extractor_version: z.string().optional()
    .describe('Version of the extracting CLI/tool (schema-migration handle). Complementary to the pack-level capsule producer field.'),
}).passthrough()
  .describe('ETL extraction provenance convention carried in structured_data.extraction. Not wired into EngramSchema.')

export type ExtractionProvenance = z.infer<typeof ExtractionProvenanceSchema>

/** Read validated `structured_data.extraction`, or `null` if absent or malformed (never throws). */
export function getExtractionProvenance(
  engram: { structured_data?: Record<string, unknown> | null },
): ExtractionProvenance | null {
  const extraction = engram.structured_data?.['extraction']
  if (extraction === undefined || extraction === null) return null
  const parsed = ExtractionProvenanceSchema.safeParse(extraction)
  return parsed.success ? parsed.data : null
}

// Measurement context for numeric/benchmark claims (all fields optional; absent = unknown).
export const MeasuredUnderSchema = z.object({
  /** Model or system variant under which the measurement was taken (e.g. 'claude-opus-4', 'gpt-4o'). */
  model: z.string().optional(),
  /** Source environment type (e.g. 'local-git', 'gitlab', 'bench', 'production'). */
  source_type: z.string().optional(),
  /** Hardware or runtime tier (e.g. 'M3-Pro-36GB', 'A100', 'CI-runner'). */
  hardware: z.string().optional(),
  /** Dataset or workload identifier (e.g. 'LongMemEval-S', 'plur-bench-2026-Q2'). */
  dataset: z.string().optional(),
  /** ISO date (YYYY-MM-DD) the measurement was taken. */
  date: z.string().optional(),
}).passthrough()
  .describe('Context under which a numeric or benchmark-derived measurement was taken. All fields optional — absent means unknown.')

export type MeasuredUnder = z.infer<typeof MeasuredUnderSchema>

// === Open Engram Standard v2.1: Epistemic status & namespaced verticals ===

/** Valid vertical namespace identifier (`^[a-z][a-z0-9_-]{1,31}$`). */
export const VERTICAL_NAMESPACE_RE = /^[a-z][a-z0-9_-]{1,31}$/

/** Epistemic standing of an assertion; falsified/inconclusive engrams remain active so negative knowledge stays recallable. */
export const EpistemicStatusSchema = z.enum([
  'untested',
  'inconclusive',
  'confirmed',
  'falsified',
]).describe('Epistemic standing of the claim. Falsified and inconclusive claims stay status=active so negative knowledge remains recallable and stops agents from repeating disproven paths.')

/** Why an experimental or operational claim failed or proved inconclusive. */
export const EpistemicFailureCauseSchema = z.enum([
  'hypothesis_false',
  'sample_insufficient',
  'measurement_error',
  'implementation_defect',
]).describe('Categorized cause when epistemic.status is falsified or inconclusive.')

export const EpistemicSchema = z.object({
  status: EpistemicStatusSchema,
  failure_cause: EpistemicFailureCauseSchema.optional(),
  evidence_refs: z.array(z.string()).optional()
    .describe('Pointers (IDs, URLs, commits, papers, experiment logs) supporting this epistemic status.'),
  contradictory_refs: z.array(z.string()).optional()
    .describe('Pointers to evidence that contradicts or falsifies the claim.'),
}).describe('Structured epistemic state of the claim (Open Engram Standard v2.1). Orthogonal to lifecycle status and commitment.')

/** Namespaced vertical extension bags; each key is a lowercase vertical identifier (`^[a-z][a-z0-9_-]{1,31}$`). */
export const VerticalsSchema = z.record(
  z.string().regex(VERTICAL_NAMESPACE_RE),
  z.record(z.string(), z.unknown()),
).describe('Namespaced domain-vertical metadata (Open Engram Standard v2.1), e.g. { "trading": { ... }, "healthcare": { ... } }. Core preserves namespaces opaquely across storage, packs, hooks, and wire transport.')

export type EpistemicStatus = z.infer<typeof EpistemicStatusSchema>
export type EpistemicFailureCause = z.infer<typeof EpistemicFailureCauseSchema>
export type Epistemic = z.infer<typeof EpistemicSchema>
export type Verticals = z.infer<typeof VerticalsSchema>

// === Main Engram Schema ===

export const EngramSchema = z.object({
  // Identity
  id: z.string().regex(/^(ENG|ABS|META)-[A-Za-z0-9-]+$/)
    .describe('Unique identifier. Class prefix ENG (concrete engram), ABS (abstraction), or META (meta-engram). Canonical concrete form: ENG-YYYY-MMDD-NNN; store-namespaced form: ENG-{PREFIX}-YYYY-MMDD-NNN.'),
  version: z.number().int().min(1).default(2)
    .describe('Schema-shape generation of this engram object (currently 2). Distinct from engram_version, which tracks content evolution.'),
  // Only 'active' and 'retired' are assigned today; 'dormant'/'candidate' remain for legacy store compatibility.
  status: z.enum(['active', 'dormant', 'retired', 'candidate']).describe('Lifecycle state. Assigned values today are active/retired; dormant/candidate are legacy/reserved (see note above).'),
  consolidated: z.boolean().default(false)
    .describe('Whether this engram has been through consolidation (sleep-like batch reprocessing).'),
  type: z.enum(['behavioral', 'terminological', 'procedural', 'architectural'])
    .describe('Top-level classification of the knowledge.'),
  scope: z.string()
    .describe("Hierarchical namespace, e.g. 'global', 'project:my-app', 'group:plur/test'. Free-form string; ':' separates scope kind from path."),
  // Optional (not defaulted) so explicit `private` is distinguishable from unset; read via `effectiveVisibility()`.
  visibility: z.enum(['private', 'public', 'template']).optional()
    .describe("Sharing posture. Absent means private. 'private' engrams, and engrams with no visibility, MUST NOT be exported in packs."),

  // Canonical provenance timestamps (optional so legacy engrams are not stamped with today's date on load).
  created_at: z.string().optional()
    .describe('ISO 8601 timestamp of first mint. Immutable — never rewritten by an update. Absent on engrams written before this field existed and not recoverable from any other record.'),
  updated_at: z.string().optional()
    .describe('ISO 8601 timestamp of the last mutation to this record (statement, scope, commitment, relations). Not touched by reads, decay, injection or feedback — those move activation/usage, not the content.'),

  // Content
  statement: z.string().min(1).describe('The assertion itself — the load-bearing content of the engram.'),
  rationale: z.string().optional().describe('Why this is true / why it matters.'),
  contraindications: z.array(z.string()).optional().describe('Conditions under which the statement does NOT apply.'),

  // Lineage
  source: z.string().optional().describe('Free-text origin (session, document, conversation).'),
  source_patterns: z.array(z.string()).optional().describe('Pattern IDs that contributed to this engram.'),
  derivation_count: z.number().int().min(0).default(1).describe('How many derivation steps produced this engram.'),
  pack: z.string().nullable().default(null).describe('Name of the pack this engram belongs to, or null.'),
  abstract: z.string().nullable().default(null).describe('ID of an ABS- abstraction this engram instantiates, or null.'),
  derived_from: z.string().nullable().default(null).describe('ID of the engram this was derived from, or null.'),

  // Classification
  knowledge_type: KnowledgeTypeSchema.optional(),
  domain: z.string().optional().describe("Dotted domain path, e.g. 'dev/testing' or 'plur.session'."),
  tags: z.array(z.string()).default([]).describe('Free-form tags used for matching and retrieval.'),

  // Activation (ACT-R model)
  activation: ActivationSchema.default({
    retrieval_strength: 0.7,
    storage_strength: 1.0,
    frequency: 0,
    last_accessed: new Date().toISOString().slice(0, 10),
  }),

  // Relations & grounding
  relations: RelationsSchema.optional(),
  associations: z.array(AssociationSchema).default([]),
  knowledge_anchors: z.array(KnowledgeAnchorSchema).default([]),
  dual_coding: DualCodingSchema.optional(),

  // Provenance
  provenance: ProvenanceSchema.optional(),

  /** Who is answerable for this engram. Optional; omitted rather than guessed. */
  attribution: AttributionSchema.optional(),
  readers: ReadersSchema.optional(),

  /** What kind of claim this is. Optional; omitted when undeterminable. */
  claim_class: ClaimClassSchema.optional(),

  // Feedback
  feedback_signals: FeedbackSignalsSchema.default({ positive: 0, negative: 0, neutral: 0 }),

  // === Optional extension fields ===

  /** Typed entity references extracted from statement. Enables graph queries. */
  entities: z.array(EntityRefSchema).optional()
    .describe('Typed entity references extracted from statement. Enables graph queries.'),

  /** Temporal validity window. When is this knowledge true? */
  temporal: TemporalSchema.optional(),

  /** Automatic usage tracking. Injections, hits, misses. */
  usage: UsageStatsSchema.optional(),

  /** Episodic context: emotional weight, confidence, trigger. */
  episodic: EpisodicFieldsSchema.optional(),

  /** Exchange marketplace metadata: fitness, adoption, diversity. */
  exchange: ExchangeMetadataSchema.optional(),

  /** Extensible key-value data for domain-specific fields. */
  structured_data: z.record(z.string(), z.unknown()).optional()
    .describe('Extensible key-value data for domain-specific fields.'),

  /** Memory-stream insight provenance (orthogonal to `type`). */
  insight: InsightFieldSchema.optional(),

  /** Polarity classification: 'do' for directives, 'dont' for prohibitions, null for unclassified. */
  polarity: z.enum(['do', 'dont']).nullable().default(null)
    .describe("'do' for directives, 'dont' for prohibitions, null for unclassified."),

  // === Memory intelligence fields ===
  content_hash: z.string().optional().describe('Hash of normalized statement content, used for dedup.'),
  commitment: z.enum(['exploring', 'leaning', 'decided', 'locked', 'draft']).optional()
    .describe("Commitment level of the asserted knowledge. `draft` marks an engram as pending human approval: core stores and RECALLS it like any other value but NEVER injects it, so an unapproved rule cannot shape an agent's behaviour before someone has agreed to it. Retrieval stays open because reviewing something requires reading it. A positive feedback signal does not advance it (see feedback.ts:nextCommitment) — relevance is not approval."),
  locked_at: z.string().optional().describe("Timestamp when commitment reached 'locked'."),
  locked_reason: z.string().optional().describe('Why this engram was locked.'),

  // === Reference counting ===
  /** Same-scope `learn()` write count (engram retires when decremented to 0). */
  write_count: z.number().int().min(0).default(1)
    .describe('Number of learn() write attempts that resolved to this engram (same-scope re-learns). Engram retires only when this reaches 0. Renamed from reference_count.'),

  /** Number of `inject()` selections (distinct from `activation.frequency` recall count). */
  injection_count: z.number().int().min(0).default(0)
    .describe('Number of times this engram was injected into session context. Distinct from activation.frequency (recall events). Use with feedback_signals for efficacy auditing.'),
  /** Write provenance entries (one per write attempt). */
  sources: z.array(z.object({
    scope: z.string(),
    session_id: z.string().nullable().default(null),
    stored_at: z.string().describe('ISO 8601 timestamp of this write.'),
    validated_by: z.string().optional()
      .describe('Set when this entry records a shared-scope save of the same text: the team scope that validated this engram. The team save itself is written separately.'),
    promoted_from: z.string().optional()
      .describe('Set on the first source of a global copy the recurrence ladder made of a team-store engram: the team scope it was promoted from. The team engram itself is left in its store; `derived_from` names it.'),
  })).default([]).describe('Provenance of each write attempt; one entry per write.'),

  // === Cross-scope recurrence ===
  /** Cross-scope re-learn count; drives auto-broadening and commitment escalation. */
  recurrence_count: z.number().int().min(0).default(0)
    .describe('Number of times this content was re-learned at a DIFFERENT scope than the original. Evidence of universal applicability.'),

  // === History & evolution fields ===
  engram_version: z.number().int().min(1).default(1)
    .describe('Content-evolution version (incremented when the statement materially changes).'),
  previous_version_ref: PreviousVersionRefSchema.optional(),
  episode_ids: z.array(z.string()).default([])
    .describe('IDs of episodes (raw conversational events) that produced or reinforced this engram.'),

  // === Retrieval & injection fields ===
  summary: z.string().max(80).optional().describe('Short (<=80 char) injection-friendly summary.'),

  /** Always-load flag: eligible on every session start regardless of keyword overlap, within token budget. */
  pinned: z.boolean().optional()
    .describe(
      'Always-load flag. If true, this engram is eligible for injection every ' +
      'session regardless of keyword relevance. Tier is controlled by pinned_tier. ' +
      'Use sparingly — see pinned_tier and pinned_priority for budget semantics.'
    ),

  /** Pinned budget tier (`hard` capped by `pinned_hard_ratio`, or `soft` default); pins never outrank origin order. */
  pinned_tier: z.enum(['hard', 'soft']).optional()
    .describe(
      'Tier within the pinned budget. "hard": a sub-cap inside the pinned quota ' +
      '(injection.pinned_hard_ratio of it, default 0.5), filled first within each ' +
      'origin; a write that would grow the hard tier past its cap is rejected. ' +
      '"soft": gets what the hard tier leaves, ordered by pinned_priority then ' +
      'relevance score. Default when omitted: "soft".'
    ),

  /** Soft-tier priority 1–100 (default 50; ignored for `hard`; cleared on unpin). */
  pinned_priority: z.number().int().min(1).max(100).optional()
    .describe(
      'Soft-tier priority. 1 (lowest) to 100 (highest). Default 50. Higher is ' +
      'selected first within an origin; ties fall back to relevance score. ' +
      'Ignored for pinned_tier="hard".'
    ),

  /** Measurement context for numeric/benchmark claims (skipped/floored by tension scan when configs differ). */
  measured_under: MeasuredUnderSchema.optional(),

  /** Namespaced domain-vertical extension bags (Open Engram Standard v2.1). */
  verticals: VerticalsSchema.optional(),

  /** Epistemic standing of the claim (Open Engram Standard v2.1). */
  epistemic: EpistemicSchema.optional(),

  /** Conditions under which this claim or falsified result should be re-evaluated (Open Engram Standard v2.1). */
  reconsider_when: z.array(z.string()).optional()
    .describe('Explicit trigger conditions under which a claim or falsified experiment should be revisited (e.g. "when context window exceeds 1M tokens").'),
})

/** Runtime schema with `.passthrough()` to preserve unknown fields while `Engram` keeps strict TS types. */
export const EngramSchemaPassthrough = EngramSchema.passthrough()

export type Engram = z.infer<typeof EngramSchema>
export type KnowledgeAnchor = z.infer<typeof KnowledgeAnchorSchema>
export type Association = z.infer<typeof AssociationSchema>
export type EntityRef = z.infer<typeof EntityRefSchema>
export type Temporal = z.infer<typeof TemporalSchema>
export type UsageStats = z.infer<typeof UsageStatsSchema>
export type EpisodicFields = z.infer<typeof EpisodicFieldsSchema>
export type ExchangeMetadata = z.infer<typeof ExchangeMetadataSchema>
export type PreviousVersionRef = z.infer<typeof PreviousVersionRefSchema>
export type Serendipity = z.infer<typeof SerendipitySchema>
export type InsightFate = z.infer<typeof InsightFateSchema>
export type InsightField = z.infer<typeof InsightFieldSchema>
