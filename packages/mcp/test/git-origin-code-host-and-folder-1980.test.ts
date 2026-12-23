import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { execFileSync } from 'child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { pathToFileURL } from 'url'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { Plur } from '@plur-ai/core'
import { StubServer } from '../../core/test/helpers/stub-server.js'

function initGitRepo(dir: string, originUrl: string): void {
  mkdirSync(dir, { recursive: true })
  execFileSync('git', ['init', '-q', dir])
  execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', originUrl])
}

describe('git origin code_host & workspace subfolder hint (#1980)', () => {
  let home: string
  let root: string
  let parentWs: string
  let outsideDir: string
  let trustedRepo: string
  let untrustedRepo: string
  let otherHostRepo: string
  let stub: StubServer
  let stubUrl: string
  let stubToken: string
  let client: Client | undefined

  const SCOPE = 'project:acme/team/backend'

  beforeEach(async () => {
    home = realpathSync(mkdtempSync(join(tmpdir(), 'plur-1980-home-')))
    root = join(home, '.plur')
    mkdirSync(root, { recursive: true })
    parentWs = join(home, 'workspace')
    outsideDir = join(home, 'outside')
    mkdirSync(parentWs, { recursive: true })
    mkdirSync(outsideDir, { recursive: true })
    trustedRepo = join(parentWs, 'services', 'backend')
    untrustedRepo = join(parentWs, 'services', 'untrusted-backend')
    otherHostRepo = join(parentWs, 'services', 'oss-lib')

    initGitRepo(trustedRepo, 'https://code.acme.test/team/backend.git')
    initGitRepo(untrustedRepo, 'https://code.acme.test/team/backend.git')
    initGitRepo(otherHostRepo, 'https://github.com/team/backend.git')

    stub = new StubServer('tok-1980')
    stub.setMe({
      username: 'alice',
      org_id: 'acme',
      role: 'developer',
      scopes: ['user:acme:alice', SCOPE],
      scopes_status: 'ok',
      scope_metadata: [],
      scope_metadata_status: 'ok',
      gitlab_host: null,
      code_host: 'code.acme.test',
      project_paths: { [SCOPE]: 'team/backend' },
      key_expires_at: null,
    })
    const started = await stub.start()
    stubUrl = started.url
    stubToken = started.token

    writeFileSync(join(root, 'config.yaml'), JSON.stringify({
      index: false,
      embeddings: { enabled: false },
      stores: [{
        url: stubUrl,
        token: stubToken,
        scope: 'user:acme:alice',
        scopes: ['user:acme:alice', SCOPE],
        shared: true,
        enterprise: {
          accepted: {
            git_host: 'code.acme.test',
            git_groups: ['team'],
            scopes: ['user:acme:alice', SCOPE],
            at: new Date().toISOString(),
          },
        },
        discovery: {
          status: 'ok',
          scopes_status: 'ok',
          discovered_at: new Date().toISOString(),
          gitlab_host: null,
          code_host: 'code.acme.test',
          project_paths: { [SCOPE]: 'team/backend' },
          username: 'alice',
          org_id: 'acme',
        },
      }],
    }))

    // Parent workspace is on, and only trustedRepo + otherHostRepo are trusted.
    writeFileSync(join(root, 'folders.yaml'), JSON.stringify({
      folders: [
        { path: parentWs, plur: 'on' },
        { path: trustedRepo, plur: 'on', trusted: true },
        { path: otherHostRepo, plur: 'on', trusted: true },
      ],
    }))
  })

  afterEach(async () => {
    await client?.close()
    client = undefined
    await stub.stop()
    rmSync(home, { recursive: true, force: true })
  })

  async function startClient(roots: string[] = [parentWs]) {
    client = new Client({ name: 'test-1980', version: '1' }, { capabilities: { roots: { listChanged: true } } })
    client.setRequestHandler('roots/list', async () => ({ roots: roots.map(d => ({ uri: pathToFileURL(d).href })) }))
    const env = {
      PATH: process.env.PATH ?? '',
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: join(home, '.config'),
      PLUR_PATH: root,
      PLUR_TOOL_PROFILE: 'full',
    }
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [join(__dirname, '../dist/index.js')],
      cwd: parentWs,
      env,
      stderr: 'ignore',
    }))
  }

  it('routes plur_learn with folder hint into a trusted non-GitLab code_host checkout below workspace root', async () => {
    await startClient()
    const res = await client!.callTool({
      name: 'plur_learn',
      arguments: {
        statement: 'Run migrations before restarting backend workers',
        domain: 'acme.backend',
        folder: trustedRepo,
      },
    })
    expect(res.isError).toBeUndefined()
    const parsed = JSON.parse((res.content as Array<{ text: string }>)[0]!.text)
    expect(parsed.scope).toBe(SCOPE)
    expect(stub.appendCalls).toBe(1)
  })

  it('sets default_scope on plur_session_start when folder points to a trusted checkout', async () => {
    await startClient()
    const res = await client!.callTool({
      name: 'plur_session_start',
      arguments: { task: 'backend deploy', folder: 'services/backend' },
    })
    expect(res.isError).toBeUndefined()
    const meta = JSON.parse((res.content as Array<{ text: string }>)[0]!.text)
    expect(meta.default_scope).toBe(SCOPE)
  })

  it('keeps an untrusted checkout local even when folder hint points directly at it', async () => {
    await startClient()
    const res = await client!.callTool({
      name: 'plur_learn',
      arguments: {
        statement: 'Untrusted checkout must not route to team scope',
        domain: 'acme.backend',
        folder: untrustedRepo,
      },
    })
    expect(res.isError).toBeUndefined()
    const parsed = JSON.parse((res.content as Array<{ text: string }>)[0]!.text)
    expect(parsed.scope).not.toBe(SCOPE)
    expect(stub.appendCalls).toBe(0)
  })

  it('stays local with host-neutral reason naming the host (not GitLab) for a repo on another host', async () => {
    await startClient()
    const res = await client!.callTool({
      name: 'plur_learn',
      arguments: {
        statement: 'Other host checkout stays local with host-neutral destination',
        domain: 'oss',
        folder: otherHostRepo,
      },
    })
    expect(res.isError).toBeUndefined()
    const parsed = JSON.parse((res.content as Array<{ text: string }>)[0]!.text)
    expect(parsed.scope).not.toBe(SCOPE)
    expect(String(parsed.destination ?? '')).toContain('github.com')
    expect(String(parsed.destination ?? '')).not.toContain('GitLab')
    expect(stub.appendCalls).toBe(0)
  })

  it('refuses a folder hint outside workspace roots (direct path, traversal, and symlink escape)', async () => {
    const escapeLink = join(parentWs, 'escape-link')
    symlinkSync(outsideDir, escapeLink)
    await startClient()

    for (const badFolder of [outsideDir, join(parentWs, '..', '..'), escapeLink]) {
      const res = await client!.callTool({
        name: 'plur_learn',
        arguments: {
          statement: 'Should be refused because folder escapes workspace',
          folder: badFolder,
        },
      })
      expect(res.isError).toBe(true)
      expect((res.content as Array<{ text: string }>)[0]!.text).toMatch(/outside the open workspace roots/i)
    }
    expect(stub.appendCalls).toBe(0)
  })

  it('refreshes server scopes via /api/v1/me code_host when gitlab_host is null', async () => {
    const freshRoot = mkdtempSync(join(tmpdir(), 'plur-1980-discover-'))
    try {
      writeFileSync(join(freshRoot, 'config.yaml'), JSON.stringify({
        index: false,
        embeddings: { enabled: false },
        stores: [{ url: stubUrl, token: stubToken, scope: 'user:acme:alice', scopes: ['user:acme:alice'], shared: true, enterprise: {} }],
      }))
      const p = new Plur({ path: freshRoot, autoDiscover: false })
      try {
        const res = await p.refreshServerScopes()
        expect(res[0]?.status).toBe('ok')
        const rawCfg = readFileSync(join(freshRoot, 'config.yaml'), 'utf8')
        expect(rawCfg).toContain('code_host: code.acme.test')
        expect(p.heldServerClaims()[0]?.git_host).toBe('code.acme.test')
      } finally {
        p.close()
      }
    } finally {
      rmSync(freshRoot, { recursive: true, force: true })
    }
  })
})
