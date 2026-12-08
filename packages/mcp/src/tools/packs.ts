import { existsSync, readdirSync } from 'fs'
import { homedir } from 'os'
import { basename, join } from 'path'
import { PACK_TRUST_NOTE } from '@plur-ai/core'
import type { ToolDefinition } from './types.js'

export function packTools(): ToolDefinition[] {
  return [
    {
      name: 'plur_packs_preview',
      description: 'Preview a pack before installing — shows manifest, engram list, security scan, and warnings. Always call this before plur_packs_install to let the user review what they are importing. Accepts a local directory path or an https:// URL pointing to a .tar.gz archive.',
      annotations: { title: 'Preview pack', readOnlyHint: true, idempotentHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          source: { type: 'string', description: 'Path to the pack directory, or an https:// URL to a .tar.gz pack archive' },
        },
        required: ['source'],
      },
      handler: async (args, plur) => {
        return await plur.previewPack(args.source as string)
      },
    },

    {
      name: 'plur_packs_install',
      description: 'Install an engram pack from a local directory path or an https:// URL pointing to a .tar.gz archive. Runs a mandatory security scan (blocks if secrets found), detects conflicts with existing engrams, and records install metadata in the registry. Call plur_packs_preview first to show the user what the pack contains.',
      annotations: { title: 'Install pack', destructiveHint: false, idempotentHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          source: { type: 'string', description: 'Path to the pack directory, or an https:// URL to a .tar.gz pack archive' },
        },
        required: ['source'],
      },
      handler: async (args, plur) => {
        const result = await plur.installPack(args.source as string, { requireIntegrity: true })
        return {
          installed: result.installed,
          name: result.name,
          conflicts: result.conflicts,
          security: result.security,
          registry: result.registry,
          neutralized: result.neutralized,
          integrity_check: result.integrity_check,
          provenance: result.provenance,
          success: true,
        }
      },
    },

    {
      name: 'plur_packs_uninstall',
      description: 'Uninstall an engram pack by name — removes the pack and all its engrams',
      annotations: { title: 'Uninstall pack', destructiveHint: true, idempotentHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Pack name to uninstall (use plur_packs_list to see names)' },
        },
        required: ['name'],
      },
      handler: async (args, plur) => {
        return plur.uninstallPack(args.name as string)
      },
    },

    {
      name: 'plur_packs_list',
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
            installed_at: p.installed_at,
            source: p.source,
          })),
          count: packs.length,
          ...(packs.length > 0 ? { note: PACK_TRUST_NOTE } : {}),
        }
      },
    },

    {
      name: 'plur_packs_export',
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
        const name = args.name as string
        let engrams = await plur.list({
          domain: args.filter_domain as string | undefined,
          scope: args.filter_scope as string | undefined,
          // Left out by the export itself, which says so.
          include_replaced: true,
        })

        const filterTags = args.filter_tags as string[] | undefined
        if (filterTags) {
          engrams = engrams.filter(e =>
            e.tags && filterTags.some((t: string) => e.tags.includes(t)),
          )
        }
        const filterType = args.filter_type as string | undefined
        if (filterType) {
          engrams = engrams.filter(e => e.type === filterType)
        }

        // security audit 2026-11-06: output_dir is model-supplied, so only its last segment is used, under ~/plur-packs
        const leaf = basename((args.output_dir as string) || name)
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
            description: args.description as string | undefined,
            creator: (args.creator as string) || undefined,
            license: (args.license as string) || undefined,
            scope: args.filter_scope as string | undefined,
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
    },
  ]
}
