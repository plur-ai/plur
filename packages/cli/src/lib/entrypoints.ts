import { existsSync, readFileSync } from 'fs'
import { basename, dirname, join } from 'path'
import { fileURLToPath } from 'url'

/** The CLI's js entry, `dist/index.js`. */
export function resolveCliEntrypoint(): string {
  // This module is bundled into a file in dist/commands/.
  return join(dirname(fileURLToPath(import.meta.url)), '..', 'index.js')
}

/** Is this file in npx's cache, which npm may rewrite or clean at any time? */
export const inNpxCache = (path: string): boolean => /[\\/]_npx[\\/]/.test(path)

function isPlurMcpPackage(dir: string): boolean {
  try {
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { name?: string }
    return pkg.name === '@plur-ai/mcp'
  } catch {
    return false
  }
}

/**
 * Find the MCP server's dist/index.js inside the CLI's own install root: `mcp/` beside `cli/` (@plur-ai/plur, the
 * monorepo), a nested dependency, or the sibling @plur-ai/mcp of a global or pnpm install.
 * Returns null if absent; the caller falls back to npx.
 */
export function resolveMcpEntrypoint(cliEntry: string = resolveCliEntrypoint()): string | null {
  // security audit 2026-11-06: only the CLI's own install root counts, never a package planted in an ancestor.
  const cliPkg = dirname(dirname(cliEntry)) // <...>/cli from <...>/cli/dist/index.js
  const parent = dirname(cliPkg)
  const candidates = [join(cliPkg, 'node_modules', '@plur-ai', 'mcp')] // nested dependency
  if (basename(parent) === '@plur-ai' && basename(dirname(parent)) === 'node_modules') {
    // npm/yarn layout, global or project: <node_modules>/@plur-ai/{cli,mcp}
    candidates.push(join(parent, 'mcp'))
    // pnpm layout: <nm>/.pnpm/<id>/node_modules/@plur-ai/cli → <nm>/@plur-ai/mcp
    const pnpmDir = dirname(dirname(dirname(parent)))
    if (basename(pnpmDir) === '.pnpm' && basename(dirname(pnpmDir)) === 'node_modules') {
      candidates.push(join(dirname(pnpmDir), '@plur-ai', 'mcp'))
    }
  } else {
    // @plur-ai/plur, and the workspace it mirrors: cli/ beside mcp/ (#1069).
    candidates.push(join(parent, 'mcp'))
  }
  for (const pkg of candidates) {
    const entry = join(pkg, 'dist', 'index.js')
    if (existsSync(entry) && isPlurMcpPackage(pkg)) return entry
  }
  return null
}
