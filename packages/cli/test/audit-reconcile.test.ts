import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { builtCliPath } from './helpers/built-cli.js'

const CLI = builtCliPath(join(__dirname, '..'))

describe('plur audit multi-harness cursor/all and --reconcile', () => {
  let dir: string
  let store: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'plur-audit-reconcile-'))
    store = join(dir, 'store')
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  const run = (...args: string[]) => execFileSync(process.execPath, [CLI, ...args, '--path', store], {
    encoding: 'utf8',
    env: {
      ...process.env,
      HERMES_HOME: join(dir, 'hermes'),
      CURSOR_RULES_DIR: join(dir, '.cursor', 'rules'),
      PLUR_DISABLE_EMBEDDINGS: '1',
    },
  })

  it('audits --source cursor and --source all and stages drafts with --reconcile --apply', () => {
    mkdirSync(join(dir, '.cursor', 'rules'), { recursive: true })
    writeFileSync(
      join(dir, '.cursor', 'rules', 'migrations.mdc'),
      '---\ndescription: Run database backup verification before schema migrations\n---\nAlways verify database backups before applying migrations.\n',
    )
    mkdirSync(join(dir, 'hermes', 'memories'), { recursive: true })
    writeFileSync(join(dir, 'hermes', 'memories', 'USER.md'), 'Use concise commit messages without extra fluff')

    const cursorReport = JSON.parse(run('audit', '--source', 'cursor', '--json'))
    expect(cursorReport).toMatchObject({ source: 'cursor', scanned: 1 })
    expect(cursorReport.findings[0].entry.source).toBe('cursor:migrations.mdc')

    const dry = JSON.parse(run('audit', '--source', 'all', '--reconcile', '--json'))
    expect(dry.source).toBe('all')
    expect(dry.harnesses.cursor).toBe(1)
    expect(dry.harnesses.hermes).toBe(1)
    expect(dry.reconciliation.dry_run).toBe(true)
    expect(dry.reconciliation.summary.promote_draft).toBeGreaterThanOrEqual(2)

    const applied = JSON.parse(run('audit', '--source', 'cursor', '--reconcile', '--apply', '--json'))
    expect(applied.reconciliation.dry_run).toBe(false)
    expect(applied.reconciliation_result.applied).toHaveLength(1)

    const listedRaw = JSON.parse(run('list', '--json'))
    const listed: Array<{ id: string; statement?: string }> = Array.isArray(listedRaw) ? listedRaw : listedRaw.engrams
    const created = listed.find(e => e.id === applied.reconciliation_result.applied[0].engram_id)
    expect(created).toBeDefined()
    expect(created?.statement).toContain('database backup verification')
  }, 60_000)
})
