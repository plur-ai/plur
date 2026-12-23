/**
 * Public barrel for MCP tool definitions and helpers.
 * Implementation is decomposed into focused modules under `./tools/`.
 */
export {
  FOLDER_SCOPE,
  SERVER_STATE,
  type FolderScopeContext,
  type ServerSessionState,
  type ToolAnnotations,
  type ToolDefinition,
  type ToolProfile,
} from './tools/types.js'
export { validateToolArgs } from './tools/validate.js'
export {
  _resetActiveToolProfile,
  _resetSessionTelemetry,
  activeToolProfile,
  createServerSessionState,
  folderOnCommand,
  mcpCanary,
  readTrustedProjectConfig,
  releaseServerSessionState,
  resolveToolProfile,
  setActiveToolProfile,
  trustCommand,
} from './tools/session-state.js'
export {
  MCP_REINFORCE_EXACT_DEFAULT,
  composeHints,
  redactStoreErrors,
} from './tools/shared-helpers.js'
export { GUIDE_SCOPE_LIST_MAX } from './tools/session-start.js'
export {
  CURSOR_CORE_TOOL_NAMES,
  DEPRECATED_TOOL_ALIASES,
  REMOVED_TOOLS,
  describeToolSurface,
  getToolDefinitions,
  removedToolAnswer,
  resolveToolAlias,
} from './tools/admin.js'
