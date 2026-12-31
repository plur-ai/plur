import { existsSync, readdirSync } from 'fs'
import { homedir } from 'os'
import { basename, join } from 'path'
import { PACK_TRUST_NOTE } from '@plur-ai/core'
import { defineTool, type RegisteredToolDefinition } from './define.js'
import { refuseNamedScope } from './named-scope.js'

interface PackSourceArgs {
  source: string
}

interface PackInstallArgs {
  source: string
  scope?: string
  accept_global?: boolean
  allow_downgrade?: boolean
}

interface PackUpdateArgs {
  name: string
  source?: string
  scope?: string
  accept_global?: boolean
  allow_downgrade?: boolean
  allow_modified?: boolean
}

interface PackNameArgs {
  name: string
}

interface PackExportArgs {
  name: string
  description?: string
  filter_domain?: string
  filter_scope?: string
  filter_tags?: string[]
  filter_type?: 'behavioral' | 'procedural' | 'architectural' | 'terminological'
  output_dir?: string
  creator?: string
  license?: string
}

const PACK_TOOLS: RegisteredToolDefinition[] = [
  defineTool<PackSourceArgs>({
    name: 'plur_packs_preview',
    folderGated: true,
    cursorCore: false,
    description: 'Preview a pack before installing — shows manifest, engram list, security scan, and warnings. Always call this before plur_packs_install to let the user review what they are importing. Accepts a local directory path or an https:// URL pointing to a .tar.gz archive.',
    annotations: { title: 'Preview pack', readOnlyHint: true, idempotentHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        source: { type: 'string', description: 'Path to the pack directory, or an https:// URL to a .tar.gz pack archive' },
      },
      required: ['source'],
    },
    handler: async (args, plur) => plur.previewPack(args.source),
  }),

  defineTool<PackInstallArgs>({
    name: 'plur_packs_install',
    folderGated: true,
    cursorCore: false,
    description: 'Install an engram pack from a local directory path or an https:// URL pointing to a .tar.gz archive. Projects its engrams into the primary store while keeping the received artifact immutable. A pack shipping global-scoped engrams is refused unless you provide a target `scope` (e.g. "group:acme/engineering", "project:myapp") or set `accept_global: true`. Ask the user which scope to import into rather than guessing. Call plur_packs_preview first.',
    annotations: { title: 'Install pack', destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        source: { type: 'string', description: 'Path to the pack directory, or an https:// URL to a .tar.gz pack archive' },
        scope: { type: 'string', description: 'Target scope to assign to every engram in the pack (e.g. "group:acme/engineering", "project:myapp"). Ask the user rather than guessing.' },
        accept_global: { type: 'boolean', description: 'Explicitly allow global-scoped pack engrams into the personal global namespace. Only set true when the user explicitly confirms.' },
        allow_downgrade: { type: 'boolean', description: 'Explicitly allow installing an older SemVer version over a newer installed version.' },
      },
      required: ['source'],
    },
    handler: async (args, plur) => {
      await refuseNamedScope(args.scope, args, plur)
      const result = await plur.installPack(args.source, {
        requireIntegrity: true,
        requireScope: true,
        ...(args.scope !== undefined ? { scope: args.scope } : {}),
        ...(args.accept_global === true ? { acceptGlobal: true } : {}),
        ...(args.allow_downgrade === true ? { allowDowngrade: true } : {}),
      })
      return {
        installed: result.installed,
        name: result.name,
        target_scope: result.target_scope,
        flattened_scopes: result.flattened_scopes,
        version: result.version,
        previous_version: result.previous_version,
        downgraded: result.downgraded,
        projection: result.projection,
        conflicts: result.conflicts,
        security: result.security,
        registry: result.registry,
        neutralized: result.neutralized,
        integrity_check: result.integrity_check,
        provenance: result.provenance,
        success: true,
      }
    },
  }),

  defineTool<PackUpdateArgs>({
    name: 'plur_packs_update',
    folderGated: true,
    cursorCore: false,
    description: 'Update an installed engram pack from its recorded (or overridden) source. Compares SemVer versions, preserves accumulated feedback and activation on surviving engram IDs, retires removed IDs with tombstones, and reports added/removed/modified engrams.',
    annotations: { title: 'Update pack', destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Installed pack name or directory (use plur_packs_list to see names)' },
        source: { type: 'string', description: 'Optional updated source path or URL (defaults to the recorded install source)' },
        scope: { type: 'string', description: 'Optional target scope override (defaults to the scope recorded at install time)' },
        accept_global: { type: 'boolean', description: 'Explicitly allow global-scoped engrams when updating without a target scope' },
        allow_downgrade: { type: 'boolean', description: 'Explicitly allow downgrading to an older SemVer version' },
      },
      required: ['name'],
    },
    handler: async (args, plur) => {
      await refuseNamedScope(args.scope, args, plur)
      const result = await plur.updatePack(args.name, {
        requireIntegrity: true,
        ...(args.source !== undefined ? { source: args.source } : {}),
        ...(args.scope !== undefined ? { scope: args.scope } : {}),
        ...(args.accept_global !== undefined ? { acceptGlobal: args.accept_global } : {}),
        ...(args.allow_downgrade === true ? { allowDowngrade: true } : {}),
      })
      return {
        name: result.name,
        dir: result.dir,
        from_version: result.from_version,
        to_version: result.to_version,
        downgraded: result.downgraded,
        target_scope: result.target_scope,
        added: result.added,
        removed: result.removed,
        modified: result.modified,
        unchanged: result.unchanged,
        flattened_scopes: result.flattened_scopes,
        success: true,
      }
    },
  }),

  defineTool<PackNameArgs>({
    name: 'plur_packs_uninstall',
    folderGated: true,
    cursorCore: true,
    description: 'Uninstall an engram pack by name — removes the pack and all its engrams',
    annotations: { title: 'Uninstall pack', destructiveHint: true, idempotentHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Pack name to uninstall (use plur_packs_list to see names)' },
      },
      required: ['name'],
    },
    handler: async (args, plur) => plur.uninstallPack(args.name),
  }),

  defineTool({
    name: 'plur_packs_list',
    adminUngated: true,
    cursorCore: false,
    description: 'List all installed engram packs with integrity hashes, install dates, and source paths',
    annotations: { title: 'List packs', readOnlyHint: true, idempotentHint: true },
    inputSchema: {
      type: 'object',
      properties: {},
    },
    handler: async (_args, plur) => {
      const packs = plur.listPacks()
      return {
        packs: packs.map(p => ({
          name: p.name,
          version: p.manifest?.version,
          creator: p.manifest?.creator,
          description: p.manifest?.description,
          engram_count: p.engram_count,
          license: p.license,
          authenticity: p.authenticity,
          integrity: p.integrity,
          integrity_ok: p.integrity_ok,
          integrity_status: p.integrity_status,
          ...(p.baseline ? { baseline: p.baseline } : {}),
          ...(p.registry_ambiguous ? { registry_ambiguous: true } : {}),
          ...(p.registered === false ? { registered: false } : {}),
          installed_at: p.installed_at,
          source: p.source,
        })),
        count: packs.length,
        ...(packs.length > 0 ? { note: PACK_TRUST_NOTE } : {}),
      }
    },
  }),

  defineTool<PackExportArgs>({
    name: 'plur_packs_export',
    folderGated: true,
    cursorCore: false,
    description: 'Export engrams as a shareable thematic pack with privacy scanning and integrity hash. Filters out private and secret-containing engrams automatically. Output goes to ~/plur-packs/<name> by default.',
    annotations: { title: 'Export pack', destructiveHint: false, idempotentHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Pack name (e.g. "react-patterns", "mcp-design")' },
        description: { type: 'string', description: 'Pack description' },
        filter_domain: { type: 'string', description: 'Filter engrams by domain prefix (e.g. "mcp", "trading")' },
        filter_scope: { type: 'string', description: 'Filter engrams by scope (e.g. "global", "project:myapp")' },
        filter_tags: { type: 'array', items: { type: 'string' }, description: 'Filter by tags' },
        filter_type: { type: 'string', enum: ['behavioral', 'procedural', 'architectural', 'terminological'], description: 'Filter by engram type' },
        output_dir: { type: 'string', description: 'Folder name under ~/plur-packs (default: <name>)' },
        creator: { type: 'string', description: 'Creator name' },
        license: {
          type: 'string',
          description:
            'Licence for the pack as a collection, e.g. "cc-by-4.0", "apache-2.0", "cc0-1.0", or '
            + '"unlicensed" to grant nothing. REQUIRED unless the user has set '
            + 'provenance.default_license in their config — export fails without one. Ask the user '
            + 'which licence applies; do NOT guess. A pack goes to strangers, and leaving this blank '
            + 'does not leave it blank: a share-alike default fills in that nobody agreed to.',
        },
      },
      required: ['name'],
    },
    handler: async (args, plur) => {
      const name = args.name
      let engrams = await plur.list({
        domain: args.filter_domain,
        scope: args.filter_scope,
        include_replaced: true,
      })

      if (args.filter_tags) {
        const filterTags = args.filter_tags
        engrams = engrams.filter(e =>
          e.tags && filterTags.some((t: string) => e.tags.includes(t)),
        )
      }
      if (args.filter_type) {
        engrams = engrams.filter(e => e.type === args.filter_type)
      }

      const leaf = basename(args.output_dir || name)
      if (!leaf || leaf === '.' || leaf === '..') return { exported: false, error: 'output_dir must name a folder under ~/plur-packs' }
      const outputDir = join(homedir(), 'plur-packs', leaf)
      if (existsSync(outputDir)) {
        const entries = readdirSync(outputDir)
        if (entries.length > 0 && !(entries.includes('SKILL.md') && entries.includes('INTEGRITY'))) {
          return { exported: false, error: `${outputDir} already exists and is not an earlier pack export` }
        }
      }
      let result: ReturnType<typeof plur.exportPack>
      try {
        result = plur.exportPack(engrams, outputDir, {
          name,
          version: '1.0.0',
          description: args.description,
          creator: args.creator || undefined,
          license: args.license || undefined,
          scope: args.filter_scope,
        })
      } catch (err) {
        // An export without a licence is refused; the agent must not choose one itself.
        const message = (err as Error).message
        if (/needs a licence/.test(message)) {
          return {
            exported: false,
            error: 'This pack has no licence, and export will not choose one.',
            next_step: 'Ask the user which licence applies to this pack (for example cc-by-4.0, apache-2.0, cc0-1.0, '
              + 'or "unlicensed" to grant nothing) and call plur_packs_export again with `license` set. '
              + 'The user can also set provenance.default_license in their config to answer once.',
            name,
          }
        }
        throw err
      }
      return {
        path: result.path,
        engram_count: result.engram_count,
        integrity: result.integrity,
        match_terms: result.match_terms,
        privacy_clean: result.privacy.clean,
        privacy_issues: result.privacy.issues.length,
        ...(result.not_served ? { not_served: result.not_served } : {}),
        name,
      }
    },
  }),
]

export function packTools(): RegisteredToolDefinition[] {
  return PACK_TOOLS
}
