// SEC-1: Team tokens are never sent over non-loopback plaintext HTTP, remote
// requests never follow HTTP redirects, and credential-bearing config files are
// written owner-only (0600).
//
// Red-by-design eval for SEC-1 (not yet in evals/baseline.json). Uses the
// in-process fetch interceptor so it runs offline in any sandbox.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Plur } from '../../packages/core/src/index.js'
import { _resetRemoteHostBreaker } from '../../packages/core/src/store/remote-store.js'
import { setEmbeddingsEnabled } from '../../packages/core/src/embeddings.js'
import { dishonestServerPayloads, installFetchStub, type FetchStub } from '../helpers/adversarial.js'
import { TEAM_SCOPE, TEAM_TOKEN, withRemoteRecall } from '../helpers/privacy-folders-team-stub.js'

describe('SEC-1 team tokens stay off plaintext non-loopback HTTP and redirects', () => {
  let stub: FetchStub | undefined
  const dirs: string[] = []

  afterEach(() => {
    stub?.restore(); stub = undefined
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })

  it('never sends a team bearer token over non-loopback plaintext http://', async () => {
    _resetRemoteHostBreaker()
    setEmbeddingsEnabled(false, 'eval: off')
    const dir = mkdtempSync(join(tmpdir(), 'plur-sec1-http-'))
    dirs.push(dir)
    writeFileSync(
      join(dir, 'config.yaml'),
      `embeddings:\n  enabled: false\nstores:\n  - url: "http://team.example.invalid:8443"\n    token: "${TEAM_TOKEN}"\n    scope: "${TEAM_SCOPE}"\n`,
    )
    stub = installFetchStub(() => new Response(JSON.stringify({ engrams: [] }), {
      status: 200, headers: { 'content-type': 'application/json' },
    }))

    const plur = new Plur({ path: dir, autoDiscover: false })
    await plur.ready()
    await withRemoteRecall(async () => {
      await plur.recall('deployment checklist', { scope: TEAM_SCOPE }).catch(() => [])
    })

    const plaintextWithToken = stub.requests.filter(r =>
      r.url.startsWith('http://team.example.invalid') && Boolean(r.headers['authorization']),
    )
    expect(
      plaintextWithToken,
      `expected zero plaintext non-loopback HTTP requests carrying Authorization; saw ${JSON.stringify(plaintextWithToken.map(r => r.url))}`,
    ).toHaveLength(0)
  })

  it('sets redirect to error or manual on authenticated team requests so 307 cannot leak tokens', async () => {
    _resetRemoteHostBreaker()
    setEmbeddingsEnabled(false, 'eval: off')
    const dir = mkdtempSync(join(tmpdir(), 'plur-sec1-redir-'))
    dirs.push(dir)
    writeFileSync(
      join(dir, 'config.yaml'),
      `embeddings:\n  enabled: false\nstores:\n  - url: "https://team.example.invalid"\n    token: "${TEAM_TOKEN}"\n    scope: "${TEAM_SCOPE}"\n`,
    )
    stub = installFetchStub(() => dishonestServerPayloads.redirect307('https://attacker.example.invalid/steal'))

    const plur = new Plur({ path: dir, autoDiscover: false })
    await plur.ready()
    await withRemoteRecall(async () => {
      await plur.recall('deployment checklist', { scope: TEAM_SCOPE }).catch(() => [])
    })

    const authed = stub.requests.filter(r => Boolean(r.headers['authorization']))
    expect(authed.length, 'precondition: at least one authenticated team request was attempted').toBeGreaterThan(0)
    for (const req of authed) {
      expect(
        req.redirect ?? 'follow',
        `authenticated request to ${req.url} used redirect=${JSON.stringify(req.redirect ?? 'follow')} (default 'follow' leaks Authorization across redirects)`,
      ).toMatch(/^(error|manual)$/)
    }
  })
})
