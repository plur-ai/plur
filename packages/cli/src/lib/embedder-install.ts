/**
 * Installs the embedding library into `~/.plur/embedder` (layout: core's
 * embedders/library.ts). Only `plur init` calls this: a hook or the MCP server
 * works with keyword search until the owner has run it.
 *
 * `npm ci` from a lockfile shipped in this package: exact versions, each
 * checked against its sha512, and no package script runs. The folder is our
 * own npm root, so the lockfile can leave out the browser runtime (130 MB,
 * unused on Node) and, on an Intel Mac, pin the last native runtime that has a
 * build for it (#1227). The other platforms' binaries are deleted after.
 */
import { spawn } from 'child_process'
import { createHash } from 'crypto'
import { mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { atomicWrite, embedderHome, embeddingLibrary, hasNativeRuntime, installedEmbedderVersion, offlineByEnv, resolveNpmCli } from '@plur-ai/core'
import defaultPackage from '../embedder/default.package.json'
import defaultLock from '../embedder/default.package-lock.json'
import intelMacPackage from '../embedder/darwin-x64.package.json'
import intelMacLock from '../embedder/darwin-x64.package-lock.json'

const TIMEOUT_MS = 10 * 60_000

/** What npm of this machine is asked to install, and the version name it gets. */
export function embedderSpec(platform: NodeJS.Platform = process.platform, arch: string = process.arch): { version: string; manifest: string; lock: string } {
  const [manifest, lock] = (platform === 'darwin' && arch === 'x64' ? [intelMacPackage, intelMacLock] : [defaultPackage, defaultLock])
    .map(json => JSON.stringify(json, null, 2) + '\n')
  return { version: createHash('sha256').update(manifest + lock).digest('hex').slice(0, 12), manifest, lock }
}

/** The caller's npm settings (registry, proxy, CA, token), without those of the npm or npx run we may be inside. */
function npmEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const ours = /^npm_config_(?:global|location|prefix|local_prefix|global_prefix|package|call|yes|workspaces?|include|omit|dry_run|package_lock(?:_only)?|ignore_scripts|allow_scripts|save.*)$/i
  return Object.fromEntries(Object.entries(env).filter(([k]) => !ours.test(k)))
}

function runNpm(npmCli: string, cwd: string): Promise<string | null> {
  return new Promise(resolve => {
    const child = spawn(process.execPath,
      [npmCli, 'ci', '--ignore-scripts', '--no-bin-links', '--no-global', '--no-workspaces', '--omit=dev', '--include=optional', '--no-audit', '--no-fund', '--update-notifier=false', '--loglevel=error'],
      { cwd, env: npmEnv(process.env), stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true, timeout: TIMEOUT_MS })
    let stderr = ''
    child.stderr.on('data', d => { stderr += d })
    child.once('error', err => resolve(err.message))
    child.once('close', code => resolve(code === 0 ? null
      : stderr.split('\n').map(l => l.replace(/^npm (?:error|ERR!) ?/, '').trim()).filter(Boolean).slice(0, 2).join(' ') || `npm exited with ${code ?? 'a timeout'}`))
  })
}

/** Keep only this machine's native runtime. */
function pruneRuntimes(modules: string): void {
  const bin = join(modules, 'onnxruntime-node', 'bin')
  for (const abi of readdirSync(bin)) {
    for (const os of readdirSync(join(bin, abi))) {
      if (os !== process.platform) { rmSync(join(bin, abi, os), { recursive: true, force: true }); continue }
      for (const cpu of readdirSync(join(bin, abi, os))) if (cpu !== process.arch) rmSync(join(bin, abi, os, cpu), { recursive: true, force: true })
    }
  }
}

/**
 * Make the embedding library available, and return the line init prints. Never
 * throws: without it PLUR runs on keyword search, and the line says so.
 */
export async function installEmbedder(opts: { skip?: string | null; say?: (line: string) => void } = {}): Promise<string> {
  const keyword = 'search is keyword only'
  if (opts.skip) return `skipped (${opts.skip}); ${keyword}`
  const { version, manifest, lock } = embedderSpec()
  const found = embeddingLibrary()
  if (found?.source === 'package') return `provided by ${found.path}`
  const home = embedderHome()
  if (found && installedEmbedderVersion(home) === version) return `already installed in ${home}`
  const stays = found ? 'the earlier version stays in use' : keyword
  const retry = 'run `plur init` again to retry'
  if (offlineByEnv()) return `not installed (offline); ${stays}; ${retry}`
  const npmCli = resolveNpmCli()
  if (!npmCli) return `not installed (npm was not found beside this Node); ${stays}; ${retry}`

  opts.say?.(`Installing the embedding library into ${home} (once; downloads about 100 MB, keeps about 85 MB) ...`)
  const staging = join(home, `${version}.partial-${process.pid}`)
  try {
    mkdirSync(staging, { recursive: true, mode: 0o700 })
    writeFileSync(join(staging, 'package.json'), manifest)
    writeFileSync(join(staging, 'package-lock.json'), lock)
    const problem = await runNpm(npmCli, staging)
    if (problem) return `not installed (${problem}); ${stays}; ${retry}`
    const modules = join(staging, 'node_modules')
    pruneRuntimes(modules)
    if (!hasNativeRuntime(join(modules, '@huggingface', 'transformers', 'dist', 'transformers.node.mjs'))) {
      return `not available on ${process.platform}-${process.arch} (the runtime has no build for it); ${stays}`
    }
    rmSync(join(home, version), { recursive: true, force: true })
    renameSync(staging, join(home, version))
    atomicWrite(join(home, 'current.json'), JSON.stringify({ version }) + '\n')
    // An older version may still be loaded by a running server; Windows then refuses, and the next run removes it.
    for (const name of readdirSync(home)) {
      if (/^[0-9a-f]{12}$/.test(name) && name !== version) try { rmSync(join(home, name), { recursive: true, force: true }) } catch { /* next run */ }
    }
    return `installed in ${home}`
  } catch (err) {
    return `not installed (${(err as Error).message}); ${stays}; ${retry}`
  } finally {
    try { rmSync(staging, { recursive: true, force: true }) } catch { /* leftover files only */ }
  }
}
