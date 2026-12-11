import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'fs'
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'
import { homedir, platform } from 'os'
import { CLI_VERSION } from '../../version.js'
import { inNpxCache, resolveCliEntrypoint, resolveMcpEntrypoint } from '../../lib/entrypoints.js'
import { nextRecordedEntries, posixLauncher } from '../../lib/hook-command.js'
import { gitFileTracked } from '../../lib/git-tracked.js'
import { findMcpJsEntry } from '../../mcp-config.js'

/**
 * Local launcher shims (`~/.plur/bin/plur-hook`, `~/.plur/bin/plur-mcp`) and
 * bundled skill installation for `plur init`.
 */

/**
 * A Windows .cmd launcher for `node <entrypoint>`. Switches to UTF-8 when a
 * path contains non-ASCII characters; ASCII launchers omit the code-page line.
 */
export function windowsLauncher(nodeBin: string, entrypoint: string): string {
  const ascii = /^[\x00-\x7f]*$/.test(nodeBin + entrypoint)
  return `@echo off\r\n${ascii ? '' : 'chcp 65001 >nul\r\n'}"${nodeBin}" "${entrypoint}" %*\r\n`
}

/**
 * Install the local `plur-hook` or `plur-mcp` shim. An init run through npx
 * never registers a server in npx's cache.
 */
export function installShim(kind: 'hook' | 'mcp'): { shimPath: string; status: string } {
  const binDir = join(homedir(), '.plur', 'bin')
  mkdirSync(binDir, { recursive: true })

  const base = kind === 'hook' ? 'plur-hook' : 'plur-mcp'
  const target = join(binDir, platform() === 'win32' ? `${base}.cmd` : base)
  const metaPath = join(binDir, `${base}.meta.json`)
  const nodeBin = process.execPath

  const entrypoint = kind === 'hook' ? resolveCliEntrypoint() : resolveMcpEntrypoint()
  if (kind === 'hook') {
    if (!entrypoint || !existsSync(entrypoint)) {
      return { shimPath: '', status: `error: CLI entrypoint not found at ${entrypoint}` }
    }
  } else if (!entrypoint || inNpxCache(entrypoint)) {
    if (findMcpJsEntry() === null) for (const f of [target, metaPath]) rmSync(f, { force: true })
    return entrypoint
      ? { shimPath: '', status: 'not installed (run through npx; `npm install -g @plur-ai/plur` and `plur init` start it faster)' }
      : { shimPath: '', status: 'skipped: the MCP server is not installed alongside the CLI' }
  }

  if (platform() === 'win32') {
    writeFileSync(target, windowsLauncher(nodeBin, entrypoint))
  } else {
    const fallback = kind === 'hook' && inNpxCache(entrypoint) ? `npx -y @plur-ai/cli@${CLI_VERSION}` : undefined
    writeFileSync(target, posixLauncher(nodeBin, entrypoint, fallback), { mode: 0o755 })
    try { chmodSync(target, 0o755) } catch { /* masked umask fallback */ }
  }

  let extra: Record<string, unknown> = {}
  if (kind === 'hook') {
    let previous: unknown = null
    try { previous = JSON.parse(readFileSync(metaPath, 'utf8')) } catch { /* first install or unreadable */ }
    extra = { entrypoints: nextRecordedEntries(previous, entrypoint) }
  }
  const meta = { entrypoint, ...extra, node: nodeBin, installed: new Date().toISOString() }
  writeFileSync(metaPath, JSON.stringify(meta, null, 2) + '\n')

  return { shimPath: target, status: 'installed' }
}

/**
 * Copy a folder tree file by file, following links (avoids fs.cpSync's Windows
 * abort on non-ASCII paths).
 */
function copyTree(from: string, to: string): void {
  mkdirSync(to, { recursive: true })
  for (const name of readdirSync(from)) {
    const a = join(from, name), b = join(to, name)
    if (statSync(a).isDirectory()) copyTree(a, b)
    else copyFileSync(a, b)
  }
}

export function bundledSkillsDir(): string | null {
  const here = dirname(fileURLToPath(import.meta.url))
  // Bundled into dist/commands/init.js -> ../skills; source in src/commands/init/shims.ts -> ../../../../../skills.
  const candidates = [
    join(here, '..', 'skills'),
    join(here, '..', '..', '..', '..', 'skills'),
    join(here, '..', '..', '..', '..', '..', 'skills'),
  ]
  for (const dir of candidates) {
    if (existsSync(dir)) return dir
  }
  return null
}

export function installSkills(settingsPath: string): string {
  const src = bundledSkillsDir()
  if (!src) return 'Skills: skipped (no bundled skills found in this install)'

  const names = readdirSync(src).filter(n => existsSync(join(src, n, 'SKILL.md')))
  if (names.length === 0) return 'Skills: skipped (bundle contains no */SKILL.md)'

  const destRoot = join(dirname(settingsPath), 'skills')
  mkdirSync(destRoot, { recursive: true })

  const added: string[] = []
  const replaced: string[] = []
  for (const name of names) {
    const from = join(src, name)
    const to = join(destRoot, name)
    const marker = join(to, 'SKILL.md')
    if (!existsSync(marker)) {
      added.push(name)
    } else {
      // Byte comparison only (npm normalises published tarball mtimes).
      if (readFileSync(marker, 'utf8') === readFileSync(join(from, 'SKILL.md'), 'utf8')) continue
      replaced.push(name)
    }
    copyTree(from, to)
  }

  if (added.length === 0 && replaced.length === 0) {
    return `Skills: already current in ${destRoot} (${names.length})`
  }
  const parts: string[] = []
  if (added.length) parts.push(`added ${added.join(', ')}`)
  if (replaced.length) parts.push(`replaced ${replaced.join(', ')} (any local edits overwritten)`)
  return `Skills: ${parts.join('; ')} in ${destRoot}`
}

/** Whether `file` is tracked by git inside `folder` (re-exported from `init.ts`). */
export function repoFileIsTracked(folder: string, file: string): boolean | null {
  return gitFileTracked(folder, file)
}
