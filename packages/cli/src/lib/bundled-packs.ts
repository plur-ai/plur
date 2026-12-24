import { existsSync, readFileSync, readdirSync, statSync } from 'fs'
import { basename, join } from 'path'
import { Plur } from '@plur-ai/core'

/**
 * Compare two semver strings: negative if a < b, 0 if equal, positive if a > b.
 * Missing patch counts as 0; prerelease/build suffixes are stripped (so "1.0.0-rc1"
 * equals "1.0.0"). Non-numeric segments parse as 0 rather than throwing. Calendar
 * versions would compare as far-future and never upgrade — packs ship semver.
 */
export function compareSemver(a: string, b: string): number {
  const stripPrerelease = (v: string): string => v.split('-')[0].split('+')[0]
  const stripV = (v: string): string => v.replace(/^v/i, '')
  const parse = (v: string): number[] =>
    stripV(stripPrerelease(v))
      .split('.')
      .map(n => {
        const parsed = parseInt(n, 10)
        return Number.isNaN(parsed) ? 0 : parsed
      })
  const pa = parse(a)
  const pb = parse(b)
  for (let i = 0; i < Math.max(pa.length, pb.length, 3); i++) {
    const ai = pa[i] ?? 0
    const bi = pb[i] ?? 0
    if (ai !== bi) return ai - bi
  }
  return 0
}

/**
 * Extract the `version` field from a pack's SKILL.md frontmatter without
 * loading the whole pack. Returns null when SKILL.md is missing, the
 * frontmatter has no version, or the version is nested under another key.
 *
 * Accepts both quoted (`version: "1.0.0"`) and unquoted (`version: 1.0.0`)
 * forms. Rejects nested keys (`metadata:\n  version: 1.0.0`) — the regex
 * anchors to start-of-line so a leading space breaks the match.
 */
export function extractManifestVersion(skillMdPath: string): string | null {
  try {
    const content = readFileSync(skillMdPath, 'utf8')
    const fmMatch = content.match(/^---\s*\n([\s\S]*?)\n---/m)
    if (!fmMatch) return null
    const versionMatch = fmMatch[1].match(/^version:\s*"?([^"\n]+)"?\s*$/m)
    return versionMatch ? versionMatch[1].trim() : null
  } catch {
    return null
  }
}

/**
 * Install the knowledge packs in `dir` that are missing from the store at
 * `root`, or older than the bundled one, and return the line init prints. An
 * installed pack without a version cannot be compared, so it is replaced. Both
 * sides are named by their folder: a pack's manifest name is for people
 * ("Effective Memory") and would never match (#1618).
 */
export async function installBundledPacks(dir: string, root: string): Promise<string> {
  if (!existsSync(dir)) return 'no bundled packs found'
  const plur = new Plur({ path: root })
  // This instance is not the dispatcher's, so it closes its own PGLite index (#2085).
  try {
    return await installMissingPacks(plur, dir)
  } finally {
    await plur.closeIndex()
  }
}

async function installMissingPacks(plur: Plur, dir: string): Promise<string> {
  // A directory with no registry row is not installed (#2093): it is installed again, through the check.
  const installed = new Map(plur.listPacks().filter(p => p.registered).map(p => [basename(p.path), p.manifest?.version]))
  const lines: string[] = []
  const names = readdirSync(dir).filter(n => statSync(join(dir, n)).isDirectory())
  for (const name of names) {
    const bundled = extractManifestVersion(join(dir, name, 'SKILL.md'))
    const current = installed.get(name)
    const missing = !installed.has(name)
    if (!missing && !(bundled && (!current || compareSemver(bundled, current) > 0))) continue
    try {
      await plur.installPack(join(dir, name), { acceptGlobal: true })
      lines.push(missing ? `installed ${name}` : `upgraded ${name} ${current ?? 'unknown'}→${bundled}`)
    } catch (err) {
      lines.push(`${name} not installed (${(err as Error).message})`)
    }
  }
  return lines.length > 0 ? lines.join('; ') : `${names.length} pack(s) already up-to-date`
}
