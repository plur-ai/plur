/** Shared JSON Schema fragments reused across MCP tool input definitions. */

export const STATEMENT_INPUT = {
  type: 'string',
  description: 'ONE assertion, written so someone who was not there can act on it. Route the rest to the field whose job it is: the mechanism that makes it true goes in `rationale`, where it came from in `source`, when it applies in `tags`/`domain`. An "and also" means a second engram. Good: "Never name a client unless the user names them first, say the customer." Typical 100-300 chars; past ~600 you are carrying another field content. Length is a symptom, not the rule.',
}

export const TYPE_INPUT = {
  type: 'string',
  enum: ['behavioral', 'terminological', 'procedural', 'architectural'],
  description: 'Category of the engram',
}

export const COMMITMENT_INPUT = {
  type: 'string',
  enum: ['exploring', 'leaning', 'decided', 'locked', 'draft'],
  description: 'How firmly the user has committed to this belief (default: leaning). `draft` marks the engram as pending human approval: core stores and RECALLS it normally but NEVER injects it, so an unapproved rule cannot shape agent behaviour. Retrieval stays open because reviewing something requires reading it.',
}

/** The `visibility` input of the tools that save through plur_learn's path; plur_learn itself explains it in full. */
export const VISIBILITY_INPUT = {
  type: 'string',
  enum: ['private', 'public', 'template'],
  description: 'As on plur_learn. An explicit "private" keeps the memory on this machine, also in a team scope; omitted, a team-scope memory goes to the team store. "public" only when the user said it may be shared.',
}

/** What a caller tells extensions. Passed to them as given; PLUR neither reads nor stores it. */
export const HINTS_INPUT = {
  type: 'object',
  description: 'Values for installed extensions, passed to them as given (e.g. { "shape": "lookup" }). PLUR itself ignores them.',
}

export const MEASURED_UNDER_INPUT = {
  type: 'object',
  description: 'Measurement context for numeric or benchmark-derived claims. Records the conditions under which the asserted value was measured — model, source_type, hardware, dataset, date. When present, the tension scanner does not treat two measurements from the same store taken under different configurations as a contradiction (the skipped pair is reported in the scan result). Omit for non-numeric engrams.',
  properties: {
    model: { type: 'string', description: 'Model or system variant (e.g. "claude-opus-4", "gpt-4o")' },
    source_type: { type: 'string', description: 'Source environment type (e.g. "local-git", "gitlab", "bench", "production")' },
    hardware: { type: 'string', description: 'Hardware or runtime tier (e.g. "M3-Pro-36GB", "A100", "CI-runner")' },
    dataset: { type: 'string', description: 'Dataset or workload identifier (e.g. "LongMemEval-S", "plur-bench-2026-Q2")' },
    date: { type: 'string', description: 'ISO date (YYYY-MM-DD) the measurement was taken' },
  },
}

export const MEASURED_UNDER_COMPACT_INPUT = {
  type: 'object',
  description: 'Measurement context for numeric/benchmark claims. Fields: model, source_type, hardware, dataset, date.',
  properties: {
    model: { type: 'string' },
    source_type: { type: 'string' },
    hardware: { type: 'string' },
    dataset: { type: 'string' },
    date: { type: 'string' },
  },
}

export const VERTICALS_INPUT = {
  type: 'object',
  description: 'Namespaced domain-vertical extension bags (Open Engram Standard v2.1). Keys must match ^[a-z][a-z0-9_-]{1,31}$ (e.g. "trading", "healthcare", "devops"); each value is a plain JSON object ≤ 8 KB preserved across storage, packs, hooks, and wire transport.',
  additionalProperties: { type: 'object' },
}

export const EPISTEMIC_INPUT = {
  type: 'object',
  description: 'Epistemic standing of the claim (Open Engram Standard v2.1). Falsified and inconclusive claims stay active so negative knowledge remains recallable and stops agents from repeating disproven paths.',
  properties: {
    status: {
      type: 'string',
      enum: ['untested', 'inconclusive', 'confirmed', 'falsified'],
      description: 'Current epistemic status of the claim.',
    },
    failure_cause: {
      type: 'string',
      enum: ['hypothesis_false', 'sample_insufficient', 'measurement_error', 'implementation_defect'],
      description: 'Why the claim failed or proved inconclusive (optional).',
    },
    evidence_refs: {
      type: 'array',
      items: { type: 'string' },
      description: 'Pointers (IDs, URLs, commits, papers, experiment logs) supporting this status.',
    },
    contradictory_refs: {
      type: 'array',
      items: { type: 'string' },
      description: 'Pointers to evidence contradicting or falsifying this claim.',
    },
  },
  required: ['status'],
}

export const RECONSIDER_WHEN_INPUT = {
  type: 'array',
  items: { type: 'string' },
  description: 'Conditions under which this claim or falsified result should be re-evaluated (e.g. "when context window exceeds 1M tokens").',
}

export const CONTRAINDICATIONS_INPUT = {
  type: 'array',
  items: { type: 'string' },
  description: 'Conditions under which this statement does NOT apply (e.g. "Do not apply to read-only replicas").',
}

export const STRICT_INPUT = {
  type: 'boolean',
  description: 'When true, reject the write unless core richness fields (rationale, claim_class, structured_data.kind, and domain) are all provided.',
}

export function llmEndpointProps(descriptions?: { baseUrl?: string; apiKey?: string; model?: string }) {
  return {
    llm_base_url: { type: 'string', description: descriptions?.baseUrl ?? 'OpenAI-compatible API base URL (e.g. https://api.openai.com/v1)' },
    llm_api_key: { type: 'string', description: descriptions?.apiKey ?? 'API key for the LLM' },
    llm_model: { type: 'string', description: descriptions?.model ?? 'Model name (default: gpt-4o-mini)' },
  }
}
