// Local type definitions matching openclaw@2026.3.13 ContextEngine and Plugin APIs.
// These are re-declared locally so @plur-ai/claw works without openclaw installed.

export interface AgentMessage {
  role: string
  content: string | ReadonlyArray<{ type?: string; text?: unknown }>
  [key: string]: unknown
}

export interface ContextEngineInfo {
  id: string
  name: string
  version?: string
  ownsCompaction?: boolean
}

export interface BootstrapResult {
  bootstrapped: boolean
  importedMessages?: number
  reason?: string
}

export interface IngestResult {
  ingested: boolean
}

export interface AssembleResult {
  messages: AgentMessage[]
  estimatedTokens: number
  systemPromptAddition?: string
  injected_ids?: string[]
}

export interface CompactResult {
  ok: boolean
  compacted: boolean
  reason?: string
  result?: {
    summary?: string
    firstKeptEntryId?: string
    tokensBefore: number
    tokensAfter?: number
  }
}

export interface SubagentSpawnPreparation {
  rollback: () => void | Promise<void>
}

export type SubagentEndReason = 'deleted' | 'completed' | 'swept' | 'released'

export interface ContextEngine {
  readonly info: ContextEngineInfo
  bootstrap?(params: { sessionId: string; sessionKey?: string; sessionFile: string }): Promise<BootstrapResult>
  ingest(params: { sessionId: string; sessionKey?: string; message: AgentMessage; isHeartbeat?: boolean }): Promise<IngestResult>
  ingestBatch?(params: { sessionId: string; sessionKey?: string; messages: AgentMessage[]; isHeartbeat?: boolean }): Promise<{ ingested: boolean }>
  afterTurn?(params: { sessionId: string; sessionKey?: string; sessionFile: string; messages: AgentMessage[]; prePromptMessageCount: number; autoCompactionSummary?: string; isHeartbeat?: boolean; tokenBudget?: number }): Promise<void>
  assemble(params: { sessionId: string; sessionKey?: string; messages: AgentMessage[]; tokenBudget?: number }): Promise<AssembleResult>
  compact(params: { sessionId: string; sessionKey?: string; sessionFile: string; tokenBudget?: number; force?: boolean; currentTokenCount?: number }): Promise<CompactResult>
  prepareSubagentSpawn?(params: { parentSessionKey: string; childSessionKey: string; ttlMs?: number }): Promise<SubagentSpawnPreparation | undefined>
  onSubagentEnded?(params: { childSessionKey: string; reason: SubagentEndReason }): Promise<void>
  dispose?(): Promise<void>
}

export interface OpenClawLogger {
  info(message: string): void
  warn(message: string): void
  debug(message: string): void
  error?(message: string): void
}

export interface OpenClawPromptEvent {
  prompt?: unknown
}

export interface OpenClawPromptContext {
  workspaceDir?: string
  sessionKey?: string
}

export interface OpenClawPromptResult {
  prependContext?: string
}

export interface OpenClawAgentEndEvent {
  messages?: AgentMessage[]
}

export interface OpenClawAgentEndContext {
  workspaceDir?: string
  sessionId?: string
}

export interface OpenClawCommandContext {
  args?: string
  senderIsOwner?: boolean
}

export interface OpenClawCommandResult {
  text: string
}

export interface OpenClawCommandDefinition {
  name: string
  requiredScopes?: string[]
  description: string
  acceptsArgs?: boolean
  handler: (ctx: OpenClawCommandContext) => OpenClawCommandResult | Promise<OpenClawCommandResult>
}

export interface OpenClawCliCommand {
  command(nameAndArgs: string): OpenClawCliCommand
  description(text: string): OpenClawCliCommand
  action(fn: (...args: string[]) => void | Promise<void>): OpenClawCliCommand
}

export interface OpenClawCliContext {
  program: OpenClawCliCommand
}

export interface OpenClawServiceDefinition {
  id: string
  start: () => void
  stop: () => void
}

export interface OpenClawPluginApi {
  pluginConfig?: { path?: string; [key: string]: unknown }
  config?: { agents?: { defaults?: { workspace?: string } } }
  logger: OpenClawLogger
  registerContextEngine(id: string, factory: () => Promise<ContextEngine>): void
  on(
    event: 'before_prompt_build',
    handler: (
      event: OpenClawPromptEvent | undefined,
      ctx: OpenClawPromptContext | undefined,
    ) => Promise<OpenClawPromptResult | undefined> | OpenClawPromptResult | undefined,
  ): void
  on(
    event: 'agent_end',
    handler: (
      event: OpenClawAgentEndEvent | undefined,
      ctx: OpenClawAgentEndContext | undefined,
    ) => void,
  ): void
  registerCommand?(definition: OpenClawCommandDefinition): void
  registerCli?(
    register: (ctx: OpenClawCliContext) => void,
    options?: { commands?: string[] },
  ): void
  registerService(service: OpenClawServiceDefinition): void
}
