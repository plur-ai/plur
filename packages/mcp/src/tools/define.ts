import type { Plur } from '@plur-ai/core'
import type { ToolAnnotations, ToolDefinition } from './types.js'

/**
 * Declarative specification for an MCP tool. Carries folder-gating and
 * tool-profile membership alongside the JSON Schema and typed handler so
 * `FOLDER_GATED_TOOLS`, `ADMIN_UNGATED_TOOLS`, and `CURSOR_CORE_TOOL_NAMES`
 * are derived from the single tool registry rather than duplicated lists.
 */
export interface ToolSpec<TArgs extends object = Record<string, unknown>> {
  name: string
  description: string
  inputSchema: { type: 'object'; [key: string]: unknown }
  annotations?: ToolAnnotations
  /** Gated by the folder map (`plur: off` / `ask`). Mutually exclusive with `adminUngated`. */
  folderGated?: boolean
  /** Available even when memory is off or undecided (local metadata only). Mutually exclusive with `folderGated`. */
  adminUngated?: boolean
  /** Exposed directly as a top-level tool under the lean/cursor profiles. */
  cursorCore?: boolean
  handler: (args: TArgs, plur: Plur) => Promise<unknown>
}

export interface RegisteredToolDefinition extends ToolDefinition {
  readonly folderGated: boolean
  readonly adminUngated: boolean
  readonly cursorCore: boolean
}

export function defineTool<TArgs extends object = Record<string, unknown>>(
  spec: ToolSpec<TArgs>,
): RegisteredToolDefinition {
  const adminUngated = spec.adminUngated === true
  const folderGated = spec.folderGated ?? !adminUngated
  if (folderGated === adminUngated) {
    throw new Error(`Tool "${spec.name}" must be either folderGated or adminUngated, not both or neither`)
  }
  return {
    name: spec.name,
    description: spec.description,
    inputSchema: spec.inputSchema,
    ...(spec.annotations !== undefined ? { annotations: spec.annotations } : {}),
    folderGated,
    adminUngated,
    cursorCore: spec.cursorCore === true,
    handler: (args, plur) => spec.handler(args as TArgs, plur),
  }
}
