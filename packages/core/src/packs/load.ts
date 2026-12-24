import * as fs from 'fs'
import * as path from 'path'
import * as yaml from 'js-yaml'
import type { Engram } from '../schemas/engram.js'
import { PackManifestSchema, type PackManifest } from '../schemas/pack.js'
import { logger } from '../logger.js'
import { loadEngrams } from '../engrams.js'

/**
 * Pack manifest and engram loading (`loadPack`, `loadAllPacks`,
 * `isTransientPackDir`, split from engrams.ts).
 */

export interface LoadedPack {
  manifest: PackManifest
  engrams: Engram[]
  /** The directory's name under the packs directory, when the pack was loaded from there. */
  dir?: string
  /** The licence the manifest itself names; `manifest.license` falls back to a default nobody chose. */
  statedLicense?: string
}

function parseSkillMdFrontmatter(filePath: string): Record<string, any> {
  const content = fs.readFileSync(filePath, 'utf8')
  const match = content.match(/^---\n([\s\S]*?)\n---/)
  if (!match) throw new Error(`No frontmatter found in ${filePath}`)
  return yaml.load(match[1]) as Record<string, any>
}

function normalizePackManifestVersion(raw: Record<string, any>): Record<string, any> {
  const meta = raw && typeof raw === 'object' && !Array.isArray(raw) && raw.metadata && typeof raw.metadata === 'object'
    ? raw.metadata as Record<string, unknown>
    : undefined
  if (typeof meta?.version === 'string' && meta.version.length > 0) {
    return { ...raw, version: meta.version }
  }
  return raw
}

/**
 * Pack folders already warned about shipping manifest.yaml, by resolved path:
 * the manifest is read by several paths per recall (admission, then loading),
 * and the warning goes to the stderr of the MCP server and the hooks, so it
 * is said once per folder per process.
 */
const manifestYamlWarned = new Set<string>()

/**
 * A pack's validated manifest without its engrams: what deciding which
 * folders are installed needs (#2093), at the cost of one small file.
 */
export function loadPackManifest(packDir: string): { manifest: PackManifest; statedLicense?: string } {
  const skillMdPath = `${packDir}/SKILL.md`
  const manifestYamlPath = `${packDir}/manifest.yaml`

  // SKILL.md is the canonical manifest. manifest.yaml is DEPRECATED: it still
  // loads (with a warning) and installPack auto-upgrades the installed copy to
  // SKILL.md, so existing manifest.yaml packs keep working.
  let rawManifest: Record<string, any>
  if (fs.existsSync(skillMdPath)) {
    rawManifest = parseSkillMdFrontmatter(skillMdPath)
  } else if (fs.existsSync(manifestYamlPath)) {
    const key = path.resolve(packDir)
    if (!manifestYamlWarned.has(key)) {
      manifestYamlWarned.add(key)
      logger.warning(
        `[plur:packs] ${packDir} ships a manifest.yaml — deprecated; use SKILL.md frontmatter. ` +
        `It is read for now and auto-upgraded to SKILL.md on install.`,
      )
    }
    rawManifest = yaml.load(fs.readFileSync(manifestYamlPath, 'utf8')) as Record<string, any>
  } else {
    throw new Error(`No SKILL.md found in ${packDir} — a knowledge pack must ship a SKILL.md (manifest.yaml is deprecated)`)
  }

  // Validate the frontmatter, not just its presence: a SKILL.md with no
  // (or an invalid) manifest must fail with a clear error, not load empty.
  // Agent Skills spec puts version under metadata.version; fall back to top-level version.
  const normalized = normalizePackManifestVersion(rawManifest)
  const result = PackManifestSchema.safeParse(normalized)
  if (!result.success) {
    const why = result.error.issues.map(i => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')
    throw new Error(`Invalid pack manifest in ${packDir} — SKILL.md frontmatter failed validation: ${why}`)
  }

  return { manifest: result.data, ...(typeof rawManifest.license === 'string' ? { statedLicense: rawManifest.license } : {}) }
}

export function loadPack(packDir: string): LoadedPack {
  const engramsPath = `${packDir}/engrams.yaml`
  const { manifest, statedLicense } = loadPackManifest(packDir)
  if (fs.existsSync(engramsPath) && fs.lstatSync(engramsPath).isSymbolicLink()) {
    throw new Error(`Refusing to load symlinked engrams.yaml in pack ${packDir}`)
  }
  const engrams = loadEngrams(engramsPath)
  return { manifest, engrams, ...(statedLicense !== undefined ? { statedLicense } : {}) }
}

/**
 * A directory an install creates next to the live pack and removes again
 * (`<dest>.installing-<pid>-<ms>` while staging, `<dest>.replacing-<pid>-<ms>`
 * during the swap). A crash can leave one behind. It is never a pack in its
 * own right — it carries the same manifest name as the pack it shadows — so
 * nothing that walks the packs directory may treat it as one.
 */
export function isTransientPackDir(entry: string): boolean {
  return /\.(installing|replacing)-\d+-\d+$/.test(entry)
}

/**
 * The pack folders under `packsDir`, in readdir order: not a transient
 * install directory, a directory right now, and holding a SKILL.md or
 * manifest.yaml.
 */
export function packFolders(packsDir: string): string[] {
  if (!fs.existsSync(packsDir)) return []
  const out: string[] = []
  for (const entry of fs.readdirSync(packsDir)) {
    // An install's staging / displaced copy is not a pack: it shares the live
    // pack's manifest name and would load its engrams twice.
    if (isTransientPackDir(entry)) continue
    const packDir = `${packsDir}/${entry}`
    // An entry can vanish between readdir and stat — the registry lock file
    // released by a concurrent install or migration, or a staging directory
    // renamed into place. That is not an error in this listing.
    let isDir: boolean
    try { isDir = fs.statSync(packDir).isDirectory() } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw err
    }
    if (!isDir) continue
    if (!fs.existsSync(`${packDir}/SKILL.md`) && !fs.existsSync(`${packDir}/manifest.yaml`)) continue
    out.push(entry)
  }
  return out
}

export function loadAllPacks(packsDir: string): LoadedPack[] {
  const packs: LoadedPack[] = []
  for (const entry of packFolders(packsDir)) {
    try {
      packs.push({ ...loadPack(`${packsDir}/${entry}`), dir: entry })
    } catch (err) {
      logger.warning(`Failed to load pack ${entry}: ${err}`)
    }
  }
  return packs
}
