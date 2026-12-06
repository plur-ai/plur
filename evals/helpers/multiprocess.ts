// Multi-process test driver for durability and concurrency promise evals.
//
// In-process tests share module-level state (high-water marks, mutexes, caches)
// and therefore miss bugs that only appear across independent processes (such as
// cross-process shrink erosion or multi-process lock races). This helper runs
// isolated TypeScript snippets in child Node processes via tsx against a shared
// PLUR_PATH.
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { REPO, tsxLoader } from './agent-tools-hooks-cli.js'

/** File URL for packages/core/src/index.ts so temp child scripts can import core source directly. */
export const CORE_SOURCE_URL = pathToFileURL(join(REPO, 'packages', 'core', 'src', 'index.ts')).href

export interface ChildResult {
  status: number | null
  stdout: string
  stderr: string
}

function resolveCoreImports(source: string): string {
  return source.replaceAll("'@plur-ai/core-src'", JSON.stringify(CORE_SOURCE_URL))
    .replaceAll('"@plur-ai/core-src"', JSON.stringify(CORE_SOURCE_URL))
}

/**
 * Execute a TypeScript module `scriptSource` in an isolated child Node process
 * with `PLUR_PATH` set to `storeDir` and `HOME` isolated to a temp folder.
 * Scripts may import `'@plur-ai/core-src'` to load `packages/core/src/index.ts`.
 */
export function runStoreScriptInChild(
  storeDir: string,
  scriptSource: string,
  opts: { timeoutMs?: number; extraEnv?: NodeJS.ProcessEnv } = {},
): ChildResult {
  const scratch = mkdtempSync(join(tmpdir(), 'plur-mp-child-'))
  const scriptPath = join(scratch, 'worker.mts')
  writeFileSync(scriptPath, resolveCoreImports(scriptSource))
  try {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: scratch,
      USERPROFILE: scratch,
      PLUR_PATH: storeDir,
      PLUR_DISABLE_EMBEDDINGS: '1',
      PLUR_REMOTE_RECALL: 'off',
      PLUR_TELEMETRY: '',
      ...(opts.extraEnv ?? {}),
    }
    const r = spawnSync(process.execPath, ['--import', tsxLoader(), scriptPath], {
      cwd: REPO,
      env,
      encoding: 'utf8',
      timeout: opts.timeoutMs ?? 60_000,
    })
    return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

/**
 * Spawn `scripts.length` independent child processes concurrently against the
 * same `storeDir` and wait for every process to exit.
 */
export async function runConcurrentChildren(
  storeDir: string,
  scripts: string[],
  opts: { timeoutMs?: number; extraEnv?: NodeJS.ProcessEnv } = {},
): Promise<ChildResult[]> {
  const scratch = mkdtempSync(join(tmpdir(), 'plur-mp-group-'))
  const loader = tsxLoader()
  try {
    const promises = scripts.map((src, idx) => new Promise<ChildResult>((resolve, reject) => {
      const scriptPath = join(scratch, `worker-${idx}.mts`)
      writeFileSync(scriptPath, resolveCoreImports(src))
      const child = spawn(process.execPath, ['--import', loader, scriptPath], {
        cwd: REPO,
        env: {
          ...process.env,
          HOME: scratch,
          USERPROFILE: scratch,
          PLUR_PATH: storeDir,
          PLUR_DISABLE_EMBEDDINGS: '1',
          PLUR_REMOTE_RECALL: 'off',
          PLUR_TELEMETRY: '',
          ...(opts.extraEnv ?? {}),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', d => { stdout += String(d) })
      child.stderr.on('data', d => { stderr += String(d) })
      const timer = setTimeout(() => {
        child.kill('SIGKILL')
        resolve({ status: null, stdout, stderr: stderr + '\nTIMEOUT' })
      }, opts.timeoutMs ?? 60_000)
      child.on('error', err => { clearTimeout(timer); reject(err) })
      child.on('close', status => { clearTimeout(timer); resolve({ status, stdout, stderr }) })
    }))
    return await Promise.all(promises)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}
