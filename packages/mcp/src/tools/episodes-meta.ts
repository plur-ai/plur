import {
  confidenceBand, logger,
  type LearnContext, type LlmFunction, type Plur, type TimelineQuery,
} from '@plur-ai/core'
import { extractMetaEngrams, metaFieldOf, validateMetaEngram } from '@plur-ai/ext-meta'
import { defineTool, type RegisteredToolDefinition } from './define.js'
import { refuseNamedScope, scopeLockedFields } from './named-scope.js'
import type { WriteSessionTarget } from './types.js'
import { VISIBILITY_INPUT, llmEndpointProps } from './schemas.js'
import { RootsDisagreeError, _writeSession } from './session-state.js'
import { makeAgentLlm, refuseModelInRemoteOnly } from './shared-helpers.js'

interface CaptureArgs {
  summary: string
  agent?: string
  channel?: string
  session_id?: string
  tags?: string[]
}

interface TimelineArgs {
  since?: string
  until?: string
  agent?: string
  channel?: string
  search?: string
}

interface IngestArgs {
  content: string
  source?: string
  extract_only?: boolean
  scope?: string
  domain?: string
  visibility?: LearnContext['visibility']
}

interface ExtractMetaArgs {
  llm_base_url: string
  llm_api_key: string
  llm_model?: string
  domain?: string
  scope?: string
  run_validation?: boolean
  dry_run?: boolean
}

interface MetaEngramsArgs {
  domain?: string
  min_confidence?: number
  hierarchy_level?: 'mop' | 'top'
  limit?: number
}

interface ValidateMetaArgs {
  meta_engram_id: string
  test_domain: string
  llm_base_url: string
  llm_api_key: string
  llm_model?: string
}

interface EpisodeToEngramArgs {
  episode_id: string
  scope?: string
  domain?: string
  tags?: string[]
  session_id?: string
}

interface ReportFailureArgs {
  engram_id: string
  failure_context: string
  llm_base_url?: string
  llm_api_key?: string
  llm_model?: string
}

async function runValidateMeta(args: ValidateMetaArgs, plur: Plur, toolName: string): Promise<Record<string, unknown>> {
  refuseModelInRemoteOnly(plur, toolName)
  const llm = makeAgentLlm(plur, args.llm_base_url, args.llm_api_key, args.llm_model)
  const allEngrams = await plur.list()
  const meta = allEngrams.find(e => e.id === args.meta_engram_id)
  if (!meta) {
    throw new Error(`Meta-engram not found: ${args.meta_engram_id}`)
  }
  const testDomain = args.test_domain
  const testEngrams = await plur.list({ domain: testDomain })
  const wasRetired = meta.status === 'retired'
  const result = await validateMetaEngram(meta, testEngrams, testDomain, llm)
  // When validation retires a meta-engram, always report it in the response.
  const retiredNow = !wasRetired && meta.status === 'retired'
  await plur.updateEngram(meta, { actor: 'agent' })
  return {
    ...(retiredNow ? {
      retired: true,
      note: `Meta-engram ${result.meta_engram_id} was retired: its prediction failed in a third domain. ` +
        'It no longer injects; its history records the retirement.',
    } : {}),
    meta_engram_id: result.meta_engram_id,
    test_domain: result.test_domain,
    prediction_held: result.prediction_held,
    matching_engram_id: result.matching_engram_id,
    alignment_score: result.alignment_score,
    rationale: result.rationale,
    updated_confidence: metaFieldOf(meta)?.confidence?.composite,
    updated_confidence_band: confidenceBand(metaFieldOf(meta)?.confidence?.composite ?? 0),
  }
}

const VALIDATE_META_SCHEMA = {
  type: 'object' as const,
  properties: {
    meta_engram_id: { type: 'string', description: 'META- engram ID to validate' },
    test_domain: { type: 'string', description: 'Domain to test against (e.g. medicine)' },
    ...llmEndpointProps({ baseUrl: 'OpenAI-compatible API base URL' }),
  },
  required: ['meta_engram_id', 'test_domain', 'llm_base_url', 'llm_api_key'],
}

const EPISODES_META_TOOLS: RegisteredToolDefinition[] = [
  defineTool<CaptureArgs>({
    name: 'plur_capture',
    folderGated: true,
    cursorCore: false,
    description: 'Append an episode to the episodic timeline — records what happened in a session',
    annotations: { title: 'Capture episode', destructiveHint: false, idempotentHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        summary: { type: 'string', description: 'What happened or was accomplished' },
        agent: { type: 'string', description: 'Agent identifier capturing this episode' },
        channel: { type: 'string', description: 'Communication channel (e.g. claude-code, chat)' },
        session_id: { type: 'string', description: 'Session identifier for grouping episodes' },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: 'Tags for categorizing the episode',
        },
      },
      required: ['summary'],
    },
    handler: async (args, plur) => {
      const episode = plur.capture(args.summary, {
        agent: args.agent,
        // With a channel it counts as a session note, which stays out of a shared sync repository.
        channel: args.channel || 'mcp',
        session_id: args.session_id,
        tags: args.tags,
      })
      return { id: episode.id, summary: episode.summary, timestamp: episode.timestamp }
    },
  }),

  defineTool<TimelineArgs>({
    name: 'plur_timeline',
    folderGated: true,
    cursorCore: false,
    description: 'Query the episodic timeline — retrieve past episodes filtered by time, agent, or search',
    annotations: { title: 'Timeline', readOnlyHint: true, idempotentHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        since: { type: 'string', description: 'ISO date string — only episodes after this time' },
        until: { type: 'string', description: 'ISO date string — only episodes before this time' },
        agent: { type: 'string', description: 'Filter by agent identifier' },
        channel: { type: 'string', description: 'Filter by channel' },
        search: { type: 'string', description: 'Full-text search within episode summaries' },
      },
    },
    handler: async (args, plur) => {
      const query: TimelineQuery = {}
      if (args.since) query.since = new Date(args.since)
      if (args.until) query.until = new Date(args.until)
      if (args.agent) query.agent = args.agent
      if (args.channel) query.channel = args.channel
      if (args.search) query.search = args.search

      const episodes = plur.timeline(Object.keys(query).length > 0 ? query : undefined)
      return {
        episodes: episodes.map(e => ({
          id: e.id,
          summary: e.summary,
          timestamp: e.timestamp,
          agent: e.agent,
          channel: e.channel,
          tags: e.tags,
        })),
        count: episodes.length,
      }
    },
  }),

  defineTool<IngestArgs>({
    name: 'plur_ingest',
    folderGated: true,
    cursorCore: false,
    description: 'Extract engram candidates from content using pattern matching — optionally auto-save them',
    annotations: { title: 'Ingest', destructiveHint: false, idempotentHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        content: { type: 'string', description: 'Text content to extract learnings from' },
        source: { type: 'string', description: 'Source attribution for extracted engrams' },
        extract_only: {
          type: 'boolean',
          description: 'If true, return candidates without saving (default false — saves automatically)',
        },
        scope: { type: 'string', description: 'Scope to assign to saved engrams' },
        domain: { type: 'string', description: 'Domain to assign to saved engrams' },
        visibility: VISIBILITY_INPUT,
      },
      required: ['content'],
    },
    handler: async (args, plur) => {
      if (args.extract_only !== true) await refuseNamedScope(args.scope, args, plur)
      const candidates = await plur.ingest(args.content, {
        source: args.source,
        extract_only: args.extract_only,
        scope: args.scope,
        domain: args.domain,
        visibility: args.visibility,
      })
      return {
        candidates: candidates.map(c => ({
          statement: c.statement,
          type: c.type,
          source: c.source,
        })),
        count: candidates.length,
        saved: !(args.extract_only ?? false),
        ...(args.extract_only !== true ? scopeLockedFields(plur, args.scope) : {}),
      }
    },
  }),

  defineTool<ExtractMetaArgs>({
    name: 'plur_meta_extract',
    folderGated: true,
    cursorCore: false,
    description: 'Extract meta-engrams from stored engrams using the 6-stage pipeline (structural analysis → clustering → alignment → formulation → hierarchy). Requires an LLM API endpoint.',
    annotations: { title: 'Extract meta-engrams', destructiveHint: false, idempotentHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        ...llmEndpointProps(),
        domain: { type: 'string', description: 'Filter source engrams by domain prefix' },
        scope: { type: 'string', description: 'Filter source engrams by scope' },
        run_validation: { type: 'boolean', description: 'Whether to run cross-domain validation (default: false)' },
        dry_run: { type: 'boolean', description: 'If true, extract but do not persist meta-engrams (default: false)' },
      },
      required: ['llm_base_url', 'llm_api_key'],
    },
    handler: async (args, plur) => {
      refuseModelInRemoteOnly(plur, 'plur_meta_extract')
      const llm = makeAgentLlm(plur, args.llm_base_url, args.llm_api_key, args.llm_model)
      const sourceEngrams = await plur.list({
        include_replaced: false,
        domain: args.domain,
        scope: args.scope,
      })
      const existingMetas = (await plur.list()).filter(e => e.id.startsWith('META-'))
      const result = await extractMetaEngrams(sourceEngrams, llm, {
        run_validation: args.run_validation,
        existing_metas: existingMetas,
        embeddings: !plur.embedderStatus().disabled,
      })

      const isDryRun = args.dry_run === true
      let saveStats: { saved: number; skipped: number; injection_refused?: string[] } | null = null
      if (!isDryRun && result.results.length > 0) {
        saveStats = await plur.saveMetaEngrams(result.results)
      }

      return {
        engrams_analyzed: result.engrams_analyzed,
        clusters_found: result.clusters_found,
        alignments_passed: result.alignments_passed,
        meta_engrams_extracted: result.meta_engrams_extracted,
        rejected_as_platitudes: result.rejected_as_platitudes,
        duration_ms: result.duration_ms,
        dry_run: isDryRun,
        ...(saveStats ? { saved: saveStats.saved, skipped: saveStats.skipped } : {}),
        ...(saveStats?.injection_refused ? { injection_refused: saveStats.injection_refused } : {}),
        results: result.results.map(m => ({
          id: m.id,
          statement: m.statement,
          domain: m.domain,
          confidence: metaFieldOf(m)?.confidence?.composite ?? 0,
          confidence_band: confidenceBand(metaFieldOf(m)?.confidence?.composite ?? 0),
          hierarchy_level: metaFieldOf(m)?.hierarchy?.level ?? 'mop',
        })),
      }
    },
  }),

  defineTool<MetaEngramsArgs>({
    name: 'plur_meta_list',
    folderGated: true,
    cursorCore: false,
    description: 'List existing meta-engrams (engrams with META- prefix) with their structural templates and confidence scores',
    annotations: { title: 'List meta-engrams', readOnlyHint: true, idempotentHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        domain: { type: 'string', description: 'Filter by domain prefix (e.g. meta, meta.trading)' },
        min_confidence: { type: 'number', description: 'Minimum composite confidence score (0-1)' },
        hierarchy_level: { type: 'string', enum: ['mop', 'top'], description: 'Filter by hierarchy level' },
        limit: { type: 'number', description: 'Max results to return (default 20)' },
      },
    },
    handler: async (args, plur) => {
      const allEngrams = await plur.list()
      const metaEngrams = allEngrams.filter(e => e.id.startsWith('META-'))
      const minConfidence = args.min_confidence ?? 0
      const levelFilter = args.hierarchy_level
      const domainFilter = args.domain
      const limit = args.limit ?? 20

      const filtered = metaEngrams
        .filter(m => {
          const mf = metaFieldOf(m)
          if (!mf) return false
          if (mf.confidence?.composite < minConfidence) return false
          if (levelFilter && mf.hierarchy?.level !== levelFilter) return false
          if (domainFilter && !m.domain?.startsWith(domainFilter)) return false
          return true
        })
        .slice(0, limit)

      return {
        results: filtered.map(m => {
          const mf = metaFieldOf(m)
          return {
            id: m.id,
            statement: m.statement,
            domain: m.domain,
            template: mf?.structure?.template,
            hierarchy_level: mf?.hierarchy?.level,
            confidence: mf?.confidence?.composite,
            confidence_band: confidenceBand(mf?.confidence?.composite ?? 0),
            evidence_count: mf?.confidence?.evidence_count,
            domain_count: mf?.confidence?.domain_count,
            validated_domains: mf?.domain_coverage?.validated,
          }
        }),
        count: filtered.length,
        total_meta_engrams: metaEngrams.length,
      }
    },
  }),

  defineTool<ValidateMetaArgs>({
    name: 'plur_meta_validate',
    folderGated: true,
    cursorCore: true,
    description: 'Test a meta-engram template against engrams from a new domain — updates confidence and domain_coverage. A meta-engram that fails validation in a third domain is demoted (top → mop) or, below top level, RETIRED.',
    annotations: { title: 'Validate meta-engram', destructiveHint: true, idempotentHint: false, openWorldHint: true },
    inputSchema: VALIDATE_META_SCHEMA,
    handler: (args, plur) => runValidateMeta(args, plur, 'plur_meta_validate'),
  }),

  defineTool<ValidateMetaArgs>({
    name: 'plur_validate_meta',
    folderGated: true,
    cursorCore: true,
    description: 'Deprecated alias for plur_meta_validate (scheduled for removal in 0.27). Test a meta-engram template against engrams from a new domain — updates confidence and domain_coverage. A meta-engram that fails validation in a third domain is demoted (top → mop) or, below top level, RETIRED.',
    annotations: { title: 'Validate meta-engram (deprecated alias)', destructiveHint: true, idempotentHint: false, openWorldHint: true },
    inputSchema: VALIDATE_META_SCHEMA,
    handler: (args, plur) => {
      logger.warning('[plur:deprecated] MCP tool "plur_validate_meta" was renamed to "plur_meta_validate" in 0.26 and will be removed in 0.27.')
      return runValidateMeta(args, plur, 'plur_validate_meta')
    },
  }),

  defineTool<EpisodeToEngramArgs>({
    name: 'plur_episodes_promote',
    folderGated: true,
    cursorCore: false,
    description: 'Promote an episode to a persistent episodic engram — useful when a session event deserves long-term memory',
    annotations: { title: 'Episode to Engram', destructiveHint: false, idempotentHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        episode_id: { type: 'string', description: 'Episode ID to promote (from plur_timeline)' },
        scope: { type: 'string', description: 'Scope for the new engram' },
        domain: { type: 'string', description: 'Domain tag for the new engram' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Tags for the new engram' },
        session_id: { type: 'string', description: 'Session this memory belongs to (from plur_session_start). Optional when one session is open. With none or several open and no session_id, no session default applies.' },
      },
      required: ['episode_id'],
    },
    handler: async (args, plur) => {
      let target: WriteSessionTarget
      try { target = await _writeSession(args, plur) }
      catch (err) { if (err instanceof RootsDisagreeError) return err.refusal; throw err }
      await refuseNamedScope(args.scope, args, plur, target)
      const engram = await plur.episodeToEngram(args.episode_id, {
        scope: args.scope,
        // Episode promotion always uses the write session default, never the process-wide slot.
        session: target.session,
        ...(target.defaultScope !== undefined ? { defaultScope: target.defaultScope } : {}),
        domain: args.domain,
        tags: args.tags,
      })
      return {
        id: engram.id,
        statement: engram.statement,
        memory_class: engram.knowledge_type?.memory_class,
        episode_ids: engram.episode_ids,
        source: engram.source,
        ...scopeLockedFields(plur, args.scope),
      }
    },
  }),

  defineTool<ReportFailureArgs>({
    name: 'plur_report_failure',
    folderGated: true,
    cursorCore: true,
    description: 'Report a failure for a procedural engram — triggers procedure evolution via LLM if configured. Only works on procedural engrams. Max 3 revisions per procedure per 24h.',
    annotations: { title: 'Report Failure', destructiveHint: true, idempotentHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        engram_id: { type: 'string', description: 'ID of the procedural engram that failed' },
        failure_context: { type: 'string', description: 'Description of what went wrong when following this procedure' },
        ...llmEndpointProps({ baseUrl: 'OpenAI-compatible API base URL for procedure evolution' }),
      },
      required: ['engram_id', 'failure_context'],
    },
    handler: async (args, plur) => {
      if (args.llm_base_url && args.llm_api_key) refuseModelInRemoteOnly(plur, 'plur_report_failure with a model')
      let llm: LlmFunction | undefined
      if (args.llm_base_url && args.llm_api_key) {
        llm = makeAgentLlm(plur, args.llm_base_url, args.llm_api_key, args.llm_model)
      }

      const result = await plur.reportFailure(args.engram_id, args.failure_context, llm)

      return {
        engram_id: result.engram.id,
        statement: result.engram.statement,
        evolved: result.evolved,
        engram_version: result.engram.engram_version ?? 1,
        failure_episode_id: result.episode.id,
        note: result.evolved
          ? 'Procedure was improved based on the failure report'
          : 'Failure logged but procedure was not rewritten (no LLM configured or LLM unavailable)',
      }
    },
  }),
]

export function episodesMetaTools(): RegisteredToolDefinition[] {
  return EPISODES_META_TOOLS
}
