import { spawn } from 'child_process'
import { existsSync, realpathSync } from 'fs'
import { join, extname, win32 } from 'path'
import { stopProcessTree, stopTreeOnSignal } from '@plur-ai/gateway/harness'
import { windowsSystemRoot } from '@plur-ai/core'
import { type GlobalFlags } from '../../plur.js'
import {
  buildMcpServerEntry,
  readPlurMcpEntry,
  type McpServerEntry,
  cursorProjectMcpConfigPath,
  hasPlurMcp,
  knownConfigFiles,
  readConfig,
  claudeCodeUserConfigPath,
} from '../../mcp-config.js'
import { commandSpawn } from '../../lib/command-spawn.js'
import {
  claudeCodePlurEntry,
  isClaudeSettingsFile,
  isHomeDir,
  projectMcpServerApproved,
} from './checks-install.js'
import type { DoctorReport, VcRuntimeDiagnosis } from './types.js'

/**
 * Live probes for `plur doctor`: MCP server handshake, embedder subprocess
 * probe, network proxy hint, and Windows Visual C++ runtime DLL diagnosis.
 */

export function resolveProbeTarget(): { entry: McpServerEntry | null; source: string; error?: string } {
  const cwd = process.cwd()
  const projectPaths = new Set([
    join(cwd, '.mcp.json'),
    ...(isHomeDir(cwd) ? [] : [join(cwd, '.claude', 'settings.json'), cursorProjectMcpConfigPath(cwd)]),
  ])
  const files = knownConfigFiles().filter(cf => cf.exists && cf.kind !== 'cursor-hooks' && !projectPaths.has(cf.path))
  const cc = claudeCodePlurEntry(cwd)
  const ccEntry = cc ? readPlurMcpEntry(cc.config) : null
  if (cc && ccEntry && (cc.scope !== 'project' || projectMcpServerApproved(cc.path))) {
    return { entry: ccEntry, source: `Claude Code (${cc.scope} scope, ${cc.path})` }
  }
  if (cc && cc.scope === 'project') {
    const user = readConfig(claudeCodeUserConfigPath())
    const userEntry = hasPlurMcp(user) ? readPlurMcpEntry(user) : null
    if (userEntry) {
      return {
        entry: userEntry,
        source: `Claude Code (user scope; the project entry in ${cc.path} is not approved, so it was not run)`,
      }
    }
  }
  const ordered = [
    ...files.filter(cf => cf.kind !== 'claude-user' && !isClaudeSettingsFile(cf.path)),
    ...files.filter(cf => isClaudeSettingsFile(cf.path)),
  ]
  for (const cf of ordered) {
    const declared = readPlurMcpEntry(readConfig(cf.path))
    if (declared) {
      return {
        entry: declared,
        source: isClaudeSettingsFile(cf.path) ? `${cf.label} — not read by Claude Code` : cf.label,
      }
    }
  }
  const source = 'recommended default (no config declares a plur server)'
  try { return { entry: buildMcpServerEntry(), source } } catch (err) { return { entry: null, source, error: (err as Error).message } }
}

/**
 * Spawn the configured plur MCP server, send `initialize` then `tools/list`;
 * resolves with name, version, tool count, and probed subject, or an error.
 */
export async function mcpHandshake(
  timeoutMs = 20000,
  envOverride?: Record<string, string>,
  target?: { entry: McpServerEntry; source: string; env: NodeJS.ProcessEnv; cwd?: string },
): Promise<{ ok: boolean; serverName?: string; serverVersion?: string; toolCount?: number; error?: string; probed?: string; command?: string }> {
  const probe: ReturnType<typeof resolveProbeTarget> = target ?? resolveProbeTarget()
  const { entry, source } = probe
  if (!entry) return { ok: false, probed: source, error: probe.error ?? 'no MCP server entry to start' }
  const spawnEnv = target ? target.env : (entry.env || envOverride)
    ? { ...process.env, ...(entry.env ?? {}), ...(envOverride ?? {}) }
    : undefined

  return new Promise((resolve) => {
    let resolved = false
    // Always name the server command that was probed on every handshake verdict.
    const finish = (result: { ok: boolean; serverName?: string; serverVersion?: string; toolCount?: number; error?: string }) => {
      result = { ...result, probed: source, command: [entry.command, ...entry.args].join(' ') } as typeof result
      if (resolved) return
      resolved = true
      removeSignalHandlers()
      if (proc) stopProcessTree(proc)
      resolve(result)
    }

    let proc: ReturnType<typeof spawn> | undefined
    let removeSignalHandlers = () => {}
    try {
      const spec = target
        ? { file: entry.command, args: entry.args, windowsVerbatimArguments: false }
        : commandSpawn(entry.command, entry.args)
      proc = spawn(spec.file, spec.args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        ...(spec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
        ...(spawnEnv ? { env: spawnEnv } : {}),
        ...(target?.cwd ? { cwd: target.cwd } : {}),
      })
      removeSignalHandlers = stopTreeOnSignal(proc)
    } catch (err: unknown) {
      finish({ ok: false, error: `spawn failed: ${(err as Error).message}` })
      return
    }

    const timeout = setTimeout(() => {
      finish({ ok: false, error: `timeout after ${timeoutMs}ms — server did not respond to initialize` })
    }, timeoutMs)

    let buffer = ''
    let serverInfo: { name?: string; version?: string } | null = null
    proc.stdout?.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8')
      let nl: number
      while ((nl = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nl).trim()
        buffer = buffer.slice(nl + 1)
        if (!line) continue
        try {
          const msg = JSON.parse(line)
          if (msg.id === 1 && msg.result) {
            serverInfo = msg.result.serverInfo ?? {}
            proc.stdin?.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
            proc.stdin?.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n')
            continue
          }
          if (msg.id === 1 && msg.error) {
            clearTimeout(timeout)
            finish({ ok: false, error: `server error: ${msg.error.message ?? JSON.stringify(msg.error)}` })
            return
          }
          if (msg.id === 2 && msg.result) {
            clearTimeout(timeout)
            finish({
              ok: true,
              serverName: serverInfo?.name,
              serverVersion: serverInfo?.version,
              toolCount: Array.isArray(msg.result.tools) ? msg.result.tools.length : undefined,
            })
            return
          }
          if (msg.id === 2 && msg.error) {
            if (target) { finish({ ok: false, error: 'tools/list failed' }); return }
            clearTimeout(timeout)
            finish({ ok: true, serverName: serverInfo?.name, serverVersion: serverInfo?.version })
            return
          }
        } catch {
          // Not a JSON-RPC frame — likely a startup banner. Ignore.
        }
      }
    })

    proc.on('error', (err: Error) => {
      clearTimeout(timeout)
      finish({ ok: false, error: `spawn error: ${err.message}` })
    })

    proc.on('exit', (code: number | null) => {
      if (!resolved) {
        clearTimeout(timeout)
        finish({ ok: false, error: `server exited (code=${code}) before responding` })
      }
    })

    const initRequest = {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'plur-doctor', version: '0.8.1' },
      },
    }
    proc.stdin?.write(JSON.stringify(initRequest) + '\n')
  })
}

function resolveCliJsEntry(): string | null {
  const argv1 = process.argv[1]
  if (!argv1) return null
  let resolved: string
  try { resolved = realpathSync(argv1) } catch { return null }
  const ext = extname(resolved).toLowerCase()
  if (ext !== '.js' && ext !== '.mjs' && ext !== '.cjs') return null
  return resolved
}

const DEFAULT_PROBE_TIMEOUT_MS = 300_000

/**
 * Resolve the probe timeout from PLUR_DOCTOR_TIMEOUT (seconds). Invalid values
 * fall back to DEFAULT_PROBE_TIMEOUT_MS.
 */
export function resolveProbeTimeoutMs(envValue = process.env.PLUR_DOCTOR_TIMEOUT): number {
  const parsed = Number.parseInt(envValue ?? '', 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed * 1000 : DEFAULT_PROBE_TIMEOUT_MS
}

/**
 * Probe the embedder in a subprocess so an onnxruntime-node SIGABRT at exit
 * degrades gracefully instead of crashing doctor.
 */
export async function checkEmbedder(
  _flags: GlobalFlags,
  timeoutMs = resolveProbeTimeoutMs(),
): Promise<{ available: boolean; loaded: boolean; lastError: string | null; modelLoaded: boolean; disabled: boolean; disabledReason: string | null }> {
  return new Promise((resolve) => {
    const fallback = (lastError: string) => ({
      available: false,
      loaded: false,
      lastError,
      modelLoaded: false,
      disabled: false,
      disabledReason: null,
    })

    const cliEntry = resolveCliJsEntry()
    if (!cliEntry) {
      resolve(fallback('embedder probe skipped: CLI entry is not a JS file (compiled binary?)'))
      return
    }

    let resolved = false
    const finish = (result: ReturnType<typeof fallback>) => {
      if (resolved) return
      resolved = true
      try { proc.kill() } catch { /* ignore */ }
      resolve(result)
    }

    let proc: ReturnType<typeof spawn>
    try {
      proc = spawn(process.execPath, [cliEntry, '_embedder-probe'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, PLUR_INTERNAL_PROBE: '1' },
      })
    } catch (err: unknown) {
      finish(fallback(`spawn failed: ${(err as Error).message}`))
      return
    }

    const timeout = setTimeout(() => {
      finish(fallback(`probe timeout after ${timeoutMs}ms`))
    }, timeoutMs)

    let stdoutBuf = ''
    let stderrBuf = ''
    proc.stdout?.on('data', (chunk: Buffer) => { stdoutBuf += chunk.toString('utf8') })
    proc.stderr?.on('data', (chunk: Buffer) => { stderrBuf += chunk.toString('utf8') })

    proc.on('error', (err: Error) => {
      clearTimeout(timeout)
      finish(fallback(`probe spawn error: ${err.message}`))
    })

    proc.on('exit', (code: number | null, signal: NodeJS.Signals | null) => {
      clearTimeout(timeout)
      const lines = stdoutBuf.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('{'))
      const resultLine = lines[lines.length - 1]
      if (resultLine) {
        try {
          const parsed = JSON.parse(resultLine)
          finish({
            available: !!parsed.available,
            loaded: !!parsed.loaded,
            lastError: parsed.lastError ?? null,
            modelLoaded: !!parsed.modelLoaded,
            disabled: !!parsed.disabled,
            disabledReason: parsed.disabledReason ?? null,
          })
          return
        } catch { /* fall through */ }
      }
      const detail = signal ? `signal ${signal}` : `exit ${code}`
      const stderrTrim = stderrBuf.trim().slice(0, 200)
      finish(fallback(`embedder probe failed (${detail})${stderrTrim ? `: ${stderrTrim}` : ''}`))
    })
  })
}

/** Proxy advice for an embedding-model download that failed on the network. */
export function embeddingNetworkHint(
  lastError: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
  nodeVersion: string = process.versions.node,
  execArgv: string[] = process.execArgv,
): string[] {
  if (!lastError || !/fetch failed|ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|UND_ERR_CONNECT/i.test(lastError)) return []
  const [major, minor] = nodeVersion.split('.').map(Number)
  const supported = major >= 24 || (major === 22 && minor >= 21)
  const proxy = env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy
  const useEnvProxy = env.NODE_USE_ENV_PROXY === '1' || execArgv.includes('--use-env-proxy') ||
    /(^|\s)--use-env-proxy(\s|$)/.test(env.NODE_OPTIONS ?? '')
  const lines = [
    '  Network error. The model is downloaded with Node\'s built-in fetch, which ignores',
    '  HTTPS_PROXY unless NODE_USE_ENV_PROXY=1 is also set.',
  ]
  if (!supported) {
    lines.push(`  This Node (v${nodeVersion}) has no NODE_USE_ENV_PROXY; behind a proxy, use Node 22.21+ or 24+`)
    lines.push('  and set HTTPS_PROXY=http://<proxy>:<port> plus NODE_USE_ENV_PROXY=1.')
  } else if (proxy && !useEnvProxy) {
    lines.push('  HTTPS_PROXY is set, but the download will ignore it: set NODE_USE_ENV_PROXY=1 as well.')
  } else if (proxy) {
    lines.push('  HTTPS_PROXY is set and proxy use is on (NODE_USE_ENV_PROXY=1 or --use-env-proxy): check that the proxy is reachable')
    lines.push('  and allows huggingface.co.')
  } else {
    lines.push('  Behind a proxy? Set HTTPS_PROXY=http://<proxy>:<port> and NODE_USE_ENV_PROXY=1.')
  }
  lines.push('  Set them where your editor starts PLUR as well (its MCP server env), not only in this shell.')
  return lines
}

/** The Microsoft Visual C++ runtime files onnxruntime-node's binding needs on Windows. */
export const VC_RUNTIME_DLLS = ['vcruntime140.dll', 'vcruntime140_1.dll', 'msvcp140.dll'] as const
const MISSING_DLL = 'The specified module could not be found'
const VC_REDIST_FIX = 'install the Microsoft Visual C++ Redistributable: `winget install --id Microsoft.VCRedist.2015+.x64`, ' +
  'or download https://aka.ms/vs/17/release/vc_redist.x64.exe. Then run `plur doctor` again.'

export function vcRuntimeMissing(env: NodeJS.ProcessEnv, folder?: string): string[] | null {
  const dir = vcRuntimeFolder(env, folder)
  if (!dir) return null
  return VC_RUNTIME_DLLS.filter(dll => !existsSync(join(dir, dll)))
}

export function vcRuntimeFolder(env: NodeJS.ProcessEnv, folder?: string): string | null {
  if (folder !== undefined) return folder
  const root = windowsSystemRoot(env)
  return root ? win32.join(root, 'System32') : null
}

export function vcRuntimeDiagnosis(
  embedder: DoctorReport['embedder'],
  o: { platform: NodeJS.Platform; env: NodeJS.ProcessEnv; folder?: string },
): VcRuntimeDiagnosis | null {
  if (o.platform !== 'win32' || embedder.modelLoaded || embedder.disabled) return null
  const folder = vcRuntimeFolder(o.env, o.folder)
  const missing = vcRuntimeMissing(o.env, o.folder)
  if (missing !== null) return missing.length ? { missing, folder, fix: VC_REDIST_FIX } : null
  return embedder.lastError?.includes(MISSING_DLL) ? { missing: null, folder: null, fix: VC_REDIST_FIX } : null
}

export function embedderWithVcRuntime(
  embedder: DoctorReport['embedder'],
  o: { platform: NodeJS.Platform; env: NodeJS.ProcessEnv; folder?: string },
): DoctorReport['embedder'] {
  const vcRuntime = vcRuntimeDiagnosis(embedder, o)
  return vcRuntime ? { ...embedder, vcRuntime } : embedder
}
