import type { Server } from '@modelcontextprotocol/server'
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio'
import { writeFileSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'
import { allowBackgroundModelLoad, type RemedyHost } from '@plur-ai/core'
import { resolveToolProfile, type ToolProfile } from './tools.js'
import { registerFlushOnExit } from './telemetry.js'

export function serverPidPath(baseDir?: string): string {
  return join(baseDir ?? join(homedir(), '.plur'), 'server.pid')
}

/** Per server: resolves once no tools/call is running (or after the timeout, when one is given). */
const _whenIdle = new WeakMap<object, (timeoutMs?: number) => Promise<void>>()
/** Per server: ends its folder question (deletes the session's nonces). */
const _endFolderQuestion = new WeakMap<object, () => void>()

/** Track in-flight requests on `server` so `closeWhenIdle` waits for them before closing. */
export function attachInFlightTracker(server: Server): <T>(fn: () => Promise<T>) => Promise<T> {
  let inFlight = 0
  let idleWaiters: Array<() => void> = []
  const trackInFlight = async <T>(fn: () => Promise<T>): Promise<T> => {
    inFlight++
    try {
      return await fn()
    } finally {
      inFlight--
      if (inFlight === 0) {
        setImmediate(() => {
          if (inFlight === 0) {
            const w = idleWaiters
            idleWaiters = []
            w.forEach(f => f())
          }
        })
      }
    }
  }
  _whenIdle.set(server, (timeoutMs?: number) => new Promise<void>(resolve => {
    if (inFlight === 0) return resolve()
    const timer = timeoutMs === undefined ? undefined : setTimeout(resolve, timeoutMs)
    timer?.unref?.()
    idleWaiters.push(() => { if (timer) clearTimeout(timer); resolve() })
  }))
  return trackInFlight
}

/** Register the folder-question cleanup callback invoked immediately when a session closes. */
export function registerFolderQuestionCloser(server: Server, end: () => void): void {
  _endFolderQuestion.set(server, end)
}

/**
 * Close a session: end its folder question at once (its nonces are deleted;
 * no request can issue new ones once the session is closing), then close
 * `server` once the tool calls already running have answered. With `timeoutMs`, wait at most that long; without it, wait
 * as long as they run, so a call that is still writing is never cut off from
 * its answer.
 */
export async function closeWhenIdle(server: Server, timeoutMs?: number): Promise<void> {
  try { _endFolderQuestion.get(server)?.() } catch { /* best-effort */ }
  // A request read in the same chunk as the end of stdin is dispatched on a
  // later tick: let it start before checking whether anything is running.
  await new Promise<void>(r => setTimeout(r, 10))
  await (_whenIdle.get(server)?.(timeoutMs) ?? Promise.resolve())
  await server.close().catch(() => { /* already closed */ })
}

export interface RunStdioOptions {
  toolGate?: () => Promise<string | null>
  host?: RemedyHost
}

type ServerFactory = (
  plur: undefined,
  options: { profile: ToolProfile; toolGate?: () => Promise<string | null>; host?: RemedyHost },
) => Promise<Server>

export async function runStdioServer(createServerFn: ServerFactory, options?: RunStdioOptions): Promise<void> {
  // A long-lived memory server must not die from a background fault (Claude Code never
  // restarts a dead MCP server, so the session would silently run memoryless).
  //   - unhandledRejection: survive and log (rate-limited; stderr goes to disk).
  //   - uncaughtException: log loudly, then EXIT. Resuming is unsafe, and a live wedged
  //     process holding the store lock is never stolen from by stale-lock recovery.
  // Registered here, not in createServer, so in-process test servers don't swallow
  // the test runner's own failures.
  const LOG_WINDOW_MS = 60_000
  const LOG_MAX_PER_WINDOW = 20
  let logWindowStart = 0
  let logCount = 0
  let suppressed = 0
  const logFault = (kind: string, err: unknown): void => {
    const now = Date.now()
    if (now - logWindowStart > LOG_WINDOW_MS) {
      if (suppressed > 0) {
        process.stderr.write(`[plur:mcp] (${suppressed} further fault log lines suppressed in the last minute)\n`)
      }
      logWindowStart = now
      logCount = 0
      suppressed = 0
    }
    if (logCount >= LOG_MAX_PER_WINDOW) {
      suppressed++
      return
    }
    logCount++
    const detail = err instanceof Error ? (err.stack ?? err.message) : String(err)
    process.stderr.write(`[plur:mcp] ${kind}: ${detail}\n`)
  }
  process.on('unhandledRejection', (err) => logFault('unhandled rejection — server stays up', err))
  process.on('uncaughtException', (err) => {
    logFault('UNCAUGHT EXCEPTION — exiting so lock recovery and the harness can see the failure', err)
    setTimeout(() => process.exit(1), 100)
  })

  // Test seams for background fault survival/exit policy; inert unless env vars are set.
  const induceMs = Number(process.env.PLUR_TEST_INDUCE_UNHANDLED_REJECTION_MS ?? '')
  if (Number.isFinite(induceMs) && induceMs > 0) {
    setTimeout(() => { void Promise.reject(new Error('induced test rejection')) }, induceMs)
  }
  const induceThrowMs = Number(process.env.PLUR_TEST_INDUCE_UNCAUGHT_EXCEPTION_MS ?? '')
  if (Number.isFinite(induceThrowMs) && induceThrowMs > 0) {
    setTimeout(() => { throw new Error('induced test exception') }, induceThrowMs)
  }

  const profile: ToolProfile = resolveToolProfile()
  const server = await createServerFn(undefined, { profile, toolGate: options?.toolGate, host: options?.host })
  allowBackgroundModelLoad(true)
  registerFlushOnExit({})

  try {
    writeFileSync(serverPidPath(), String(process.pid))
  } catch { /* non-fatal */ }

  if (process.platform !== 'win32') process.on('SIGUSR1', () => {})

  const transport = new StdioServerTransport()
  await server.connect(transport)

  // The SDK's stdio transport never reports that stdin ended, so close the
  // server ourselves: on stdin end and on SIGTERM / SIGINT. Closing fires
  // onclose, which deletes this session's folder-question nonces at once.
  let closing: Promise<void> | null = null
  const closeSession = (timeoutMs?: number): Promise<void> => {
    if (!closing) closing = closeWhenIdle(server, timeoutMs)
    return closing
  }
  // No cap after stdin ends: no new request can arrive, the nonces are already gone,
  // and a call still running keeps the process alive anyway so its answer is never dropped.
  process.stdin.once('end', () => { void closeSession() })
  process.stdin.once('close', () => { void closeSession() })
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.once(signal, () => {
      const code = signal === 'SIGTERM' ? 143 : 130
      const timer = setTimeout(() => process.exit(code), 3000)
      timer.unref?.()
      void closeSession(2000).finally(() => {
        if (process.stdout.writableLength > 0) process.stdout.once('drain', () => process.exit(code))
        else process.exit(code)
      })
    })
  }
}
