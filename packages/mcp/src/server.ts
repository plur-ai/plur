import { LLM_CMD_ENV, makeCommandLlm } from '@plur-ai/gateway/harness'
import { Server } from '@modelcontextprotocol/server'
import { join } from 'path'
import {
  Plur, PLUR_PACKAGE, UPDATE_COMMAND, checkForUpdate,
  formatUpdateCheckFailure, VERSION_CHECK_SUCCESS_TTL_MS,
  logger, sanitizeClientRuntime, type RemedyHost,
} from '@plur-ai/core'
import {
  FOLDER_SCOPE, SERVER_STATE, type FolderScopeContext, type ToolProfile,
  createServerSessionState, getToolDefinitions, mcpCanary, releaseServerSessionState,
  removedToolAnswer, resolveToolAlias, setActiveToolProfile, validateToolArgs,
} from './tools.js'
import { payloadDropLogPath, recordPayloadDrop } from './drop-log.js'
import {
  type MemoryOff, FOLDER_GATED_TOOLS, createFolderGate, createWorkspaceDirs,
  workspaceUnknownAnswer, workspaceWriteScope, workspaceKey, resolveWorkspaceSubfolder,
} from './folder-gate.js'
import { setBackgroundDiscovery, startBackgroundDiscovery } from './background-discovery.js'
import { VERSION } from './version.js'
import { formatSessionStartMcpContent } from './session-start-format.js'
import { NEUTRAL_INSTRUCTIONS, INSTRUCTIONS, GUIDE_RESOURCE, resolveInstructions, toolDescription } from './instructions.js'
import { registerResourceHandlers } from './resources.js'
import { registerPromptHandlers } from './prompts.js'
import {
  attachInFlightTracker, closeWhenIdle, registerFolderQuestionCloser,
  runStdioServer, serverPidPath, type RunStdioOptions,
} from './stdio-lifecycle.js'
import { createWorkspaceBinder } from './workspace-binder.js'

export { NEUTRAL_INSTRUCTIONS, INSTRUCTIONS, GUIDE_RESOURCE, resolveInstructions, toolDescription, serverPidPath, closeWhenIdle }

// One periodic version re-check per process, however many servers are created.
let versionRecheckTimer: ReturnType<typeof setInterval> | undefined

function scheduleVersionChecks(instance: Plur, folder: string): void {
  // Non-blocking version check — fire and forget at startup, then re-checked
  // periodically. The timer is unref'd so it never keeps the process alive.
  const announceUpdate = (r: { updateAvailable: boolean; current: string; latest: string | null }) => {
    if (r.updateAvailable) {
      console.error(`[plur] Update available: ${r.current} → ${r.latest}. Run: ${UPDATE_COMMAND} (tool configs record the exact version)`)
    }
  }
  // Cache file is read and written only where memory is on: in an off or undecided
  // folder startup must not touch the PLUR home.
  const onCheck = (r: Parameters<typeof announceUpdate>[0] & Parameters<typeof formatUpdateCheckFailure>[0]) => {
    announceUpdate(r)
    const failure = formatUpdateCheckFailure(r)
    if (failure) console.error(`[plur] ${failure}`)
  }
  let memoryOnHere = false
  try { memoryOnHere = instance.resolveFolderPolicy(folder, { readOnly: true }).mode === 'on' } catch { /* treat as not on */ }
  const checkOptions = { cacheFile: memoryOnHere ? join(instance.storageRoot, 'cache', 'update-check.json') : undefined }
  checkForUpdate(PLUR_PACKAGE, VERSION, onCheck, checkOptions)
  if (!versionRecheckTimer) {
    versionRecheckTimer = setInterval(() => {
      checkForUpdate(PLUR_PACKAGE, VERSION, onCheck, checkOptions)
    }, VERSION_CHECK_SUCCESS_TTL_MS)
    versionRecheckTimer.unref?.()
  }
}

function resolveDirectTool(tools: ReturnType<typeof getToolDefinitions>, name: string) {
  const direct = tools.find(t => t.name === name)
  if (direct) return direct
  const alias = resolveToolAlias(name)
  if (!alias.deprecated) return undefined
  const canonical = tools.find(t => t.name === alias.canonical)
  if (canonical) {
    logger.warning(`[plur:deprecated] MCP tool "${name}" was renamed to "${alias.canonical}" in 0.26 and will be removed in 0.27.`)
  }
  return canonical
}

function unknownToolResponse(name: string) {
  const alias = resolveToolAlias(name)
  const hidden = getToolDefinitions('full').find(t => t.name === alias.canonical)
  if (hidden) {
    return {
      content: [{ type: 'text' as const, text: JSON.stringify({
        error: `Tool "${name}" exists${alias.deprecated ? ` (renamed to "${alias.canonical}" in 0.26)` : ''} but is not directly callable under the current tool profile.`,
        success: false,
        hint: `Call it via plur_admin: { action: "${alias.canonical}", args: { ... } } — same arguments, same validation, same result. To expose all tools directly, set PLUR_TOOL_PROFILE=full.`,
      }) }],
      isError: true,
    }
  }
  const removed = removedToolAnswer(name)
  if (removed) return { content: [{ type: 'text' as const, text: JSON.stringify(removed) }], isError: true }
  return { content: [{ type: 'text' as const, text: JSON.stringify({ error: `Unknown tool: ${name}`, success: false }) }], isError: true }
}

export async function createServer(plur?: Plur, options?: {
  profile?: ToolProfile
  folder?: string
  discovery?: boolean
  /** Asked before every tool call: a line to answer the call with instead, or null to run it. */
  toolGate?: () => Promise<string | null>
  /** Where the user acts on next steps (`claude-desktop` from `plur-mcp desktop`). */
  host?: RemedyHost
}): Promise<Server> {
  const llmCommand = process.env[LLM_CMD_ENV]?.trim()
  const instance = plur ?? new Plur({
    configExtensions: true,
    autoMigrate: true,
    ...(llmCommand ? { extensionLlm: makeCommandLlm(llmCommand) } : {}),
    ...(options?.host ? { remedyHost: options.host } : {}),
  })
  if (instance.defaultActor === undefined) instance.setDefaultActor('agent')
  const profile = options?.profile ?? 'lean'
  const folder = options?.folder ?? process.cwd()

  // Server startup never waits on company-server discovery; a payload-drop logging
  // failure never replaces the diagnostic error response.
  setBackgroundDiscovery(instance, options?.discovery !== false)
  const folderGate = createFolderGate(instance)
  const binder = createWorkspaceBinder(instance, folder)
  if (folderGate.whyOff({ roots: [], cwd: folder }) !== null) binder.bindNothing()
  else {
    try { instance.bindFolderPolicy(folder, instance.resolveFolderPolicy(folder, { readOnly: true })) } catch { /* first call binds or refuses */ }
    startBackgroundDiscovery(instance)
  }

  const serverState = createServerSessionState(profile)
  setActiveToolProfile(profile)
  const tools = getToolDefinitions(profile)
  scheduleVersionChecks(instance, folder)

  const server = new Server(
    { name: 'plur-mcp', title: 'PLUR', version: VERSION },
    {
      capabilities: { tools: {}, resources: {}, prompts: {}, logging: {} },
      instructions: resolveInstructions(),
    },
  )

  const trackInFlight = attachInFlightTracker(server)
  // One helper (createWorkspaceDirs): one roots cache, one list_changed handler, fail closed on a roots failure.
  const workspace = createWorkspaceDirs(server, { cwd: () => folder })
  registerFolderQuestionCloser(server, () => folderGate.end())
  const priorOnClose = server.onclose
  server.onclose = () => {
    folderGate.end()
    releaseServerSessionState(serverState)
    priorOnClose?.()
  }

  const priorOnInitialized = server.oninitialized
  server.oninitialized = () => {
    priorOnInitialized?.()
    if (process.env.PLUR_LOG_CLIENT_INFO !== '1') return
    const caps = server.getClientCapabilities()
    const info = sanitizeClientRuntime(server.getClientVersion())
    const name = (info?.name ?? 'unknown').replace(/\s+/g, '-')
    const version = (info?.version ?? 'unknown').replace(/\s+/g, '-')
    const rootsCap = (caps?.roots ?? null) as { listChanged?: boolean } | null
    process.stderr.write(`[plur] client ${name} ${version} roots=${rootsCap !== null ? 'yes' : 'no'} listChanged=${rootsCap?.listChanged === true ? 'yes' : 'no'}\n`)
  }

  // Tool calls run one at a time: the folder gate and the binding live on the
  // one shared Plur instance, so a concurrent call must not change them under a running one.
  let callTail: Promise<void> = Promise.resolve()
  const acquireCall = async (): Promise<() => void> => {
    let release!: () => void
    const next = new Promise<void>(r => { release = r })
    const prev = callTail
    callTail = prev.then(() => next)
    await prev
    return release
  }

  server.setRequestHandler('tools/list', async () => ({
    tools: tools.map(t => ({
      name: t.name,
      description: toolDescription(t),
      inputSchema: t.inputSchema,
      ...(t.annotations && { annotations: t.annotations }),
    })),
  }))

  server.setRequestHandler('tools/call', (request) => trackInFlight(async () => {
    const release = await acquireCall()
    try {
      const tool = resolveDirectTool(tools, request.params.name)
      if (!tool) return unknownToolResponse(request.params.name)
      if (options?.toolGate) {
        const line = await options.toolGate()
        if (line !== null) return { content: [{ type: 'text', text: line }], isError: true }
      }
      const rawGated = tool.name === 'plur_admin'
        ? (request.params.arguments as Record<string, unknown> | undefined)?.action
        : tool.name
      const gated = typeof rawGated === 'string' ? resolveToolAlias(rawGated).canonical : rawGated
      let admittedWs: Awaited<ReturnType<typeof workspace.workspace>> = null
      let memoryOff: MemoryOff | null = null
      if (typeof gated === 'string' && FOLDER_GATED_TOOLS.has(gated)) {
        const ws = await workspace.workspace()
        const decision = ws === null ? workspaceUnknownAnswer() : folderGate.check(ws)
        if (decision.plur !== 'on') return { content: [{ type: 'text', text: JSON.stringify(decision, null, 2) }] }
        admittedWs = ws
        binder.bindForWorkspace(ws!)
      } else {
        const ws = await workspace.workspace()
        memoryOff = folderGate.whyOff(ws ?? { cwd: folder })
        if (memoryOff !== null) binder.bindNothing()
        else binder.bindForWorkspace(ws!, false)
      }
      mcpCanary.tick()
      try {
        const rawArguments = request.params.arguments
        const validated = validateToolArgs(tool, rawArguments ?? {})
        if (!validated.ok) {
          const drop = validated.errorPayload.drop
          if (drop && memoryOff === null) {
            recordPayloadDrop(instance.storageRoot, {
              ts: new Date().toISOString(),
              tool: request.params.name,
              arguments_wire: drop === 'whole_payload' ? (rawArguments === undefined ? 'absent' : 'empty_object') : 'partial',
              params_keys: Object.keys((request.params ?? {}) as Record<string, unknown>),
              received_fields: validated.errorPayload.received_fields,
              missing_fields: validated.errorPayload.missing_fields,
              missing_array_params: validated.missingArrayParams,
              request_id: (request as { id?: string | number }).id,
              server_version: VERSION,
            })
            try {
              void Promise.resolve(server.sendLoggingMessage({
                level: 'warning',
                data: `Payload drop on ${request.params.name}: arguments ` +
                  `${rawArguments === undefined ? 'key absent from frame' : `arrived with fields [${validated.errorPayload.received_fields.join(', ')}]`}. ` +
                  `Recorded in ${payloadDropLogPath(instance.storageRoot)}.`,
              })).catch(() => {})
            } catch { /* synchronous logging throw must not replace the diagnostic error response */ }
          }
          return { content: [{ type: 'text', text: JSON.stringify(validated.errorPayload) }], isError: true }
        }

        const scopeContext = (ws: NonNullable<typeof admittedWs>) => {
          const decision = workspaceWriteScope(instance, ws)
          return {
            scope: decision.kind === 'agreed' ? decision.scope : null,
            key: workspaceKey(ws),
            ...(decision.kind === 'disagree' ? { roots: decision.roots } : {}),
          }
        }
        const folderContext: FolderScopeContext = {
          ...(memoryOff !== null ? { memoryOff } : {}),
          serverStatus: (explicitScope) => binder.serverStatus(explicitScope),
          // The scope and binding must describe the same workspace. A newer local/unknown answer must never fall back to an earlier Git scope.
          resolve: async () => {
            const ws = await workspace.workspace()
            if (ws === null) { binder.bindUnresolved('the current workspace could not be read'); return null }
            if (folderGate.check(ws).plur !== 'on') { binder.bindUnresolved('memory is not enabled in the current workspace'); return null }
            binder.bindForWorkspace(ws)
            return scopeContext(ws)
          },
          resolveFolder: async (hint: string) => {
            const ws = await workspace.workspace()
            if (ws === null) return { ok: false as const, error: 'the current workspace could not be read' }
            if (folderGate.check(ws).plur !== 'on') return { ok: false as const, error: 'memory is not enabled in the current workspace' }
            const resolved = resolveWorkspaceSubfolder(instance, ws, hint)
            if (resolved.ok) binder.bindForWorkspace({ cwd: resolved.dir, roots: [resolved.dir] })
            return resolved
          },
          ...(admittedWs !== null ? { admitted: () => scopeContext(admittedWs!) } : {}),
        }
        const args = { ...validated.data, [FOLDER_SCOPE]: folderContext, [SERVER_STATE]: serverState }
        const result = await Plur.withRuntime(instance, server.getClientVersion(), () => tool.handler(args, instance))

        let payload: unknown = result
        let resultIsError = false
        if (result && typeof result === 'object' && (result as Record<string, unknown>)._isError === true) {
          resultIsError = true
          const { _isError, ...rest } = result as Record<string, unknown>
          payload = rest
        }
        const content = !resultIsError && request.params.name === 'plur_session_start'
          ? formatSessionStartMcpContent(payload)
          : [{ type: 'text' as const, text: JSON.stringify(payload, null, 2) }]
        return {
          content,
          ...(resultIsError ? { isError: true } : {}),
        }
      } catch (err: unknown) {
        const message = String((err as Error)?.message ?? err).split('\n', 1)[0]
        server.sendLoggingMessage({ level: 'error', data: `Tool ${request.params.name} failed: ${message}` })
        return { content: [{ type: 'text', text: JSON.stringify({ error: message, success: false }) }], isError: true }
      }
    } finally {
      release()
    }
  }))

  registerResourceHandlers(server, instance, options?.profile)
  registerPromptHandlers(server, instance)
  return server
}

export async function runStdio(options?: RunStdioOptions): Promise<void> {
  return runStdioServer(createServer, options)
}
