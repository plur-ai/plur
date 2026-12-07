import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync, readFileSync, writeFileSync, mkdirSync, readdirSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { execSync } from 'child_process'
import { builtCliPath } from './helpers/built-cli.js'
import { isolatedHomeEnv } from './helpers/isolated-env.js'
// The MCP installer writes the same file through the same core function; the
// equivalence block below pins that both treat user text identically.

/**
 * The agent instructions `plur init` writes carry the memory-footer rule: end
 * every reply with one line naming the engrams recalled, used and written
 * that turn. And because `plur init` is how an existing install picks up new
 * instructions, re-running it over a file that carries the PREVIOUS section
 * must replace that section in place — one PLUR section, the user's own
 * content before and after it untouched — not append a second copy and not
 * report "already in" while leaving the old text there.
 */

const CLI = builtCliPath(join(__dirname, '..'))

// Every test here spawns `plur init` one or more times (the equivalence test
// ten times); under load a single spawn takes seconds, so the 5s default is
// too tight for a correct run.
vi.setConfig({ testTimeout: 180_000 })
const FIXTURES = join(__dirname, 'fixtures', 'instructions-pre-v4')

/** The rule, verbatim. Every generated target must carry this text. */
const MEMORY_FOOTER_RULE =
  'End every reply with one short line: ' +
  '`Memory — recalled N · used: ENG-…, ENG-… · written: ENG-…` ' +
  '(recalled as a count; used and written as ids only, no statements), or `Memory — none`. ' +
  'Only count/list ids you actually saw this turn; never invent an id. ' +
  'Give details only if the user asks.'

const VERSION_MARKER = '<!-- plur-instructions-v4 -->'

const count = (haystack: string, needle: string) => haystack.split(needle).length - 1
const headingCount = (md: string) => (md.match(/^## PLUR Memory[ \t]*$/gm) ?? []).length
const fixture = (name: string) => readFileSync(join(FIXTURES, name), 'utf-8')
const backups = (dir: string, name: string) => readdirSync(dir).filter(f => f.startsWith(`${name}.plur-backup-`))

describe('plur init — memory footer rule in every generated instruction target', () => {
  let home: string
  let project: string

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'plur-footer-home-'))
    project = mkdtempSync(join(tmpdir(), 'plur-footer-project-'))
  })

  afterEach(() => {
    rmSync(home, { recursive: true, force: true })
    rmSync(project, { recursive: true, force: true })
  })

  function run(args: string, cwd: string): string {
    return execSync(`node ${CLI} init --no-desktop --no-codex --no-opencode ${args}`, {
      encoding: 'utf-8',
      timeout: 30000,
      env: isolatedHomeEnv(home),
      cwd,
    })
  }

  describe('CLAUDE.md', () => {
    const claudeMd = () => readFileSync(join(home, 'CLAUDE.md'), 'utf-8')

    it('a fresh install writes the rule and the current version marker', () => {
      run('--project', home)
      const md = claudeMd()
      expect(md).toContain(MEMORY_FOOTER_RULE)
      expect(md).toContain(VERSION_MARKER)
      expect(headingCount(md)).toBe(1)
    })

    it('re-running init over the previous section upgrades it in place, once', () => {
      const before = '# My project\n\nMy own rules come first.\n\n'
      const after = '\n## Deploying\n\nRun make deploy. This is mine and must survive.\n'
      // The section exactly as origin/main wrote it (no version marker), plus
      // a guardrails section whose heading merely STARTS with "## PLUR Memory".
      const guardrails = '\n## PLUR Memory Guardrails\n\nKeep this too.\n'
      writeFileSync(join(home, 'CLAUDE.md'), before + fixture('cli-claude-md-section.md') + after + guardrails)

      const out = run('--project', home)
      expect(out).toMatch(/CLAUDE\.md.*upgraded/)

      const md = claudeMd()
      expect(md).toContain(MEMORY_FOOTER_RULE)
      expect(count(md, MEMORY_FOOTER_RULE)).toBe(1)
      expect(headingCount(md)).toBe(1)
      expect(count(md, 'Do not ask permission to use these tools')).toBe(1)
      expect(md.startsWith(before)).toBe(true)
      expect(md).toContain('Run make deploy. This is mine and must survive.')
      expect(md).toContain('## PLUR Memory Guardrails\n\nKeep this too.')
      // The user's section still follows the PLUR one, in its original order.
      expect(md.indexOf('## PLUR Memory\n')).toBeLessThan(md.indexOf('## Deploying'))
    })

    it('a second run on a current file changes nothing', () => {
      run('--project', home)
      const first = claudeMd()
      const out = run('--project', home)
      expect(out).toMatch(/CLAUDE\.md.*already/)
      expect(claudeMd()).toBe(first)
    })
  })

  describe('AGENTS.md (Codex / Antigravity)', () => {
    const agentsMd = () => readFileSync(join(project, 'AGENTS.md'), 'utf-8')

    it('a fresh install writes the rule and the current version marker', () => {
      run('--project --antigravity', project)
      const md = agentsMd()
      expect(md).toContain(MEMORY_FOOTER_RULE)
      expect(md).toContain(VERSION_MARKER)
      expect(headingCount(md)).toBe(1)
    })

    it('re-running init over the previous section upgrades it in place, once', () => {
      const before = '# AGENTS.md\n\nProject notes first.\n\n'
      const after = '\n## Testing\n\nRun pnpm test. Mine.\n'
      writeFileSync(join(project, 'AGENTS.md'), before + fixture('cli-agents-md-section.md') + after)

      const out = run('--project --antigravity', project)
      expect(out).toMatch(/AGENTS\.md.*upgraded/)

      const md = agentsMd()
      expect(count(md, MEMORY_FOOTER_RULE)).toBe(1)
      expect(headingCount(md)).toBe(1)
      expect(md.startsWith(before)).toBe(true)
      expect(md).toContain('## Testing\n\nRun pnpm test. Mine.')
    })

    it('a second run on a current file changes nothing', () => {
      run('--project --antigravity', project)
      const first = agentsMd()
      run('--project --antigravity', project)
      expect(agentsMd()).toBe(first)
    })
  })

  describe('Cursor rule (.cursor/rules/plur-memory.mdc)', () => {
    const rulePath = () => join(project, '.cursor', 'rules', 'plur-memory.mdc')

    it('a fresh install writes the rule', () => {
      run('--cursor', project)
      const rule = readFileSync(rulePath(), 'utf-8')
      expect(rule).toContain(MEMORY_FOOTER_RULE)
      expect(rule).toContain(VERSION_MARKER)
      expect(rule).toContain('alwaysApply: true')
    })

    it('re-running init over the previous rule file upgrades it', () => {
      mkdirSync(join(project, '.cursor', 'rules'), { recursive: true })
      writeFileSync(rulePath(), fixture('cli-cursor-rule.mdc'))

      const out = run('--cursor', project)
      expect(out).toMatch(/rule upgraded/)
      const rule = readFileSync(rulePath(), 'utf-8')
      expect(count(rule, MEMORY_FOOTER_RULE)).toBe(1)
      expect(count(rule, 'alwaysApply: true')).toBe(1)
    })

    it('a second run on a current rule file changes nothing', () => {
      run('--cursor', project)
      const first = readFileSync(rulePath(), 'utf-8')
      const out = run('--cursor', project)
      expect(out).toMatch(/rule already present/)
      expect(readFileSync(rulePath(), 'utf-8')).toBe(first)
    })
  })
})

describe('plur init — never deletes text it did not write (#1520 audit B1, S2)', () => {
  let home: string
  let project: string
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'plur-footer-home-'))
    project = mkdtempSync(join(tmpdir(), 'plur-footer-project-'))
  })
  afterEach(() => {
    rmSync(home, { recursive: true, force: true })
    rmSync(project, { recursive: true, force: true })
  })
  const run = (args: string, cwd: string) => execSync(`node ${CLI} init --no-desktop --no-codex --no-opencode ${args}`, {
    encoding: 'utf-8', timeout: 30000, env: isolatedHomeEnv(home), cwd,
  })

  it('user text after a shipped section at end of file survives, and a backup is written', () => {
    const input = '# Mine\n\n' + fixture('cli-claude-md-section.md') + '\nNever deploy without approval.\n\n### Team rules\n\nX\n'
    writeFileSync(join(home, 'CLAUDE.md'), input)
    const out = run('--project', home)
    const md = readFileSync(join(home, 'CLAUDE.md'), 'utf-8')
    expect(md).toContain('Never deploy without approval.')
    expect(md).toContain('### Team rules\n\nX\n')
    expect(md).toContain(MEMORY_FOOTER_RULE)
    expect(headingCount(md)).toBe(1)
    const b = backups(home, 'CLAUDE.md')
    expect(b).toHaveLength(1)
    expect(readFileSync(join(home, b[0]), 'utf-8')).toBe(input)
    expect(out).toMatch(/CLAUDE\.md.*backup/)
  })

  it("this repository's own CLAUDE.md loses nothing: its hand-written section stays, the new one is added, and init says so", () => {
    const repo = fixture('repo-claude-md.md')
    writeFileSync(join(home, 'CLAUDE.md'), repo)
    const out = run('--project', home)
    const md = readFileSync(join(home, 'CLAUDE.md'), 'utf-8')
    expect(md.startsWith(repo.trimEnd())).toBe(true)
    expect(md).toContain('### Domain convention')
    expect(md).toContain(MEMORY_FOOTER_RULE)
    expect(out).toMatch(/left 1 older "## PLUR Memory" section untouched/)
    // And a second run does not add a third section.
    run('--project', home)
    expect(headingCount(readFileSync(join(home, 'CLAUDE.md'), 'utf-8'))).toBe(2)
  })

  it('a user-edited AGENTS.md section is kept as it was', () => {
    const edited = fixture('cli-agents-md-section.md').replace('### Session Workflow', 'Our own note.\n\n### Session Workflow')
    writeFileSync(join(project, 'AGENTS.md'), '# AGENTS.md\n\n' + edited)
    run('--project --antigravity', project)
    const md = readFileSync(join(project, 'AGENTS.md'), 'utf-8')
    expect(md.startsWith('# AGENTS.md\n\n' + edited.trimEnd())).toBe(true)
    expect(md).toContain(MEMORY_FOOTER_RULE)
  })

  it('a user-edited Cursor rule is left alone and backed up, with a notice', () => {
    const rulePath = join(project, '.cursor', 'rules', 'plur-memory.mdc')
    mkdirSync(join(project, '.cursor', 'rules'), { recursive: true })
    const mine = '---\ndescription: My rules\nalwaysApply: false\n---\nNever upload credentials.\n'
    writeFileSync(rulePath, mine)
    const out = run('--cursor', project)
    expect(readFileSync(rulePath, 'utf-8')).toBe(mine)
    expect(backups(join(project, '.cursor', 'rules'), 'plur-memory.mdc')).toHaveLength(1)
    expect(out).toMatch(/rule kept as you edited it/)
    // Re-audit low (c): running again does not write another copy of the same content.
    run('--cursor', project)
    run('--cursor', project)
    expect(backups(join(project, '.cursor', 'rules'), 'plur-memory.mdc')).toHaveLength(1)
    expect(readFileSync(rulePath, 'utf-8')).toBe(mine)
  })

  it('an unedited shipped Cursor rule is replaced and backed up', () => {
    const rulePath = join(project, '.cursor', 'rules', 'plur-memory.mdc')
    mkdirSync(join(project, '.cursor', 'rules'), { recursive: true })
    writeFileSync(rulePath, fixture('cli-cursor-rule.mdc'))
    run('--cursor', project)
    expect(readFileSync(rulePath, 'utf-8')).toContain(MEMORY_FOOTER_RULE)
    expect(backups(join(project, '.cursor', 'rules'), 'plur-memory.mdc')).toHaveLength(1)
  })
})

describe('every section plur init writes is in the shipped list (#1520 re-audit R3)', () => {
  // Fails when a section's text changes without `node scripts/extract-plur-section-history.mjs`
  // being re-run: the next marker bump would then treat every unedited install as user text.
  let home: string
  let project: string
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'plur-footer-r3-home-'))
    project = mkdtempSync(join(tmpdir(), 'plur-footer-r3-proj-'))
  })
  afterEach(() => {
    rmSync(home, { recursive: true, force: true })
    rmSync(project, { recursive: true, force: true })
  })

  it('CLAUDE.md, AGENTS.md and the Cursor rule', async () => {
    const env = isolatedHomeEnv(home)
    const run = (args: string, cwd: string) => execSync(`node ${CLI} init --no-desktop --no-codex --no-opencode ${args}`, { encoding: 'utf-8', timeout: 30000, env, cwd })
    run('--project', home)
    run('--project --antigravity --cursor', project)
    const { isShippedText, SHIPPED_PLUR_SECTIONS, SHIPPED_CURSOR_RULES } = await import('@plur-ai/core')
    const claude = readFileSync(join(home, 'CLAUDE.md'), 'utf-8').replace(/^# CLAUDE\.md\n\n/, '')
    const agents = readFileSync(join(project, 'AGENTS.md'), 'utf-8').replace(/^# AGENTS\.md\n\n/, '')
    const rule = readFileSync(join(project, '.cursor', 'rules', 'plur-memory.mdc'), 'utf-8')
    expect(isShippedText(claude, SHIPPED_PLUR_SECTIONS), 'CLAUDE.md section').toBe(true)
    expect(isShippedText(agents, SHIPPED_PLUR_SECTIONS), 'AGENTS.md section').toBe(true)
    expect(isShippedText(rule, SHIPPED_CURSOR_RULES), 'Cursor rule').toBe(true)
  })
})
