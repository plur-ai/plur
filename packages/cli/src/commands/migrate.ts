import { inspectStoreUpkeep, type StoreMigration, runMigrations, rollbackMigrations, getSchemaVersion, CURRENT_SCHEMA_VERSION, exportPgliteEmbeddingsToCache, resolveBackendTier, loadConfig, resolveFolderPolicy, RemoteOnlyWriteError } from '@plur-ai/core'
import { existsSync } from 'fs'
import { join, dirname } from 'path'
import { createPlur, type GlobalFlags } from '../plur.js'
import { shouldOutputJson, outputJson, outputText, outputInfo, exit } from '../output.js'
import { detectPlurStorage } from '@plur-ai/core'
import { parseFlags, type FlagSpec } from '../lib/parse-flags.js'

export const FLAG_SPEC = {} as const satisfies FlagSpec

/** What happened to the local stores besides the primary one. */
function otherStoreLines(stores: StoreMigration[]): string[] {
  return stores.map(s => `Store ${s.path} ("${s.scope}"): ` + (s.status === 'migrated'
    ? `${s.applied.length} step(s) done`
    : `left as it is, ${s.status === 'readonly' ? 'read-only' : 'it failed'}${s.error ? ` (${s.error})` : ''}`))
}

export async function run(args: string[], flags: GlobalFlags): Promise<void> {
  const parsed = parseFlags(args, FLAG_SPEC)
  const paths = detectPlurStorage(flags.path)
  const subcommand = parsed.positionals[0] || 'up'

  if (subcommand === 'status') {
    const version = getSchemaVersion(paths.config)
    const stores = inspectStoreUpkeep(paths.engrams, paths.config).schema.stores ?? []
    const result = {
      schema_version: version,
      latest_version: CURRENT_SCHEMA_VERSION,
      pending: CURRENT_SCHEMA_VERSION - version,
      ...(stores.length > 0 ? { stores } : {}),
    }
    if (shouldOutputJson(flags)) {
      outputJson(result)
    } else {
      outputText(`Schema version: ${version}/${CURRENT_SCHEMA_VERSION}`)
      if (result.pending > 0) {
        outputText(`${result.pending} migration(s) pending. Run 'plur migrate' to apply.`)
      } else {
        outputText('Up to date.')
      }
      for (const s of stores) outputText(`Store ${s.path} ("${s.scope}"): ${s.version}/${CURRENT_SCHEMA_VERSION}${s.readonly ? ', read-only, left as it is' : s.waiting ? ', in a project git folder: migrated only by this command' : ''}`)
    }
    return
  }

  // A remote-only folder never uses the personal store: migrating it from
  // there (up or down, which also copies the corpus to a .bak file) is
  // refused, as restore and sync are. An unreadable folder map does not block
  // this command.
  if (subcommand === 'up' || subcommand === 'down') {
    let policy: ReturnType<typeof resolveFolderPolicy> | null = null
    try { policy = resolveFolderPolicy(process.cwd(), { root: dirname(paths.engrams), readOnly: true }) } catch { policy = null }
    if (policy?.mode === 'remote-only') {
      exit(1, new RemoteOnlyWriteError(process.cwd(), policy.scope ?? null, undefined, 'local-store',
        'Migrating the store (run it outside the remote-only folder)').message)
    }
  }

  if (subcommand === 'up' || subcommand === undefined) {
    try {
      const result = runMigrations(paths.engrams, paths.config)

      // If an orphaned PGLite store is sitting next to this corpus,
      // carry its embedding vectors into the JSON cache the yaml/sqlite
      // tiers read — otherwise the tier switch re-embeds the whole corpus
      // in the background while hybrid recall silently runs BM25-only.
      // Skipped when the user is explicitly ON pglite (nothing orphaned),
      // and harmless to re-run (existing cache entries win).
      const storageRoot = dirname(paths.engrams)
      const pgliteDir = join(storageRoot, 'store.pglite')
      // Same resolver the engine uses: `backend: pglite` in config.yaml
      // selects the tier exactly as PLUR_BACKEND does, so an index the
      // user's config is actively using is never treated as orphaned.
      const pgliteExplicit = resolveBackendTier({
        env: process.env.PLUR_BACKEND,
        config: loadConfig(paths.config).backend,
        engramCount: 0, // irrelevant: pglite is never size-selected
        postgresConfigured: false, // ditto — pglite selection needs no connection string
      }).tier === 'pglite'
      let embeddingsReport: Awaited<ReturnType<typeof exportPgliteEmbeddingsToCache>> | null = null
      if (existsSync(pgliteDir) && !pgliteExplicit) {
        embeddingsReport = await exportPgliteEmbeddingsToCache(storageRoot, paths.engrams, pgliteDir)
      }
      if (shouldOutputJson(flags)) {
        outputJson(embeddingsReport ? { ...result, pglite_embeddings: embeddingsReport } : result)
      } else {
        // Confirmation of a requested mutation → suppressed by --quiet.
        if (embeddingsReport && embeddingsReport.status === 'done' && embeddingsReport.ported > 0) {
          outputInfo(`Ported ${embeddingsReport.ported} embedding vector(s) from the orphaned PGLite store into the embeddings cache`, flags)
          const skipped = embeddingsReport.stale + embeddingsReport.wrongDim
          if (skipped > 0) outputInfo(`  (${skipped} skipped as stale or wrong-dimension — they re-embed automatically)`, flags)
          outputInfo(`  ${pgliteDir} can now be deleted — YAML remains the source of truth.`, flags)
        } else if (embeddingsReport && embeddingsReport.status === 'failed') {
          outputText(`Warning: PGLite embeddings export failed (${embeddingsReport.error}) — the corpus will re-embed in the background instead.`)
        }
        if (result.applied.length === 0) {
          outputInfo('Already up to date.', flags)
        } else {
          outputInfo(`Applied ${result.applied.length} migration(s):`, flags)
          for (const id of result.applied) {
            outputInfo(`  - ${id}`, flags)
          }
          outputInfo(`Schema version: ${result.schema_version}`, flags)
          if (result.backup_path) {
            outputInfo(`Backup: ${result.backup_path}`, flags)
          }
        }
        for (const line of otherStoreLines(result.stores)) outputText(line)
      }
      if (result.stores.some(s => s.status === 'failed')) process.exitCode = 1
    } catch (err: any) {
      exit(1, err.message)
    }
    return
  }

  if (subcommand === 'down') {
    const targetStr = parsed.positionals[1]
    if (!targetStr) {
      exit(1, 'Usage: plur migrate down <target-version>')
    }
    const target = parseInt(targetStr, 10)
    if (isNaN(target) || target < 0) {
      exit(1, 'Target version must be a non-negative integer')
    }
    try {
      const result = rollbackMigrations(paths.engrams, paths.config, target)
      if (shouldOutputJson(flags)) {
        outputJson(result)
      } else {
        if (result.applied.length === 0) {
          outputInfo('Nothing to roll back.', flags)
        } else {
          outputInfo(`Rolled back ${result.applied.length} migration(s):`, flags)
          for (const id of result.applied) {
            outputInfo(`  - ${id}`, flags)
          }
          outputInfo(`Schema version: ${result.schema_version}`, flags)
        }
        for (const line of otherStoreLines(result.stores)) outputText(line)
      }
      if (result.stores.some(s => s.status === 'failed')) process.exitCode = 1
    } catch (err: any) {
      exit(1, err.message)
    }
    return
  }

  exit(1, `Unknown subcommand: ${subcommand}. Use 'up', 'down <version>', or 'status'.`)
}
