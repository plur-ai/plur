import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, readFileSync, writeFileSync, mkdirSync, existsSync, statSync } from 'fs'
import { join } from 'path'
import { tmpdir, platform } from 'os'
import { execSync } from 'child_process'
import { builtCliPath } from './helpers/built-cli.js'
import { isolatedHomeEnv } from './helpers/isolated-env.js'

const CLI = builtCliPath(join(__dirname, '..'))

interface Settings {
  hooks?: Record<string, Array<{ matcher?: string; hooks: Array<{ command: string; timeout?: number; async?: boolean }> }>>
  mcpServers?: Record<string, { command: string; args: string[] }>
}

describe('plur init', () => {
  let home: string

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'plur-init-test-'))
  })

  afterEach(() => {
    rmSync(home, { recursive: true, force: true })
  })

  function runInit(extra: string = ''): string {
    return execSync(`node ${CLI} init --global --no-desktop ${extra}`, {
      encoding: 'utf-8',
      timeout: 15000,
      env: isolatedHomeEnv(home),
      cwd: home,
    })
  }

  function readSettings(): Settings {
    const path = join(home, '.claude', 'settings.json')
    return JSON.parse(readFileSync(path, 'utf-8'))
  }

  /** ~/.claude.json — where Claude Code reads user-scoped MCP servers (#1561). */
  function readUserConfig(): Settings {
    return JSON.parse(readFileSync(join(home, '.claude.json'), 'utf-8'))
  }

  it('writes settings.json with hooks and plur MCP server on a fresh install', () => {
    const output = runInit()
    expect(output).toContain('PLUR installed')

    const settings = readSettings()

    // Hooks installed — now using local shim instead of npx (#178)
    expect(settings.hooks).toBeDefined()
    expect(settings.hooks?.UserPromptSubmit).toBeDefined()
    expect(settings.hooks?.UserPromptSubmit?.[0]?.hooks?.[0]?.command).toContain('hook-inject')
    expect(settings.hooks?.UserPromptSubmit?.[0]?.hooks?.[0]?.command).toContain('.plur/bin/plur-hook')

    // MCP server registered where Claude Code reads it (#1561), not in settings.json
    expect(readUserConfig().mcpServers?.plur).toBeDefined()
    expect(settings.mcpServers?.plur).toBeUndefined()
  })

  it('installs the first-prompt and rehydrate injections sync with a 20s timeout (#1313)', () => {
    runInit()
    const settings = readSettings()

    // #1313: async context is delivered only at the next safe point, so a
    // first reply with no tool calls (and every one-shot `claude -p`) had no
    // memory. Sync, bounded: hook-inject caps its own work below 20s (hybrid
    // on an 8s deadline, then BM25; a 15s watchdog).
    const injectHook = settings.hooks?.UserPromptSubmit?.[0]?.hooks?.[0]
    expect(injectHook?.command).toContain('hook-inject')
    expect(injectHook?.async).toBeUndefined()
    expect(injectHook?.timeout).toBe(20)

    // #1274: rehydration rides SessionStart(compact). PostCompact cannot
    // deliver context to the model in Claude Code, so it is not registered.
    expect(settings.hooks?.PostCompact).toBeUndefined()
    const rehydrateEntry = settings.hooks?.SessionStart?.find((e) => e.matcher === 'compact')
    const rehydrateHook = rehydrateEntry?.hooks?.[0]
    expect(rehydrateHook?.command).toContain('--rehydrate')
    expect(rehydrateHook?.async).toBeUndefined()
    expect(rehydrateHook?.timeout).toBe(20)

    // Event hooks must deliver context BEFORE the tool runs — async would
    // defeat them. Overhaul W2+4: they run the same pipeline as the main hook
    // (hybrid on a soft deadline, keyword fallback) and get its 20s timeout;
    // the hook still bounds itself inside the old 10s for installs that keep it.
    const planModeEntry = settings.hooks?.PreToolUse?.find((e) => e.matcher === 'EnterPlanMode')
    expect(planModeEntry?.hooks?.[0]?.async).toBeUndefined()
    expect(planModeEntry?.hooks?.[0]?.timeout).toBe(20)
    for (const matcher of ['Skill', 'Agent']) {
      const entry = settings.hooks?.PreToolUse?.find((e) => e.matcher === matcher && e.hooks?.[0]?.command?.includes('hook-inject'))
      expect(entry?.hooks?.[0]?.timeout, matcher).toBe(20)
    }
    expect(settings.hooks?.SubagentStart?.[0]?.hooks?.[0]?.timeout).toBe(20)
  })

  it('writes per-engram scope-selection guidance into CLAUDE.md (#296)', () => {
    runInit()
    const claudeMd = readFileSync(join(home, '.claude', 'CLAUDE.md'), 'utf-8')
    expect(claudeMd).toContain('Scope selection')
    expect(claudeMd).toMatch(/per engram/i)
    expect(claudeMd).toContain('group:<org>/<team>')
    // The key anti-pattern the issue is about: omitting scope → global → never reaches the team store.
    expect(claudeMd).toMatch(/never reaches the team store/i)
  })

  it('registers the MCP server with a platform-appropriate command', () => {
    runInit()
    const plur = readUserConfig().mcpServers?.plur
    expect(plur).toBeDefined()

    const blob = `${plur?.command} ${(plur?.args ?? []).join(' ')}`
    // Preferred outcome since the workspace-sibling resolution fix: the shim
    // installed and the entry points at it. Fallback (CLI-only installs):
    // platform-appropriate npx wrapper, PINNED — never @latest (#1069).
    if (String(plur?.command).endsWith(platform() === 'win32' ? 'plur-mcp.cmd' : 'plur-mcp')) {
      expect(blob).not.toContain('npx')
    } else if (platform() === 'win32') {
      expect(plur?.command).toBe('cmd.exe')
      expect(blob).toMatch(/npx .*@plur-ai\/mcp@\d+\.\d+\.\d+/)
    } else {
      // macOS/Linux: login shell wrapper so PATH (nvm/brew) loads under GUI launches
      expect(plur?.command).toBe('/bin/sh')
      expect(plur?.args).toContain('-lc')
      expect(blob).toMatch(/npx -y @plur-ai\/mcp@\d+\.\d+\.\d+/)
    }
    expect(blob).not.toContain('@latest')
  })

  it('is idempotent — re-running does not duplicate hooks or mcp entries', () => {
    runInit()
    const first = readSettings()
    const firstHookCount = first.hooks?.UserPromptSubmit?.length ?? 0

    runInit()
    const second = readSettings()
    const secondHookCount = second.hooks?.UserPromptSubmit?.length ?? 0

    expect(secondHookCount).toBe(firstHookCount)
    // Still exactly one plur entry (#1561: in ~/.claude.json)
    expect(Object.keys(readUserConfig().mcpServers ?? {}).filter((k) => k === 'plur')).toHaveLength(1)
  })

  it('re-running init heals an async hook-inject registration to sync (#1313)', () => {
    const settingsPath = join(home, '.claude', 'settings.json')
    mkdirSync(join(home, '.claude'), { recursive: true })
    writeFileSync(settingsPath, JSON.stringify({
      hooks: {
        UserPromptSubmit: [
          { hooks: [{ type: 'command', command: 'npx @plur-ai/cli hook-inject', timeout: 90, async: true }] },
        ],
        SessionStart: [
          { matcher: 'compact', hooks: [{ type: 'command', command: 'npx @plur-ai/cli hook-inject --rehydrate', timeout: 90, async: true }] },
        ],
      },
    }, null, 2))

    runInit()
    const settings = readSettings()
    const all = Object.values(settings.hooks ?? {}).flat().flatMap((e) => e.hooks)
    const injects = all.filter((h) => /hook-inject( --rehydrate)?$/.test(h.command))
    expect(injects).toHaveLength(2)
    for (const h of injects) {
      expect(h.async).toBeUndefined()
      expect(h.timeout).toBe(20)
    }
  })

  it('re-running init moves a PostCompact rehydrate hook to SessionStart(compact) (#1274)', () => {
    const settingsPath = join(home, '.claude', 'settings.json')
    mkdirSync(join(home, '.claude'), { recursive: true })
    writeFileSync(settingsPath, JSON.stringify({
      hooks: {
        PostCompact: [
          { matcher: 'auto|manual', hooks: [{ type: 'command', command: 'npx @plur-ai/cli hook-inject --rehydrate', timeout: 90, async: true }] },
        ],
      },
    }, null, 2))

    runInit()
    const settings = readSettings()
    expect(settings.hooks?.PostCompact).toBeUndefined()
    const compact = settings.hooks?.SessionStart?.filter((e) => e.matcher === 'compact') ?? []
    expect(compact).toHaveLength(1)
    expect(compact[0].hooks[0].command).toContain('hook-inject --rehydrate')
  })

  it('upgrade path: hooks-only install gets MCP added without re-adding hooks', () => {
    // Simulate an old (pre-0.8.1) install: hooks present, MCP missing
    const settingsPath = join(home, '.claude', 'settings.json')
    mkdirSync(join(home, '.claude'), { recursive: true })
    writeFileSync(
      settingsPath,
      JSON.stringify(
        {
          hooks: {
            UserPromptSubmit: [
              { hooks: [{ type: 'command', command: 'npx @plur-ai/cli hook-inject', timeout: 15 }] },
            ],
          },
        },
        null,
        2,
      ),
    )

    runInit()
    const settings = readSettings()

    // Hooks not duplicated — still exactly one entry under UserPromptSubmit
    expect(settings.hooks?.UserPromptSubmit?.length).toBe(1)
    // MCP server now registered (#1561: in ~/.claude.json)
    expect(readUserConfig().mcpServers?.plur).toBeDefined()
  })

  it('preserves unrelated existing settings keys', () => {
    const settingsPath = join(home, '.claude', 'settings.json')
    mkdirSync(join(home, '.claude'), { recursive: true })
    writeFileSync(
      settingsPath,
      JSON.stringify(
        {
          model: 'opus',
          mcpServers: { datacore: { command: 'node', args: ['/path/to/datacore.js'] } },
        },
        null,
        2,
      ),
    )

    runInit()
    const raw = JSON.parse(readFileSync(settingsPath, 'utf-8'))

    expect(raw.model).toBe('opus')
    expect(raw.mcpServers.datacore).toBeDefined()
    // #1561: plur's server goes to ~/.claude.json; settings.json keeps the user's own.
    expect(raw.mcpServers.plur).toBeUndefined()
    expect(readUserConfig().mcpServers?.plur).toBeDefined()
    expect(raw.hooks).toBeDefined()
  })

  it('skips Claude Desktop registration when --no-desktop is passed', () => {
    runInit()
    // The desktop config path is platform-specific, but with HOME overridden
    // it would land under home/. Just assert no desktop file was created.
    const desktopOnDarwin = join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json')
    const desktopOnLinux = join(home, '.config', 'Claude', 'claude_desktop_config.json')
    expect(existsSync(desktopOnDarwin)).toBe(false)
    expect(existsSync(desktopOnLinux)).toBe(false)
  })

  it('--project installs enforcement hooks globally and injection hooks at project (issue #95)', () => {
    const project = mkdtempSync(join(tmpdir(), 'plur-init-project-'))
    try {
      execSync(`node ${CLI} init --project --no-desktop`, {
        encoding: 'utf-8',
        timeout: 15000,
        env: isolatedHomeEnv(home),
        cwd: project,
      })

      const globalSettings: Settings = JSON.parse(
        readFileSync(join(home, '.claude', 'settings.json'), 'utf-8'),
      )
      const projectSettings: Settings = JSON.parse(
        readFileSync(join(project, '.claude', 'settings.json'), 'utf-8'),
      )

      // Enforcement hooks (SessionStart, SessionEnd, session-guard PreToolUse, session-mark PostToolUse) live globally
      expect(globalSettings.hooks?.SessionStart).toBeDefined()
      const globalGuard = globalSettings.hooks?.PreToolUse?.find((h) =>
        h.hooks.some((c) => c.command.includes('hook-session-guard')),
      )
      expect(globalGuard).toBeDefined()

      // SessionEnd hook auto-closes the memory lifecycle (#217)
      const globalSessionEnd = globalSettings.hooks?.SessionEnd?.find((h) =>
        h.hooks.some((c) => c.command.includes('hook-session-end')),
      )
      expect(globalSessionEnd).toBeDefined()
      // ...and is NOT duplicated at project scope
      expect(projectSettings.hooks?.SessionEnd).toBeUndefined()
      const globalMark = globalSettings.hooks?.PostToolUse?.find((h) =>
        h.hooks.some((c) => c.command.includes('hook-session-mark')),
      )
      expect(globalMark).toBeDefined()

      // Injection hooks (UserPromptSubmit etc.) live at project, NOT globally
      expect(projectSettings.hooks?.UserPromptSubmit).toBeDefined()
      expect(globalSettings.hooks?.UserPromptSubmit).toBeUndefined()

      // Enforcement hooks NOT duplicated at project. The only project
      // SessionStart entry is the injection rehydrate (matcher "compact", #1274).
      const projectSessionStart = projectSettings.hooks?.SessionStart ?? []
      expect(projectSessionStart.some((h) => h.hooks.some((c) => c.command.includes('hook-session-remind')))).toBe(false)
      expect(projectSessionStart.map((h) => h.matcher)).toEqual(['compact'])

      // MCP server registered at project (the path that does work in this project)
      expect(projectSettings.mcpServers?.plur).toBeDefined()
    } finally {
      rmSync(project, { recursive: true, force: true })
    }
  })

  // ── Local hook binary tests (#178) ──────────────────────────────────────

  it('creates ~/.plur/bin/plur-hook shim on init', () => {
    runInit()
    const shim = join(home, '.plur', 'bin', platform() === 'win32' ? 'plur-hook.cmd' : 'plur-hook')
    expect(existsSync(shim)).toBe(true)

    const content = readFileSync(shim, 'utf-8')
    expect(content).not.toContain('npx')
    expect(content).toContain('index.js')

    if (platform() !== 'win32') {
      expect(content).toContain('#!/bin/sh')
      expect(content).toContain('exec')
      // Shim should be executable
      const stat = statSync(shim)
      expect(stat.mode & 0o111).toBeGreaterThan(0)
    }
  })

  it('hooks use local shim path instead of npx (#178)', () => {
    runInit()
    const settings = readSettings()

    const hookCommands: string[] = []
    for (const entries of Object.values(settings.hooks ?? {})) {
      for (const entry of entries) {
        for (const h of entry.hooks) {
          hookCommands.push(h.command)
        }
      }
    }

    // No hook should reference npx
    for (const cmd of hookCommands) {
      expect(cmd).not.toContain('npx')
    }

    // All plur hooks should reference the local shim
    const plurCommands = hookCommands.filter((c) => c.includes('plur-hook') || c.includes('@plur-ai/cli'))
    expect(plurCommands.length).toBeGreaterThan(0)
    for (const cmd of plurCommands) {
      expect(cmd).toContain('.plur/bin/plur-hook')
    }
  })

  it('migration: re-init replaces npx hooks with local shim hooks (#178)', () => {
    // Simulate old npx-style hooks
    const settingsPath = join(home, '.claude', 'settings.json')
    mkdirSync(join(home, '.claude'), { recursive: true })
    writeFileSync(
      settingsPath,
      JSON.stringify({
        hooks: {
          UserPromptSubmit: [
            { hooks: [{ type: 'command', command: 'npx @plur-ai/cli hook-inject', timeout: 15 }] },
          ],
          PreToolUse: [
            { matcher: '*', hooks: [{ type: 'command', command: 'npx @plur-ai/cli hook-session-guard', timeout: 3 }] },
          ],
        },
        mcpServers: {
          plur: { command: '/bin/sh', args: ['-lc', 'exec npx -y @plur-ai/mcp@latest'] },
        },
      }, null, 2),
    )

    runInit()
    const settings = readSettings()

    // Old npx hooks should be replaced
    const hookCommands: string[] = []
    for (const entries of Object.values(settings.hooks ?? {})) {
      for (const entry of entries) {
        for (const h of entry.hooks) hookCommands.push(h.command)
      }
    }

    for (const cmd of hookCommands) {
      expect(cmd).not.toContain('npx @plur-ai/cli')
    }
    expect(hookCommands.some((c) => c.includes('.plur/bin/plur-hook'))).toBe(true)
  })

  it('creates plur-hook.meta.json with entrypoint info (#178)', () => {
    runInit()
    const metaPath = join(home, '.plur', 'bin', 'plur-hook.meta.json')
    expect(existsSync(metaPath)).toBe(true)

    const meta = JSON.parse(readFileSync(metaPath, 'utf-8'))
    expect(meta.entrypoint).toBeDefined()
    expect(meta.entrypoint).toContain('index.js')
    expect(meta.node).toBeDefined()
    expect(meta.installed).toBeDefined()
  })

  // ─── #234: MCP shim — mirror of #178 fix for MCP server launch ──────────
  // In the monorepo test env, packages/mcp/dist exists as a workspace sibling,
  // so resolveMcpEntrypoint() should find it. The walk also checks adjacent
  // node_modules layouts that npm uses post `npm install -g @plur-ai/mcp`.

  it('creates ~/.plur/bin/plur-mcp shim on init when @plur-ai/mcp is available (#234)', () => {
    runInit()
    const shim = join(home, '.plur', 'bin', platform() === 'win32' ? 'plur-mcp.cmd' : 'plur-mcp')

    if (!existsSync(shim)) {
      // Acceptable for CLI-only environments — the shim install gracefully
      // skips if @plur-ai/mcp is not discoverable. Doctor will warn.
      console.warn('plur-mcp shim not created — @plur-ai/mcp not discoverable from this test env')
      return
    }

    const content = readFileSync(shim, 'utf-8')
    expect(content).not.toContain('npx')
    expect(content).toContain('index.js')
    // node_modules layout (@plur-ai/mcp/dist) or monorepo workspace layout
    // (packages/mcp/dist) — both are the real package, verified by name.
    expect(content).toMatch(/mcp[\\/]dist[\\/]index\.js/)

    if (platform() !== 'win32') {
      expect(content).toContain('#!/bin/sh')
      const stat = statSync(shim)
      expect(stat.mode & 0o111).toBeGreaterThan(0)
    }
  })

  it('MCP server entry uses local shim instead of npx (#234)', () => {
    runInit()
    const plurMcp = readUserConfig().mcpServers?.plur
    expect(plurMcp).toBeDefined()

    const shimPath = join(home, '.plur', 'bin', platform() === 'win32' ? 'plur-mcp.cmd' : 'plur-mcp')
    if (!existsSync(shimPath)) {
      // No shim → entry falls back to npx (valid for CLI-only installs)
      const blob = plurMcp!.command + ' ' + (plurMcp!.args ?? []).join(' ')
      expect(blob).toMatch(/npx/)
      return
    }

    // Shim present → entry must point at it, no npx anywhere
    expect(plurMcp!.command).toBe(shimPath)
    expect(plurMcp!.command).not.toContain('npx')
    expect((plurMcp!.args ?? []).join(' ')).not.toContain('npx')
  })

  it('migration: re-init replaces npx-based MCP entry with local shim (#234)', () => {
    const settingsPath = join(home, '.claude', 'settings.json')
    mkdirSync(join(home, '.claude'), { recursive: true })
    writeFileSync(
      settingsPath,
      JSON.stringify({
        mcpServers: {
          plur: { command: '/bin/sh', args: ['-lc', 'exec npx -y @plur-ai/mcp@latest'] },
        },
      }, null, 2),
    )

    runInit()
    // #1561: the old settings.json entry is moved to ~/.claude.json, then healed.
    expect(readSettings().mcpServers?.plur).toBeUndefined()
    const plurMcp = readUserConfig().mcpServers?.plur
    expect(plurMcp).toBeDefined()

    const shimPath = join(home, '.plur', 'bin', platform() === 'win32' ? 'plur-mcp.cmd' : 'plur-mcp')
    if (existsSync(shimPath)) {
      expect(plurMcp!.command).toBe(shimPath)
      expect((plurMcp!.args ?? []).join(' ')).not.toContain('npx')
    } else {
      // Acceptable: kept on npx if MCP not discoverable
      console.warn('plur-mcp shim unavailable — MCP entry kept on npx')
    }
  })

  it('creates plur-mcp.meta.json when MCP shim is installed (#234)', () => {
    runInit()
    const metaPath = join(home, '.plur', 'bin', 'plur-mcp.meta.json')
    if (!existsSync(metaPath)) return

    const meta = JSON.parse(readFileSync(metaPath, 'utf-8'))
    expect(meta.entrypoint).toBeDefined()
    expect(meta.entrypoint).toMatch(/mcp[\\/]dist[\\/]index\.js/) // node_modules or workspace layout
    expect(meta.node).toBeDefined()
    expect(meta.installed).toBeDefined()
  })
})
