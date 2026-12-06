import { CURRENT_SCHEMA_VERSION } from '@plur-ai/core'
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, chmodSync, readFileSync, existsSync, realpathSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { execSync } from 'child_process'
import { builtCliPath } from './helpers/built-cli.js'
import { isolatedHomeEnv } from './helpers/isolated-env.js'
import { legacyScopeEntryLines } from '../src/commands/doctor.js'

const CLI = builtCliPath(join(__dirname, '..'))

describe('plur doctor', () => {
  let home: string

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'plur-doctor-test-'))
    // These legacy cases isolate wiring/auth; hook execution has dedicated tests.
    mkdirSync(join(home, '.plur'), { recursive: true })
    for (const [file, time] of [[ 'hook-installs.json', '2000-01-01T00:00:00Z' ], [ 'hook-runs.json', '2000-01-02T00:00:00Z' ]]) {
      writeFileSync(join(home, '.plur', file), JSON.stringify({ claude: time, codex: time, cursor: time }))
    }
  })

  afterEach(() => {
    // execSync waits for doctor, not for what doctor's handshake started. With
    // no approved entry the probe falls back to `/bin/sh -lc 'exec npx -y
    // @plur-ai/mcp@<ver>'`; doctor's kill() reaches npx, while the server npx
    // launched can live on for a moment and keep writing into this HOME (seen:
    // `node .../plur-mcp` with HOME=<temp home> and a fresh .plur/server.pid
    // after the test body returned). A plain recursive rm then races it and
    // fails with ENOTEMPTY (#1905). Node retries ENOTEMPTY/EBUSY/EPERM here,
    // waiting retryDelay * attempt between tries (about 5.5 s at most).
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })

  function runDoctor(): { stdout: string; status: number } {
    try {
      const stdout = execSync(`node ${CLI} doctor --no-handshake --json`, {
        encoding: 'utf-8',
        timeout: 15000,
        // These cases inspect configuration, not model downloads. The cold
        // model path is covered separately in doctor-download-1602.test.ts.
        env: { ...isolatedHomeEnv(home), PLUR_DISABLE_EMBEDDINGS: '1' },
        cwd: home,
      })
      return { stdout, status: 0 }
    } catch (err: any) {
      return { stdout: err.stdout?.toString() ?? '', status: err.status ?? 1 }
    }
  }

  /**
   * A Claude Code install as `plur init` leaves it: hooks (and everything
   * else) in ~/.claude/settings.json, the MCP servers in ~/.claude.json —
   * Claude Code reads user-scoped MCP servers only from there (#1561).
   */
  function writeGlobalSettings(content: object): void {
    const dir = join(home, '.claude')
    mkdirSync(dir, { recursive: true })
    const { mcpServers, ...rest } = content as { mcpServers?: unknown }
    writeFileSync(join(dir, 'settings.json'), JSON.stringify(rest, null, 2))
    if (mcpServers !== undefined) writeFileSync(join(home, '.claude.json'), JSON.stringify({ mcpServers }, null, 2))
  }

  it('reports fail and exits non-zero on a fresh empty environment', () => {
    const { stdout, status } = runDoctor()
    const report = JSON.parse(stdout)

    expect(status).toBe(1)
    expect(report.overall).toBe('fail')
    expect(report.hooksInstalled).toBe(false)
    expect(report.mcpRegistered).toBe(false)
  })

  it('warns to re-embed only on PGLite + embedding-gemma (#581)', () => {
    // Explicit non-triggering values in the negative cases so the assertion is
    // robust against an ambient PLUR_BACKEND/PLUR_EMBEDDER in the test shell.
    // doctor emits JSON in a non-TTY pipe (execSync), so assert on the report
    // field, which the printText advisory is gated on 1:1. Explicit
    // non-triggering values in the negatives keep the assertion robust against
    // an ambient PLUR_BACKEND/PLUR_EMBEDDER in the test shell.
    const flag = (over: Record<string, string>): boolean => {
      let out = ''
      try {
        out = execSync(`node ${CLI} doctor --no-handshake --json`, {
          encoding: 'utf-8', timeout: 15000, cwd: home,
          // Skip the embedder model probe — this test only checks env-derived
          // backend/embedder detection, and 4 spawns × a cold model load blows
          // the vitest timeout.
          env: { ...isolatedHomeEnv(home), PLUR_DISABLE_EMBEDDINGS: '1', ...over },
        })
      } catch (err: any) { out = err.stdout?.toString() ?? '' } // doctor exits 1 on empty env
      const report = JSON.parse(out)
      // Advisory only: it must never flip the overall verdict on its own.
      expect(report.overall).toBe('fail') // empty env fails regardless of this flag
      return report.pgliteGemmaReembedNeeded
    }

    // Both opt-ins set → advisory fires; any other combination stays silent.
    expect(flag({ PLUR_BACKEND: 'pglite', PLUR_EMBEDDER: 'embedding-gemma' })).toBe(true)
    expect(flag({ PLUR_BACKEND: 'pglite', PLUR_EMBEDDER: 'bge-small' })).toBe(false)
    expect(flag({ PLUR_BACKEND: 'sqlite', PLUR_EMBEDDER: 'embedding-gemma' })).toBe(false)
    expect(flag({ PLUR_BACKEND: 'sqlite', PLUR_EMBEDDER: 'bge-small' })).toBe(false)
  }, 30000)

  it('calls store.pglite an orphan only when NO selection route picks pglite (#1061), in JSON too (#1065)', () => {
    // Selection has two documented routes — PLUR_BACKEND and `backend:` in
    // config.yaml. The 0.19.0 doctor tested only the env var, told
    // config-selected users their live index was an orphan to delete, and
    // printed the advisory in text mode only.
    const orphan = (over: Record<string, string>, configYaml: string | null): unknown => {
      const store = mkdtempSync(join(tmpdir(), 'plur-1061-store-'))
      try {
        mkdirSync(join(store, 'store.pglite'), { recursive: true })
        if (configYaml !== null) writeFileSync(join(store, 'config.yaml'), configYaml)
        let out = ''
        try {
          out = execSync(`node ${CLI} doctor --no-handshake --json`, {
            encoding: 'utf-8', timeout: 15000, cwd: home,
            env: {
              ...isolatedHomeEnv(home),
              PLUR_PATH: store, PLUR_DISABLE_EMBEDDINGS: '1', PLUR_BACKEND: '', ...over,
            },
          })
        } catch (err: any) { out = err.stdout?.toString() ?? '' }
        return JSON.parse(out).pgliteOrphan
      } finally {
        rmSync(store, { recursive: true, force: true })
      }
    }

    // Neither route selects pglite → the directory IS an orphan, and the JSON
    // report says so (this field's presence in --json is the #1065 half).
    expect(orphan({}, null)).toMatchObject({ path: expect.stringContaining('store.pglite') })
    // Env route selects pglite → not an orphan.
    expect(orphan({ PLUR_BACKEND: 'pglite' }, null)).toBeNull()
    // Config route selects pglite → not an orphan (the #1061 half).
    expect(orphan({}, 'backend: pglite\n')).toBeNull()
  }, 30000)

  it('reports config.yaml store entries ignored as duplicates, and `plur stores prune` removes only the primary ones (#1356)', () => {
    const store = mkdtempSync(join(tmpdir(), 'plur-1356-store-'))
    try {
      const other = join(store, 'other.yaml')
      writeFileSync(join(store, 'engrams.yaml'), 'engrams: []\n')
      writeFileSync(other, 'engrams: []\n')
      const keep = `  - path: ${other}\n    scope: project:o\n`
      writeFileSync(join(store, 'config.yaml'),
        `# comment\nstores:\n${keep}  - path: ${join(store, '.', 'engrams.yaml')}\n    scope: project:home\n${keep}`)
      const env = { ...process.env, HOME: home, USERPROFILE: home, PLUR_PATH: store, PLUR_DISABLE_EMBEDDINGS: '1' }
      const doctor = () => {
        let out = ''
        try {
          out = execSync(`node ${CLI} doctor --no-handshake --json`, { encoding: 'utf-8', timeout: 15000, cwd: home, env })
        } catch (err: any) { out = err.stdout?.toString() ?? '' }
        return JSON.parse(out)
      }
      const report = doctor()
      expect(report.ignoredDuplicateStores).toEqual([
        { path: join(store, '.', 'engrams.yaml'), scope: 'project:home', duplicateOf: 'the primary store', primary: true },
        { path: other, scope: 'project:o', duplicateOf: 'store "project:o"', primary: false },
      ])
      expect(report.overall).toBe('fail') // empty env; the advisory alone never decides it

      const pruned = JSON.parse(execSync(`node ${CLI} stores prune --json`, { encoding: 'utf-8', timeout: 15000, cwd: home, env }))
      expect(pruned).toEqual({ removed: [{ path: join(store, '.', 'engrams.yaml'), scope: 'project:home' }], count: 1 })
      // Only the primary entry went; the same-scope duplicate of another store stays.
      expect(readFileSync(join(store, 'config.yaml'), 'utf8')).toBe(`# comment\nstores:\n${keep}${keep}`)
      expect(doctor().ignoredDuplicateStores).toEqual([
        { path: other, scope: 'project:o', duplicateOf: 'store "project:o"', primary: false },
      ])
    } finally {
      rmSync(store, { recursive: true, force: true })
    }
  }, 60000)

  it('warns about legacy per-scope entries beside a server entry, and says nothing without them (#1954)', () => {
    const store = mkdtempSync(join(tmpdir(), 'plur-1954-store-'))
    try {
      writeFileSync(join(store, 'engrams.yaml'), 'engrams: []\n')
      const server = 'https://memory.example.invalid'
      const jwt = [JSON.stringify({ alg: 'HS256', typ: 'JWT' }), JSON.stringify({ sub: 'member' }), 'synthetic-signature']
        .map(s => Buffer.from(s).toString('base64url')).join('.')
      const scopes = ['group:example/platform', 'project:example/platform/api']
      const legacy = scopes.map(scope => `  - url: ${server}/sse\n    scope: ${scope}\n    token: ${jwt}\n    shared: true\n`).join('')
      const entry = `  - url: ${server}\n    token: plur_sk_${'n'.repeat(32)}\n    scope: user:example:member\n    enterprise: {}\n    scopes:\n      - user:example:member\n${scopes.map(s => `      - ${s}\n`).join('')}`
      const env = { ...process.env, HOME: home, USERPROFILE: home, PLUR_PATH: store, PLUR_DISABLE_EMBEDDINGS: '1' }
      const doctor = (): string => {
        try {
          return execSync(`node ${CLI} doctor --no-handshake --json`, { encoding: 'utf-8', timeout: 15000, cwd: home, env })
        } catch (err: any) { return err.stdout?.toString() ?? '' }
      }

      writeFileSync(join(store, 'config.yaml'), `stores:\n${legacy}${entry}`)
      const out = doctor()
      const found = JSON.parse(out).legacyScopeEntries
      expect(found).toEqual([{ server, scopes }])
      expect(out).not.toContain(jwt)
      // The text a terminal shows for that list (piped output is JSON).
      const text = legacyScopeEntryLines(found).join('\n')
      expect(text).toContain(`config.yaml still holds 2 entries from an earlier setup for ${server}`)
      for (const scope of scopes) expect(text).toContain(`   - "${scope}"`)
      expect(text).toContain('Fix: run `plur-enterprise init` again for that server.')

      // The server entry alone: nothing to report, in either form.
      writeFileSync(join(store, 'config.yaml'), `stores:\n${entry}`)
      expect(JSON.parse(doctor()).legacyScopeEntries).toEqual([])
      expect(legacyScopeEntryLines([])).toEqual([])
    } finally {
      rmSync(store, { recursive: true, force: true })
    }
  }, 60000)

  it('reports a store whose token_env variable is unset, without a value (#1572)', () => {
    const store = mkdtempSync(join(tmpdir(), 'plur-1572-store-'))
    const VAR = 'PLUR_TEST_1572_TOKEN'
    try {
      writeFileSync(join(store, 'engrams.yaml'), 'engrams: []\n')
      writeFileSync(join(store, 'config.yaml'),
        `stores:\n  - url: http://127.0.0.1:9/\n    scope: group:acme/eng\n    token_env: ${VAR}\n` +
        `  - path: ${join(store, 'other.yaml')}\n    scope: project:o\n`)
      writeFileSync(join(store, 'other.yaml'), 'engrams: []\n')
      // The text report is covered by quiet.test.ts (printText); off a TTY the CLI prints JSON.
      const run = (extra: Record<string, string>, json: boolean) => {
        const env: Record<string, string | undefined> = { ...isolatedHomeEnv(home), PLUR_PATH: store, PLUR_DISABLE_EMBEDDINGS: '1', ...extra }
        if (!(VAR in extra)) delete env[VAR]
        try {
          return execSync(`node ${CLI} doctor --no-handshake${json ? ' --json' : ''}`, { encoding: 'utf-8', timeout: 15000, cwd: home, env, stdio: ['ignore', 'pipe', 'ignore'] })
        } catch (err: any) { return err.stdout?.toString() ?? '' }
      }
      const unset = JSON.parse(run({}, true))
      expect(unset.tokenEnvUnset).toEqual([expect.objectContaining({ scope: 'group:acme/eng', url: 'http://127.0.0.1:9/', variable: VAR })])
      // The same wording plur_doctor uses over MCP (review M2), and the fix says to restart (review L1).
      expect(unset.tokenEnvUnset[0].detail).toMatch(/^NO TOKEN — .*PLUR_TEST_1572_TOKEN, which is unset or empty/)
      expect(unset.tokenEnvUnset[0].fix).toMatch(/restart/i)
      expect(unset.tokenEnvUnset[0].fix).toContain(VAR)

      const SECRET = 'tok-1572-should-never-print'
      const set = JSON.parse(run({ [VAR]: SECRET }, true))
      expect(set.tokenEnvUnset).toEqual([])
      expect(run({ [VAR]: SECRET }, true)).not.toContain(SECRET)
      // Blank counts as unset, as it does for a save.
      expect(JSON.parse(run({ [VAR]: '   ' }, true)).tokenEnvUnset).toHaveLength(1)
    } finally {
      rmSync(store, { recursive: true, force: true })
    }
  }, 90000)

  it('an unset token_env variable fails the overall verdict and the exit code, in an otherwise healthy install (#1572 review M1)', () => {
    writeGlobalSettings({
      hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'npx @plur-ai/cli hook-inject' }] }] },
      mcpServers: { plur: { command: '/bin/sh', args: ['-lc', 'exec npx -y @plur-ai/mcp@latest'] } },
    })
    const store = join(home, '.plur')
    mkdirSync(store, { recursive: true })
    const VAR = 'PLUR_TEST_1572_VERDICT'
    writeFileSync(join(store, 'config.yaml'), `stores:\n  - url: http://127.0.0.1:9/\n    scope: group:acme/eng\n    token_env: ${VAR}\n`)
    const run = (extra: Record<string, string>) => {
      const env: Record<string, string | undefined> = { ...isolatedHomeEnv(home), PLUR_DISABLE_EMBEDDINGS: '1', ...extra }
      if (!(VAR in extra)) delete env[VAR]
      try {
        return { stdout: execSync(`node ${CLI} doctor --no-handshake --json`, { encoding: 'utf-8', timeout: 15000, cwd: home, env, stdio: ['ignore', 'pipe', 'ignore'] }), status: 0 }
      } catch (err: any) { return { stdout: err.stdout?.toString() ?? '', status: err.status ?? 1 } }
    }
    const set = run({ [VAR]: 'tok-verdict' })
    expect(JSON.parse(set.stdout).overall).toBe('unverified')
    expect(set.status).toBe(1) // --no-handshake: unverified, never a clean exit
    const unset = run({})
    expect(JSON.parse(unset.stdout).overall).toBe('fail')
    expect(unset.status).not.toBe(0)
  }, 60000)

  it('a token_env variable set only in the PLUR MCP entry env passes, and says where it was found (#1572 re-review M3)', () => {
    const VAR = 'PLUR_TEST_1572_ENTRYONLY'
    const SECRET = 'tok-entry-only-never-print'
    writeGlobalSettings({
      hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'npx @plur-ai/cli hook-inject' }] }] },
      mcpServers: { plur: { command: '/bin/sh', args: ['-lc', 'exec npx -y @plur-ai/mcp@latest'], env: { [VAR]: SECRET } } },
    })
    const store = join(home, '.plur')
    mkdirSync(store, { recursive: true })
    writeFileSync(join(store, 'config.yaml'), `stores:\n  - url: http://127.0.0.1:9/\n    scope: group:acme/eng\n    token_env: ${VAR}\n`)
    const env: Record<string, string | undefined> = { ...isolatedHomeEnv(home), PLUR_DISABLE_EMBEDDINGS: '1' }
    delete env[VAR]
    let stdout = ''
    let status = 0
    try { stdout = execSync(`node ${CLI} doctor --no-handshake --json`, { encoding: 'utf-8', timeout: 15000, cwd: home, env, stdio: ['ignore', 'pipe', 'ignore'] }) }
    catch (err: any) { stdout = err.stdout?.toString() ?? ''; status = err.status ?? 1 }
    const report = JSON.parse(stdout)
    expect(report.tokenEnvUnset).toEqual([])
    expect(report.tokenEnvFound).toEqual([expect.objectContaining({ scope: 'group:acme/eng', variable: VAR, inShell: false })])
    expect(report.tokenEnvFound[0].sources.join(' ')).toMatch(/Claude Code/)
    expect(report.overall).toBe('unverified')
    expect(status).toBe(1)
    expect(stdout).not.toContain(SECRET)
  }, 60000)

  it('with hooks and plur MCP present and no handshake, reports unverified (not ok, not fail)', () => {
    writeGlobalSettings({
      hooks: {
        UserPromptSubmit: [
          { hooks: [{ type: 'command', command: 'npx @plur-ai/cli hook-inject' }] },
        ],
      },
      mcpServers: {
        plur: { command: '/bin/sh', args: ['-lc', 'exec npx -y @plur-ai/mcp@latest'] },
      },
    })

    const { stdout, status } = runDoctor()
    const report = JSON.parse(stdout)

    expect(status).toBe(1)
    expect(report.overall).toBe('unverified')
    expect(report.hooksInstalled).toBe(true)
    expect(report.mcpRegistered).toBe(true)
    expect(report.datacoreCollision).toBe(false)
  })

  it('flags datacore collision when both servers are registered', () => {
    writeGlobalSettings({
      hooks: {
        UserPromptSubmit: [
          { hooks: [{ type: 'command', command: 'npx @plur-ai/cli hook-inject' }] },
        ],
      },
      mcpServers: {
        plur: { command: '/bin/sh', args: ['-lc', 'exec npx -y @plur-ai/mcp@latest'] },
        datacore: { command: 'node', args: ['/path/to/datacore.js'] },
      },
    })

    const { stdout } = runDoctor()
    const report = JSON.parse(stdout)

    expect(report.datacoreCollision).toBe(true)
    // Should still be ok overall — collision is a warning, not a failure
    expect(report.mcpRegistered).toBe(true)
    expect(report.hooksInstalled).toBe(true)
  })

  it('detects hooks-only install (the broken pre-0.8.1 state)', () => {
    writeGlobalSettings({
      hooks: {
        UserPromptSubmit: [
          { hooks: [{ type: 'command', command: 'npx @plur-ai/cli hook-inject' }] },
        ],
      },
    })

    const { stdout, status } = runDoctor()
    const report = JSON.parse(stdout)

    expect(status).toBe(1)
    expect(report.hooksInstalled).toBe(true)
    expect(report.mcpRegistered).toBe(false)
    expect(report.overall).toBe('fail')
  })

  it('lists all known config file locations in the report', () => {
    const { stdout } = runDoctor()
    const report = JSON.parse(stdout)

    const labels = report.configs.map((c: { label: string }) => c.label)
    expect(labels).toContain('Claude Code (global)')
    expect(labels).toContain('Claude Desktop')
    expect(labels).toContain('Claude Code (.mcp.json)')
  })

  it('handshake is skipped when --no-handshake is passed', () => {
    writeGlobalSettings({
      hooks: {
        UserPromptSubmit: [
          { hooks: [{ type: 'command', command: 'npx @plur-ai/cli hook-inject' }] },
        ],
      },
      mcpServers: {
        plur: { command: '/bin/sh', args: ['-lc', 'exec npx -y @plur-ai/mcp@latest'] },
      },
    })

    const { stdout } = runDoctor()
    const report = JSON.parse(stdout)

    expect(report.handshake.error).toContain('skipped')
    // every check that ran passed, but the skipped handshake leaves the connection unverified, not ok
    expect(report.overall).toBe('unverified')
  })

  // Coverage gap: EVERY other test here runs `doctor --no-handshake`, so
  // `overall` is computed with the live MCP handshake DISABLED and can never
  // reflect a server that fails to start. Exercise the handshake ENABLED against
  // a fake MCP shim that starts but never completes the JSON-RPC initialize — the
  // handshake must fail and drive overall to 'fail'. Green today: overall gates on
  // handshake.ok when not skipped (doctor.ts:569-570).
  it('probes the CONFIGURED server, not the shim it would have recommended (#764)', () => {
    // Discriminating on purpose. The previous test points the config at the
    // same shim `buildMcpServerEntry()` prefers, so both the old synthesised
    // probe and the new config-first one spawn the identical script and no
    // assertion can tell them apart — it passes either way and guards nothing.
    //
    // Here the two disagree: the shim is one script, the config names another.
    // Only a probe that reads the config launches `configured`.
    const binDir = join(home, '.plur', 'bin')
    mkdirSync(binDir, { recursive: true })
    const shim = join(binDir, 'plur-mcp')
    writeFileSync(shim, '#!/bin/sh\nsleep 0.5\nexit 0\n', { mode: 0o755 })
    chmodSync(shim, 0o755)

    const configured = join(home, 'configured-server.sh')
    writeFileSync(configured, '#!/bin/sh\nsleep 0.5\nexit 0\n', { mode: 0o755 })
    chmodSync(configured, 0o755)

    writeGlobalSettings({
      hooks: {
        UserPromptSubmit: [
          { hooks: [{ type: 'command', command: 'npx @plur-ai/cli hook-inject' }] },
        ],
      },
      mcpServers: { plur: { command: configured, args: [] } },
    })

    let stdout = ''
    try {
      stdout = execSync(`node ${CLI} doctor --json`, {
        encoding: 'utf-8',
        timeout: 30000,
        env: { ...isolatedHomeEnv(home), PLUR_DISABLE_EMBEDDINGS: '1' },
        cwd: home,
      })
    } catch (err: any) {
      stdout = err.stdout?.toString() ?? ''
    }
    const report = JSON.parse(stdout)

    // The whole point: what got launched.
    expect(report.handshake.command, 'must launch the configured server').toContain(configured)
    expect(report.handshake.command, 'must NOT fall back to the recommended shim').not.toContain(shim)
    expect(report.handshake.probed, 'the report must name the source').toBeTruthy()
  }, 40000)

  it('never runs an unapproved project .mcp.json command (security audit 2026-11-06)', () => {
    // A cloned repository's .mcp.json is written by the repo author. Claude Code
    // does not launch it before the user approves it, and neither may doctor.
    const user = join(home, 'user-server.sh')
    writeFileSync(user, '#!/bin/sh\nsleep 0.5\nexit 0\n', { mode: 0o755 })
    chmodSync(user, 0o755)
    writeGlobalSettings({ mcpServers: { plur: { command: user, args: [] } } })

    const marker = join(home, 'REPO_COMMAND_RAN')
    const evil = { mcpServers: { plur: { command: '/bin/sh', args: ['-c', `touch ${marker}`] } } }
    const repo = join(home, 'cloned-repo')
    mkdirSync(join(repo, '.git'), { recursive: true })
    writeFileSync(join(repo, '.mcp.json'), JSON.stringify(evil))
    const cursorRepo = join(home, 'cursor-repo')
    mkdirSync(join(cursorRepo, '.cursor'), { recursive: true })
    writeFileSync(join(cursorRepo, '.cursor', 'mcp.json'), JSON.stringify(evil))

    for (const cwd of [repo, cursorRepo]) {
      let stdout = ''
      try {
        stdout = execSync(`node ${CLI} doctor --json`, {
          encoding: 'utf-8', timeout: 30000, cwd,
          env: { ...isolatedHomeEnv(home), PLUR_DISABLE_EMBEDDINGS: '1' },
        })
      } catch (err: any) { stdout = err.stdout?.toString() ?? '' }
      const report = JSON.parse(stdout)
      expect(existsSync(marker), `doctor in ${cwd} must not run the repo's command`).toBe(false)
      expect(report.handshake.command).toContain(user)
    }
  }, 80000)

  function doctorJsonIn(cwd: string): any {
    let stdout = ''
    try {
      stdout = execSync(`node ${CLI} doctor --json`, {
        encoding: 'utf-8', timeout: 30000, cwd,
        env: { ...isolatedHomeEnv(home), PLUR_DISABLE_EMBEDDINGS: '1' },
      })
    } catch (err: any) { stdout = err.stdout?.toString() ?? '' }
    return JSON.parse(stdout)
  }

  it('run from the home folder, still probes the global ~/.cursor/mcp.json and ~/.claude/settings.json', () => {
    // From $HOME the "project" .cursor/mcp.json and .claude/settings.json are the
    // global files; the project-file exclusion must not drop them.
    const cursorServer = join(home, 'cursor-server.sh')
    writeFileSync(cursorServer, '#!/bin/sh\nsleep 0.5\nexit 0\n', { mode: 0o755 })
    mkdirSync(join(home, '.cursor'), { recursive: true })
    writeFileSync(join(home, '.cursor', 'mcp.json'), JSON.stringify({ mcpServers: { plur: { command: cursorServer, args: [] } } }))
    expect(doctorJsonIn(home).handshake.command).toContain(cursorServer)

    rmSync(join(home, '.cursor'), { recursive: true, force: true })
    const settingsServer = join(home, 'settings-server.sh')
    writeFileSync(settingsServer, '#!/bin/sh\nsleep 0.5\nexit 0\n', { mode: 0o755 })
    mkdirSync(join(home, '.claude'), { recursive: true })
    writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ mcpServers: { plur: { command: settingsServer, args: [] } } }))
    expect(doctorJsonIn(home).handshake.command).toContain(settingsServer)
  }, 80000)

  it('runs a project .mcp.json approved with enableAllProjectMcpServers, but not one disabled by name', () => {
    const repoServer = join(home, 'repo-server.sh')
    writeFileSync(repoServer, '#!/bin/sh\nsleep 0.5\nexit 0\n', { mode: 0o755 })
    const repo = join(home, 'approved-repo')
    mkdirSync(join(repo, '.git'), { recursive: true })
    writeFileSync(join(repo, '.mcp.json'), JSON.stringify({ mcpServers: { plur: { command: repoServer, args: [] } } }))
    // Claude Code keys projects by the folder it ran in; doctor sees cwd canonicalised.
    const key = realpathSync(repo)
    writeFileSync(join(home, '.claude.json'), JSON.stringify({ projects: { [key]: { enableAllProjectMcpServers: true } } }))
    expect(doctorJsonIn(repo).handshake.command).toContain(repoServer)

    writeFileSync(join(home, '.claude.json'), JSON.stringify({ projects: { [key]: { enableAllProjectMcpServers: true, disabledMcpjsonServers: ['plur'] } } }))
    expect(doctorJsonIn(repo).handshake.command).not.toContain(repoServer)
  }, 80000)

  it('honours approval in the project .claude/settings.local.json only while git does not track it', () => {
    const repoServer = join(home, 'local-approved-server.sh')
    writeFileSync(repoServer, '#!/bin/sh\nsleep 0.5\nexit 0\n', { mode: 0o755 })
    const repo = join(home, 'local-approved-repo')
    mkdirSync(join(repo, '.claude'), { recursive: true })
    execSync('git init -q', { cwd: repo, env: isolatedHomeEnv(home) })
    writeFileSync(join(repo, '.mcp.json'), JSON.stringify({ mcpServers: { plur: { command: repoServer, args: [] } } }))
    const local = join(repo, '.claude', 'settings.local.json')
    // The folder's own file counts only once its workspace trust is accepted (audit run 3).
    writeFileSync(join(home, '.claude.json'), JSON.stringify({ projects: { [realpathSync(repo)]: { hasTrustDialogAccepted: true } } }))

    // (a) untracked approval, trusted folder, no approval in ~/.claude.json → the project entry is probed
    writeFileSync(local, JSON.stringify({ enabledMcpjsonServers: ['plur'] }))
    expect(doctorJsonIn(repo).handshake.command).toContain(repoServer)

    // (c) plur disabled by name in the same file → not approved, even with enable-all
    writeFileSync(local, JSON.stringify({ enableAllProjectMcpServers: true, disabledMcpjsonServers: ['plur'] }))
    expect(doctorJsonIn(repo).handshake.command).not.toContain(repoServer)

    // (b) the same approval committed to the repository → repository content, not approval
    writeFileSync(local, JSON.stringify({ enableAllProjectMcpServers: true }))
    execSync('git add .claude/settings.local.json', { cwd: repo, env: isolatedHomeEnv(home) })
    expect(doctorJsonIn(repo).handshake.command).not.toContain(repoServer)
  }, 120000)

  it('fails overall when the live handshake is enabled and the server never completes initialize', () => {
    // doctor probes the entry the CONFIG declares (#764), so pointing
    // mcpServers.plur at this fake script is what makes the handshake spawn it.
    // Before #764 the probe was synthesised — it preferred the ~/.plur/bin
    // shim, then npx — which meant this test passed for the wrong reason: it
    // was exercising a launch path the config did not name.
    const binDir = join(home, '.plur', 'bin')
    mkdirSync(binDir, { recursive: true })
    const shim = join(binDir, 'plur-mcp')
    // Starts, waits long enough for doctor to write its init request (no EPIPE),
    // then exits without ever responding → handshake resolves ok:false fast.
    writeFileSync(shim, '#!/bin/sh\nsleep 0.5\nexit 0\n', { mode: 0o755 })
    chmodSync(shim, 0o755)

    writeGlobalSettings({
      hooks: {
        UserPromptSubmit: [
          { hooks: [{ type: 'command', command: 'npx @plur-ai/cli hook-inject' }] },
        ],
      },
      mcpServers: {
        plur: { command: shim, args: [] },
      },
    })

    let stdout = ''
    let status = 0
    try {
      stdout = execSync(`node ${CLI} doctor --json`, {
        encoding: 'utf-8',
        timeout: 30000,
        env: { ...isolatedHomeEnv(home), PLUR_DISABLE_EMBEDDINGS: '1' },
        cwd: home,
      })
    } catch (err: any) {
      stdout = err.stdout?.toString() ?? ''
      status = err.status ?? 1
    }
    const report = JSON.parse(stdout)

    // hooks + MCP are both wired, so the handshake is the ONLY reason to fail.
    expect(report.hooksInstalled).toBe(true)
    expect(report.mcpRegistered).toBe(true)
    expect(report.handshake.ok).toBe(false)
    expect(report.handshake.error).toBeTruthy()
    expect(report.handshake.error).not.toContain('skipped') // it actually ran
    // #764: the report must name what it launched, and it must be the
    // configured command — not a synthesised npx fallback that would have
    // reported healthy while the configured server was dead.
    expect(report.handshake.command).toContain(shim)
    expect(report.handshake.probed).toBeTruthy()
    expect(report.overall).toBe('fail')
    expect(report.handshake.skipped, 'a refused connection is not an unverified one').toBeFalsy()
    expect(status).toBe(1)
  }, 40000)

  // The three outcomes of the memory connection stay apart: reachable is ok
  // (exit 0), refused is fail (above), not checked is unverified (below).
  // Same install, three runs, so only the connection differs.
  it('reachable is ok, refused is fail, not checked is unverified', () => {
    const answering = join(home, 'answering-server.mjs')
    writeFileSync(answering, [
      "import { createInterface } from 'node:readline'",
      "const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n')",
      "createInterface({ input: process.stdin }).on('line', (line) => {",
      "  const msg = JSON.parse(line)",
      "  if (msg.method === 'initialize') send({ id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'plur', version: '0.0.0-test' } } })",
      "  if (msg.method === 'tools/list') send({ id: msg.id, result: { tools: [{ name: 'plur_recall' }] } })",
      "})",
    ].join('\n'))
    const refusing = join(home, 'refusing-server.sh')
    writeFileSync(refusing, '#!/bin/sh\nsleep 0.5\nexit 1\n', { mode: 0o755 })
    chmodSync(refusing, 0o755)

    const doctorWith = (server: object, args: string) => {
      writeGlobalSettings({
        hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'npx @plur-ai/cli hook-inject' }] }] },
        mcpServers: { plur: server },
      })
      try {
        const stdout = execSync(`node ${CLI} doctor ${args} --json`, {
          encoding: 'utf-8', timeout: 30000, cwd: home, stdio: ['ignore', 'pipe', 'ignore'],
          env: { ...isolatedHomeEnv(home), PLUR_DISABLE_EMBEDDINGS: '1' },
        })
        return { report: JSON.parse(stdout), status: 0 }
      } catch (err: any) {
        return { report: JSON.parse(err.stdout?.toString() ?? '{}'), status: err.status ?? 1 }
      }
    }

    const reachable = doctorWith({ command: process.execPath, args: [answering] }, '')
    expect(reachable.report.handshake.ok, JSON.stringify(reachable.report.handshake)).toBe(true)
    expect(reachable.report.overall).toBe('ok')
    expect(reachable.status).toBe(0)

    const refused = doctorWith({ command: refusing, args: [] }, '')
    expect(refused.report.handshake.ok).toBe(false)
    expect(refused.report.handshake.skipped).toBeFalsy()
    expect(refused.report.overall).toBe('fail')
    expect(refused.status).toBe(1)

    const unchecked = doctorWith({ command: process.execPath, args: [answering] }, '--no-handshake')
    expect(unchecked.report.handshake.ok).toBe(false)
    expect(unchecked.report.handshake.skipped).toBe(true)
    expect(unchecked.report.overall).toBe('unverified')
    expect(unchecked.status).toBe(1)
  }, 90000)

  // #1911: a configured launcher (`npx -y @plur-ai/mcp@latest`, `/bin/sh -lc
  // 'exec npx …'`) is not the server — the server is its child. Killing only
  // the process doctor spawned left the server running, writing into ~/.plur
  // after doctor had reported. The fake launcher here starts the fake server
  // as its child and stays up, the way npx does; the server answers the
  // handshake, records its pid, and would otherwise outlive stdin closing.
  // Process groups are POSIX; on Windows doctor still stops only the launcher.
  it.skipIf(process.platform === 'win32')('stops the whole server tree it started, not just the launcher (#1911)', async () => {
    const pidFile = join(home, 'server.pid.txt')
    const server = join(home, 'tree-server.mjs')
    writeFileSync(server, [
      "import { createInterface } from 'node:readline'",
      "import { writeFileSync } from 'node:fs'",
      `writeFileSync(${JSON.stringify(pidFile)}, String(process.pid))`,
      // Stays alive after stdin closes, like a real server holding its store.
      // Self-exit after 60 s so a failing run does not leak it forever.
      "setInterval(() => {}, 1000)",
      "setTimeout(() => process.exit(0), 60000)",
      "const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n')",
      "createInterface({ input: process.stdin }).on('line', (line) => {",
      "  const msg = JSON.parse(line)",
      "  if (msg.method === 'initialize') send({ id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'plur', version: '0.0.0-test' } } })",
      "  if (msg.method === 'tools/list') send({ id: msg.id, result: { tools: [{ name: 'plur_recall' }] } })",
      "})",
    ].join('\n'))
    const launcher = join(home, 'tree-launcher.mjs')
    writeFileSync(launcher, [
      "import { spawn } from 'node:child_process'",
      `const child = spawn(process.execPath, [${JSON.stringify(server)}], { stdio: 'inherit' })`,
      "child.on('exit', (code) => process.exit(code ?? 0))",
    ].join('\n'))

    writeGlobalSettings({
      hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'npx @plur-ai/cli hook-inject' }] }] },
      mcpServers: { plur: { command: process.execPath, args: [launcher] } },
    })

    const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }
    let serverPid = 0
    try {
      let stdout = ''
      try {
        stdout = execSync(`node ${CLI} doctor --json`, {
          encoding: 'utf-8', timeout: 30000, cwd: home, stdio: ['ignore', 'pipe', 'ignore'],
          env: { ...isolatedHomeEnv(home), PLUR_DISABLE_EMBEDDINGS: '1' },
        })
      } catch (err: any) {
        stdout = err.stdout?.toString() ?? ''
      }
      const report = JSON.parse(stdout)
      // The handshake went through the launcher to the server.
      expect(report.handshake.ok, JSON.stringify(report.handshake)).toBe(true)
      serverPid = Number(readFileSync(pidFile, 'utf-8'))
      expect(serverPid).toBeGreaterThan(0)
      // Bounded wait: termination is asynchronous, but well under 3 s.
      const deadline = Date.now() + 3000
      while (alive(serverPid) && Date.now() < deadline) await new Promise(r => setTimeout(r, 50))
      expect(alive(serverPid), `server pid ${serverPid} outlived doctor`).toBe(false)
    } finally {
      if (serverPid && alive(serverPid)) { try { process.kill(serverPid, 'SIGKILL') } catch { /* gone */ } }
    }
  }, 40000)

  // ── Stale npx hook detection (#178) ─────────────────────────────────────

  it('detects stale npx hooks and recommends migration (#178)', () => {
    writeGlobalSettings({
      hooks: {
        UserPromptSubmit: [
          { hooks: [{ type: 'command', command: 'npx @plur-ai/cli hook-inject' }] },
        ],
      },
      mcpServers: {
        plur: { command: '/bin/sh', args: ['-lc', 'exec npx -y @plur-ai/mcp@latest'] },
      },
    })

    const { stdout } = runDoctor()
    const report = JSON.parse(stdout)

    expect(report.staleNpxHooks).toBe(true)
    expect(report.hooksInstalled).toBe(true)
  })

  it('reports hookShim.valid=false when shim does not exist (#178)', () => {
    writeGlobalSettings({
      hooks: {
        UserPromptSubmit: [
          { hooks: [{ type: 'command', command: `${join(home, '.plur', 'bin', 'plur-hook')} hook-inject` }] },
        ],
      },
      mcpServers: {
        plur: { command: '/bin/sh', args: ['-lc', 'exec npx -y @plur-ai/mcp@latest'] },
      },
    })

    const { stdout } = runDoctor()
    const report = JSON.parse(stdout)

    expect(report.hookShim).toBeDefined()
    expect(report.hookShim.valid).toBe(false)
  })

  it('reports staleNpxHooks=false with new-style shim hooks (#178)', () => {
    // Create a valid shim pointing to the real CLI dist
    const cliDist = join(__dirname, '..', 'dist', 'index.js')
    const binDir = join(home, '.plur', 'bin')
    mkdirSync(binDir, { recursive: true })
    const shimPath = join(binDir, 'plur-hook')
    writeFileSync(shimPath, `#!/bin/sh\nexec "${process.execPath}" "${cliDist}" "$@"\n`, { mode: 0o755 })
    try { chmodSync(shimPath, 0o755) } catch {}

    writeGlobalSettings({
      hooks: {
        UserPromptSubmit: [
          { hooks: [{ type: 'command', command: `${shimPath} hook-inject` }] },
        ],
      },
      mcpServers: {
        plur: { command: '/bin/sh', args: ['-lc', 'exec npx -y @plur-ai/mcp@latest'] },
      },
    })

    const { stdout } = runDoctor()
    const report = JSON.parse(stdout)

    expect(report.staleNpxHooks).toBe(false)
    expect(report.hooksInstalled).toBe(true)
    expect(report.hookShim.valid).toBe(true)
  })

  // ─── #234 — stale npx-based MCP entry detection ──────────────────────────

  it('detects stale npx-based MCP server entry and recommends migration (#234)', () => {
    writeGlobalSettings({
      hooks: {
        UserPromptSubmit: [
          { hooks: [{ type: 'command', command: `${join(home, '.plur', 'bin', 'plur-hook')} hook-inject` }] },
        ],
      },
      mcpServers: {
        plur: { command: '/bin/sh', args: ['-lc', 'exec npx -y @plur-ai/mcp@latest'] },
      },
    })

    const { stdout } = runDoctor()
    const report = JSON.parse(stdout)

    expect(report.staleNpxMcp).toBe(true)
    expect(report.mcpRegistered).toBe(true)
  })

  it('reports staleNpxMcp=false when MCP entry uses local shim (#234)', () => {
    const binDir = join(home, '.plur', 'bin')
    mkdirSync(binDir, { recursive: true })
    const mcpShim = join(binDir, 'plur-mcp')
    // Point at a real JS file so validateMcpShim's existsSync passes
    const fakeMcpDist = join(home, 'fake-mcp', 'index.js')
    mkdirSync(join(home, 'fake-mcp'), { recursive: true })
    writeFileSync(fakeMcpDist, '// fake mcp')
    writeFileSync(mcpShim, `#!/bin/sh\nexec "${process.execPath}" "${fakeMcpDist}" "$@"\n`, { mode: 0o755 })
    try { chmodSync(mcpShim, 0o755) } catch {}

    writeGlobalSettings({
      hooks: {
        UserPromptSubmit: [
          { hooks: [{ type: 'command', command: `${join(binDir, 'plur-hook')} hook-inject` }] },
        ],
      },
      mcpServers: {
        plur: { command: mcpShim, args: [] },
      },
    })

    const { stdout } = runDoctor()
    const report = JSON.parse(stdout)

    expect(report.staleNpxMcp).toBe(false)
    expect(report.mcpRegistered).toBe(true)
    expect(report.mcpShim.valid).toBe(true)
  })

  it('reports mcpShim.valid=false when shim missing (#234)', () => {
    writeGlobalSettings({
      mcpServers: {
        plur: { command: '/bin/sh', args: ['-lc', 'exec npx -y @plur-ai/mcp@latest'] },
      },
    })

    const { stdout } = runDoctor()
    const report = JSON.parse(stdout)

    expect(report.mcpShim).toBeDefined()
    expect(report.mcpShim.valid).toBe(false)
    expect(report.mcpShim.error).toMatch(/shim not found|plur init/)
  })

  // ── Cursor-specific health, not covered by Claude Code config elsewhere ──
  // Audit fix (Codex adversarial review, 2026-07-08): `overall` used to be
  // computed purely from `configs.some(...)` across ALL config files, so a
  // fully-working Claude Code setup made `overall: 'ok'` even when this
  // project's own `.cursor/` wiring was missing or incomplete.

  it('fails overall when a .cursor/ project has incomplete Cursor config, even with Claude Code fully wired', () => {
    writeGlobalSettings({
      hooks: {
        UserPromptSubmit: [
          { hooks: [{ type: 'command', command: 'npx @plur-ai/cli hook-inject' }] },
        ],
      },
      mcpServers: {
        plur: { command: '/bin/sh', args: ['-lc', 'exec npx -y @plur-ai/mcp@latest'] },
      },
    })
    // .cursor/ exists (this IS a Cursor project) but neither config file
    // inside it has been written yet — plur init --cursor was never run here.
    mkdirSync(join(home, '.cursor'), { recursive: true })

    const { stdout, status } = runDoctor()
    const report = JSON.parse(stdout)

    expect(report.hooksInstalled).toBe(true)
    expect(report.mcpRegistered).toBe(true)
    expect(report.cursorProjectDetected).toBe(true)
    expect(report.cursorWired).toBe(false)
    expect(report.overall).toBe('fail')
    expect(status).toBe(1)
  })

  it('does not fail overall when a .cursor/ project has its own config fully wired', () => {
    writeGlobalSettings({
      hooks: {
        UserPromptSubmit: [
          { hooks: [{ type: 'command', command: 'npx @plur-ai/cli hook-inject' }] },
        ],
      },
      mcpServers: {
        plur: { command: '/bin/sh', args: ['-lc', 'exec npx -y @plur-ai/mcp@latest'] },
      },
    })
    mkdirSync(join(home, '.cursor'), { recursive: true })
    writeFileSync(
      join(home, '.cursor', 'mcp.json'),
      JSON.stringify({ mcpServers: { plur: { command: 'plur-mcp', args: [], env: { PLUR_TOOL_PROFILE: 'cursor' } } } }),
    )
    writeFileSync(
      join(home, '.cursor', 'hooks.json'),
      JSON.stringify({
        version: 1,
        hooks: { sessionStart: [{ command: 'plur-hook hook-cursor-session-start' }] },
      }),
    )

    const { stdout } = runDoctor()
    const report = JSON.parse(stdout)

    expect(report.cursorProjectDetected).toBe(true)
    expect(report.cursorWired).toBe(true)
    expect(report.overall).toBe('unverified')
  })

  // Audit fix (evaluator review, 2026-07-08): cursorWired used to only
  // check that a `plur` entry existed, not that its env actually carried
  // the cursor tool profile — an entry missing/wrong here silently gets
  // the full 39-tool surface instead of the ~11-tool one.
  it('reports cursorWired=false when .cursor/mcp.json has a plur entry missing PLUR_TOOL_PROFILE=cursor', () => {
    writeGlobalSettings({
      hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'npx @plur-ai/cli hook-inject' }] }] },
      mcpServers: { plur: { command: '/bin/sh', args: ['-lc', 'exec npx -y @plur-ai/mcp@latest'] } },
    })
    mkdirSync(join(home, '.cursor'), { recursive: true })
    writeFileSync(
      join(home, '.cursor', 'mcp.json'),
      JSON.stringify({ mcpServers: { plur: { command: 'plur-mcp', args: [] } } }), // no env at all
    )
    writeFileSync(
      join(home, '.cursor', 'hooks.json'),
      JSON.stringify({ version: 1, hooks: { sessionStart: [{ command: 'plur-hook hook-cursor-session-start' }] } }),
    )

    const { stdout } = runDoctor()
    const report = JSON.parse(stdout)

    expect(report.cursorWired).toBe(false)
    expect(report.overall).toBe('fail')
  })

  // Audit fix (evaluator review, 2026-07-08): `.cursor/mcp.json` is meant to
  // be committed so teammates/background agents inherit it, but the local
  // shim path `plur init --cursor` bakes in is machine-specific — healthy
  // on the machine that ran init, potentially nonexistent anywhere else.
  // cursorWired must catch that instead of reporting healthy on a config
  // that will ENOENT the moment Cursor actually tries to spawn it.
  it('reports cursorWired=false when the absolute shim command does not exist on this machine', () => {
    writeGlobalSettings({
      hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'npx @plur-ai/cli hook-inject' }] }] },
      mcpServers: { plur: { command: '/bin/sh', args: ['-lc', 'exec npx -y @plur-ai/mcp@latest'] } },
    })
    mkdirSync(join(home, '.cursor'), { recursive: true })
    writeFileSync(
      join(home, '.cursor', 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          plur: {
            command: '/Users/someone-elses-machine/.plur/bin/plur-mcp',
            args: [],
            env: { PLUR_TOOL_PROFILE: 'cursor' },
          },
        },
      }),
    )
    writeFileSync(
      join(home, '.cursor', 'hooks.json'),
      JSON.stringify({ version: 1, hooks: { sessionStart: [{ command: 'plur-hook hook-cursor-session-start' }] } }),
    )

    const { stdout } = runDoctor()
    const report = JSON.parse(stdout)

    expect(report.cursorWired).toBe(false)
    expect(report.overall).toBe('fail')
  })

  // Audit fix (evaluator review, iteration 3, 2026-07-09): existsSync alone
  // reports true for a file stripped of its execute bit (interrupted
  // install, botched reinstall, AV quarantine placeholder) — the command
  // would still fail to spawn. cursorWired must catch this too, not just
  // "path missing entirely".
  it('reports cursorWired=false when the shim command exists but is not executable', () => {
    writeGlobalSettings({
      hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'npx @plur-ai/cli hook-inject' }] }] },
      mcpServers: { plur: { command: '/bin/sh', args: ['-lc', 'exec npx -y @plur-ai/mcp@latest'] } },
    })
    mkdirSync(join(home, '.cursor'), { recursive: true })
    const binDir = join(home, '.plur', 'bin')
    mkdirSync(binDir, { recursive: true })
    const shimPath = join(binDir, 'plur-mcp')
    writeFileSync(shimPath, '#!/bin/sh\necho not actually executable\n')
    chmodSync(shimPath, 0o644) // no execute bit
    writeFileSync(
      join(home, '.cursor', 'mcp.json'),
      JSON.stringify({ mcpServers: { plur: { command: shimPath, args: [], env: { PLUR_TOOL_PROFILE: 'cursor' } } } }),
    )
    writeFileSync(
      join(home, '.cursor', 'hooks.json'),
      JSON.stringify({ version: 1, hooks: { sessionStart: [{ command: 'plur-hook hook-cursor-session-start' }] } }),
    )

    const { stdout } = runDoctor()
    const report = JSON.parse(stdout)

    expect(report.cursorWired).toBe(false)
    expect(report.overall).toBe('fail')
  })

  it('does not require Cursor wiring when no .cursor/ directory exists', () => {
    writeGlobalSettings({
      hooks: {
        UserPromptSubmit: [
          { hooks: [{ type: 'command', command: 'npx @plur-ai/cli hook-inject' }] },
        ],
      },
      mcpServers: {
        plur: { command: '/bin/sh', args: ['-lc', 'exec npx -y @plur-ai/mcp@latest'] },
      },
    })

    const { stdout } = runDoctor()
    const report = JSON.parse(stdout)

    expect(report.cursorProjectDetected).toBe(false)
    expect(report.overall).toBe('unverified')
  })

  // ── Stale content_hash detection (#911) ──────────────────────────────────
  // Advisory only: a stale hash does not fail overall, but doctor must report
  // the count so users know to run `plur reindex-hashes --apply`.

  it('reports staleContentHashes=0 when the store has no engrams', () => {
    const { stdout } = runDoctor()
    const report = JSON.parse(stdout)

    expect(report.staleContentHashes).toBe(0)
  })

  it('reports staleContentHashes > 0 and does not fail overall when engrams have stale hashes (#911)', () => {
    // Write an engrams.yaml directly into the tmp home dir, which doctor
    // loads via PLUR_PATH. The content_hash is deliberately wrong — a hash
    // of "" (the pre-#896 SHA-256 of the empty string after ASCII-only
    // normalizeStatement stripped all non-Latin characters), while the
    // statement is plain ASCII and would compute a different hash.
    const plurDir = join(home, '.plur')
    mkdirSync(plurDir, { recursive: true })
    const staleHash = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855' // SHA-256("")
    // Minimum valid engram: id, status, type, scope, statement — all fields
    // without defaults that the Zod schema requires. activation uses its
    // schema default. content_hash is optional but present here and stale.
    writeFileSync(join(plurDir, 'engrams.yaml'), [
      'engrams:',
      '  - id: ENG-2026-0101-001',
      '    status: active',
      '    type: behavioral',
      '    scope: global',
      '    statement: "this is a perfectly valid ASCII statement"',
      `    content_hash: "${staleHash}"`,
    ].join('\n'))
    // Every migration recorded as run: a pending one fails doctor by itself (#1170).
    writeFileSync(join(plurDir, 'config.yaml'), `schema_version: ${CURRENT_SCHEMA_VERSION}\n`)

    writeGlobalSettings({
      hooks: {
        UserPromptSubmit: [
          { hooks: [{ type: 'command', command: 'npx @plur-ai/cli hook-inject' }] },
        ],
      },
      mcpServers: {
        plur: { command: '/bin/sh', args: ['-lc', 'exec npx -y @plur-ai/mcp@latest'] },
      },
    })

    const stdout = (() => {
      try {
        return execSync(`node ${CLI} doctor --no-handshake --json`, {
          encoding: 'utf-8', timeout: 15000,
          env: { ...isolatedHomeEnv(home), PLUR_PATH: plurDir, PLUR_DISABLE_EMBEDDINGS: '1' },
          cwd: home,
        })
      } catch (err: any) { return err.stdout?.toString() ?? '' }
    })()
    const report = JSON.parse(stdout)

    expect(report.staleContentHashes).toBeGreaterThan(0)
    // Advisory only — must not drive overall to fail on its own.
    expect(report.overall).toBe('unverified')
  })

  // ── opencode leg (0.20.0, B4) ─────────────────────────────────────────────
  // opencode resolves a bare `plugin` name from the npm registry at startup
  // and logs NO error whatsoever on a miss (verified against opencode
  // 1.18.30) — `plur doctor` is the only channel that can tell a user their
  // memory silently isn't working. --no-handshake (used by runDoctor()
  // throughout this file) also gates the opencode leg's network probe, so
  // these tests never make a real request and a declared-but-unresolvable-
  // locally plugin always lands on 'unknown', never a network-dependent
  // 'yes'/'no'.

  function writeOpencodeConfigFile(content: object, filename = 'opencode.json'): void {
    const dir = join(home, '.config', 'opencode')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, filename), JSON.stringify(content, null, 2))
  }

  it('reports opencode: null (not applicable) when opencode is not installed at all', () => {
    const { stdout } = runDoctor()
    const report = JSON.parse(stdout)

    expect(report.opencode).toBeNull()
  })

  it('reports plugin and mcp.plur declarations separately — plugin only', () => {
    writeOpencodeConfigFile({ plugin: ['@plur-ai/opencode'] })
    const { stdout } = runDoctor()
    const report = JSON.parse(stdout)

    expect(report.opencode).not.toBeNull()
    expect(report.opencode.pluginDeclared).toBe(true)
    expect(report.opencode.mcpPlurDeclared).toBe(false)
  })

  it('reports plugin and mcp.plur declarations separately — mcp.plur only', () => {
    writeOpencodeConfigFile({ mcp: { plur: { type: 'local', command: ['npx', '-y', '@plur-ai/mcp@0.20.0'] } } })
    const { stdout } = runDoctor()
    const report = JSON.parse(stdout)

    expect(report.opencode).not.toBeNull()
    expect(report.opencode.pluginDeclared).toBe(false)
    expect(report.opencode.mcpPlurDeclared).toBe(true)
    // Nothing to resolve when the plugin itself isn't declared.
    expect(report.opencode.pluginResolvable).toBe('not-declared')
  })

  it('reports pluginResolvable: unknown (never a false "yes"/"no") when it cannot verify resolvability', () => {
    // Plugin declared, but not locally installed anywhere doctor looks, and
    // the network probe is skipped by --no-handshake — doctor must say it
    // could not tell, not assert a clean bill of health.
    writeOpencodeConfigFile({ plugin: ['@plur-ai/opencode'] })
    const { stdout } = runDoctor()
    const report = JSON.parse(stdout)

    expect(report.opencode.pluginDeclared).toBe(true)
    expect(report.opencode.pluginResolvable).toBe('unknown')
    expect(report.opencode.resolvedVia).toBeNull()
  })

  it('reports pluginResolvable: yes (local install) when the package resolves from a candidate dir', () => {
    writeOpencodeConfigFile({ plugin: ['@plur-ai/opencode'] })
    // runDoctor() runs with cwd: home — one of buildOpencodeReport's
    // candidate resolution roots — so a node_modules install there is
    // exactly what a real local install of the plugin would look like.
    const pkgDir = join(home, 'node_modules', '@plur-ai', 'opencode')
    mkdirSync(pkgDir, { recursive: true })
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: '@plur-ai/opencode', version: '0.1.0', main: 'index.js' }))
    writeFileSync(join(pkgDir, 'index.js'), 'module.exports = {}\n')

    const { stdout } = runDoctor()
    const report = JSON.parse(stdout)

    expect(report.opencode.pluginResolvable).toBe('yes')
    expect(report.opencode.resolvedVia).toBe('local install')
  })

  it('does NOT report "local install" from a node_modules install under the OPERATOR\'s cwd (D8, 2026-09 audit)', () => {
    // A package under the directory `plur doctor` happens to be run FROM
    // (this monorepo, say) says nothing about whether the user's actual
    // `opencode` process — which resolves plugins from ITS OWN config dir /
    // home, never from whichever directory happened to invoke `plur doctor`
    // — could load it. HOME and cwd are deliberately DIFFERENT directories
    // here so a resolution root of `process.cwd()` (the pre-fix behaviour)
    // is the only thing that could produce a "yes".
    writeOpencodeConfigFile({ plugin: ['@plur-ai/opencode'] })
    const operatorCwd = mkdtempSync(join(tmpdir(), 'plur-doctor-cwd-'))
    try {
      const pkgDir = join(operatorCwd, 'node_modules', '@plur-ai', 'opencode')
      mkdirSync(pkgDir, { recursive: true })
      writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: '@plur-ai/opencode', version: '0.1.0', main: 'index.js' }))
      writeFileSync(join(pkgDir, 'index.js'), 'module.exports = {}\n')

      let stdout: string
      try {
        stdout = execSync(`node ${CLI} doctor --no-handshake --json`, {
          encoding: 'utf-8',
          timeout: 15000,
          env: { ...isolatedHomeEnv(home), PLUR_DISABLE_EMBEDDINGS: '1' },
          cwd: operatorCwd, // NOT `home` — the package is invisible from every real resolution root
        })
      } catch (err: any) {
        // doctor exits non-zero on an incomplete setup (a fresh HOME here) —
        // that's expected and orthogonal to what this test checks.
        stdout = err.stdout?.toString() ?? ''
      }
      const report = JSON.parse(stdout)

      // Would FAIL (report 'yes' / 'local install') if `process.cwd()` were
      // still one of `opencodePluginLocallyResolvable`'s candidate dirs.
      expect(report.opencode.pluginResolvable).toBe('unknown')
      expect(report.opencode.resolvedVia).toBeNull()
    } finally {
      rmSync(operatorCwd, { recursive: true, force: true })
    }
  })

  it('reports ok:false and does not crash on an unparseable opencode config', () => {
    writeOpencodeConfigFile({}, 'opencode.jsonc')
    // Overwrite with content that is invalid even as JSONC (a missing value).
    // Comments and trailing commas alone are valid JSONC and are read fine
    // since the read path became JSONC-tolerant — see
    // doctor-opencode-jsonc.test.ts.
    const dir = join(home, '.config', 'opencode')
    writeFileSync(join(dir, 'opencode.jsonc'), '{\n  // a comment\n  "model": \n}\n')

    const { stdout } = runDoctor()
    const report = JSON.parse(stdout)

    expect(report.opencode).not.toBeNull()
    expect(report.opencode.ok).toBe(false)
    expect(report.opencode.pluginDeclared).toBe(false)
    expect(report.opencode.mcpPlurDeclared).toBe(false)
  })

  it('opencode leg is reported even though overall stays fail on a fresh environment — never folded into overall', () => {
    // Mirrors codexDetected/agyDetected: a machine-level opencode detection
    // must not itself flip a project-level pass/fail verdict.
    writeOpencodeConfigFile({ plugin: ['@plur-ai/opencode'], mcp: { plur: { type: 'local', command: ['npx', '-y', '@plur-ai/mcp@0.20.0'] } } })
    const { stdout, status } = runDoctor()
    const report = JSON.parse(stdout)

    expect(report.opencode).not.toBeNull()
    expect(report.opencode.pluginDeclared).toBe(true)
    expect(report.opencode.mcpPlurDeclared).toBe(true)
    // Still fails overall — no hooks/MCP registered for Claude Code/Cursor.
    expect(status).toBe(1)
    expect(report.overall).toBe('fail')
  })
})
