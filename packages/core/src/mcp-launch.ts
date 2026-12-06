/**
 * The MCP server entries PLUR writes into tool configs, as pure functions:
 * which version an npx entry pins, and which of two versions is newer. Shared
 * by `plur init` (the JSON, opencode and Codex writers) and the claw plugin's
 * setup, which apply one rule: a PLUR pin older than or equal to the running
 * version is replaced, a newer pin is kept.
 */

/** A server entry as MCP clients store it. */
export interface McpLaunch {
  command: string
  args?: string[]
}

/** Parse `x.y.z[-pre][+build]`; null for anything else (tags, ranges). */
export function parseSemver(v: string): { parts: number[]; pre?: string } | null {
  const m = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(v)
  return m ? { parts: m.slice(1, 4).map(Number), pre: m[4] } : null
}

/** Is `a` older than or equal to `b`? False when either is not SemVer. */
export function olderOrEqual(a: string, b: string): boolean {
  const av = parseSemver(a), bv = parseSemver(b)
  if (!av || !bv) return false
  for (let i = 0; i < 3; i++) if (av.parts[i] !== bv.parts[i]) return av.parts[i] < bv.parts[i]
  if (av.pre === bv.pre) return true
  if (!av.pre) return false
  if (!bv.pre) return true
  const ap = av.pre.split('.'), bp = bv.pre.split('.')
  for (let i = 0; i < Math.max(ap.length, bp.length); i++) {
    if (ap[i] === undefined) return true
    if (bp[i] === undefined) return false
    if (ap[i] === bp[i]) continue
    const an = /^\d+$/.test(ap[i]), bn = /^\d+$/.test(bp[i])
    return an && bn ? Number(ap[i]) < Number(bp[i]) : an !== bn ? an : ap[i] < bp[i]
  }
  return true
}

/**
 * The @plur-ai/mcp version an npx entry PLUR wrote launches: `'latest'` for the
 * RACEY shapes (exactly `@plur-ai/mcp` at `@latest` or untagged), the version for
 * an exact SemVer pin, or null for anything that is not PLUR's npx entry.
 * Deliberately narrow:
 *   - only the exact argv PLUR writes, with nothing else in it:
 *     `npx [-y|--yes] <spec>`, `cmd.exe /c npx -y <spec>`, `/bin/sh -lc 'exec npx -y <spec>'`;
 *   - anchored package spec, so forks, tags, ranges and mentions never match.
 * The caller decides what a pin means: the healer re-pins one older than or equal
 * to this CLI and keeps a newer one (the Codex rule).
 */
export function plurNpxPin(entry: McpLaunch): string | null {
  const SPEC = /^@plur-ai\/mcp(?:@(.+))?$/
  const args = entry.args ?? []
  // Only the exact argv shapes PLUR writes, as codexLaunchKind matches them:
  // anything more (an extra argument, `-p <pkg> <bin>`, `--package`) is a
  // custom entry whose arguments a rewrite would drop.
  let spec: string | undefined
  if (entry.command === '/bin/sh') {
    // init's POSIX shape: /bin/sh -lc 'exec npx -y <spec>'.
    if (args.length === 2 && args[0] === '-lc') spec = /^\s*(?:exec\s+)?npx\s+(?:-y\s+)?(\S+)\s*$/.exec(args[1])?.[1]
  } else if (entry.command === 'npx') {
    // A user's or plur-mcp init's argv: npx [-y|--yes] <spec>.
    if (args.length === 1) spec = args[0]
    else if (args.length === 2 && (args[0] === '-y' || args[0] === '--yes')) spec = args[1]
  } else if (entry.command === 'cmd.exe') {
    // init's win32 shape: cmd.exe /c npx -y <spec>.
    if (args.length === 4 && args[0] === '/c' && args[1] === 'npx' && args[2] === '-y') spec = args[3]
  }
  // The same server by its package's other form: npx [-y] @plur-ai/plur[@v] mcp.
  if (entry.command === 'npx' && args.at(-1) === 'mcp' && args.length === (args[0] === '-y' ? 3 : 2)) {
    spec = /^@plur-ai\/plur(?=@|$)/.test(args.at(-2)!) ? args.at(-2)!.replace('@plur-ai/plur', '@plur-ai/mcp') : undefined
  }
  const m = spec ? SPEC.exec(spec) : null
  if (!m) return null
  const tag = m[1]
  if (tag === undefined || tag === 'latest') return 'latest'
  return /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(tag) ? tag : null
}
