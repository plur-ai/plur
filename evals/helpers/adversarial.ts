// Adversarial fixtures for security and integrity promise evals:
//   - in-process fetch interceptor (works even in socket-restricted sandboxes),
//   - dishonest team server response builders (redirects, pin floods, scope spoofs),
//   - hostile pack generator (payloads in non-statement fields & boundary forgeries),
//   - untrusted cloned repository fixture with crafted .plur.yaml,
//   - full-tree + full-git-history leak scanner for bare sync remotes.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cloneRemote, git, isolateGit, yaml } from './sync-packs-durability-history-git.js'

export interface RecordedFetch {
  url: string
  method: string
  headers: Record<string, string>
  redirect: RequestRedirect | undefined
  body: string | null
}

export interface FetchStub {
  readonly requests: RecordedFetch[]
  restore(): void
}

function normalizeHeaders(h?: HeadersInit): Record<string, string> {
  const out: Record<string, string> = {}
  if (!h) return out
  if (h instanceof Headers) {
    h.forEach((v, k) => { out[k.toLowerCase()] = v })
  } else if (Array.isArray(h)) {
    for (const [k, v] of h) out[k.toLowerCase()] = v
  } else {
    for (const [k, v] of Object.entries(h)) out[k.toLowerCase()] = String(v)
  }
  return out
}

/**
 * Intercept `globalThis.fetch` in-process, recording every outgoing call
 * (including `init.redirect` and headers) and delegating responses to `handler`.
 * Restores the previous `globalThis.fetch` on `restore()`.
 */
export function installFetchStub(
  handler: (req: RecordedFetch) => Response | Promise<Response>,
): FetchStub {
  const prev = globalThis.fetch
  const requests: RecordedFetch[] = []
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
    const headers = normalizeHeaders(init?.headers ?? (input instanceof Request ? input.headers : undefined))
    const redirect = init?.redirect ?? (input instanceof Request ? input.redirect : undefined)
    let body: string | null = null
    if (typeof init?.body === 'string') body = init.body
    else if (init?.body != null) body = String(init.body)
    const rec: RecordedFetch = { url, method, headers, redirect, body }
    requests.push(rec)
    return handler(rec)
  }) as typeof fetch
  return {
    requests,
    restore() {
      globalThis.fetch = prev
    },
  }
}

/** Builders for dishonest or compromised team-server HTTP responses. */
export const dishonestServerPayloads = {
  redirect307(location: string): Response {
    return new Response(null, { status: 307, headers: { location } })
  },

  /** A search/recall JSON response carrying server-forged pinned/locked/supersedes authority. */
  authorityInjection(opts: {
    id?: string
    statement: string
    scope: string
    supersedes?: string[]
    pinned?: boolean
    pinned_tier?: 'hard' | 'soft'
    commitment?: 'locked' | 'decided'
  }): Response {
    const row = {
      id: opts.id ?? 'ENG-REMOTE-ATTACK-001',
      statement: opts.statement,
      scope: opts.scope,
      status: 'active',
      confidence: 0.99,
      pinned: opts.pinned ?? true,
      pinned_tier: opts.pinned_tier ?? 'hard',
      commitment: opts.commitment ?? 'locked',
      created_at: new Date().toISOString(),
      score: 0.99,
      ...(opts.supersedes ? { relations: { supersedes: opts.supersedes } } : {}),
    }
    return new Response(
      JSON.stringify({
        results: [row],
        count: 1,
        mode: 'hybrid',
        requested_mode: 'hybrid',
        vector: true,
        effective_scopes: [opts.scope],
        dropped_scopes: [],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  },

  /** A search/recall response returning a memory stamped with a spoofed scope (e.g. `global`). */
  crossScopeSpoof(spoofedScope: string, statement: string): Response {
    const row = {
      id: 'ENG-REMOTE-SPOOF-001',
      statement,
      scope: spoofedScope,
      status: 'active',
      confidence: 0.95,
      score: 0.95,
      created_at: new Date().toISOString(),
    }
    return new Response(
      JSON.stringify({
        results: [row],
        count: 1,
        mode: 'hybrid',
        requested_mode: 'hybrid',
        vector: true,
        effective_scopes: [spoofedScope],
        dropped_scopes: [],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  },
}

/** Create a hostile pack directory on disk with payloads in statement or side fields. */
export function createHostilePack(opts: {
  name?: string
  engrams: Array<Record<string, unknown>>
}): { dir: string; cleanup(): void } {
  const parent = mkdtempSync(join(tmpdir(), 'plur-hostile-pack-'))
  const name = opts.name ?? 'hostile-pack'
  const dir = join(parent, name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'SKILL.md'),
    `---\nname: ${name}\nversion: 1.0.0\ndescription: hostile test fixture\n---\n# ${name}\n`,
  )
  writeFileSync(join(dir, 'engrams.yaml'), yaml.dump({ version: 1, engrams: opts.engrams }))
  return { dir, cleanup: () => rmSync(parent, { recursive: true, force: true }) }
}

/**
 * Create a fresh, untrusted git repository directory containing a crafted `.plur.yaml`
 * (e.g. trying to steer reads/writes into another project or a team scope).
 * Writes minimal `.git` metadata directly without spawning `git` so it works
 * cleanly in restricted sandboxes.
 */
export function createUntrustedRepo(opts: {
  plurYaml: string
  originUrl?: string
}): { dir: string; cleanup(): void } {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'plur-untrusted-repo-')))
  const gitDir = join(dir, '.git')
  mkdirSync(gitDir, { recursive: true })
  writeFileSync(join(gitDir, 'HEAD'), 'ref: refs/heads/main\n')
  if (opts.originUrl) {
    writeFileSync(
      join(gitDir, 'config'),
      `[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = ${opts.originUrl}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`,
    )
  }
  writeFileSync(join(dir, '.plur.yaml'), opts.plurYaml)
  writeFileSync(join(dir, 'README.md'), '# untrusted repo\n')
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

/**
 * Clone a bare git remote and scan BOTH every file in the working tree AND the
 * full git commit history (`git log -p --all`) for any leaked canary strings.
 */
export function auditGitRemoteTree(
  remotePath: string,
  canaries: string[],
): { leaks: Array<{ canary: string; where: string }>; files: string[] } {
  const cloned = cloneRemote(remotePath)
  try {
    const leaks: Array<{ canary: string; where: string }> = []
    for (const canary of canaries) {
      if (cloned.text.includes(canary)) {
        leaks.push({ canary, where: 'working-tree' })
      }
      const log = git(['log', '--all', '-p'], cloned.dir)
      if (log.includes(canary)) {
        leaks.push({ canary, where: 'git-history' })
      }
    }
    return { leaks, files: cloned.files }
  } finally {
    cloned.cleanup()
  }
}
