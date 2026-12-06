// A save that ends up queued says so once (#1703).
import { afterEach, beforeEach, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { builtCliPath } from './helpers/built-cli.js'
import { isolatedHomeEnv } from './helpers/isolated-env.js'
import { runInPty } from './helpers/pty.js'
import { ownerShellEnv, ptyAvailable } from './owner-shell-env.js'

let home: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'plur-1703-'))
  mkdirSync(join(home, '.plur'))
  // Nothing listens on port 9.
  writeFileSync(join(home, '.plur', 'config.yaml'), 'embeddings:\n  enabled: false\nindex: false\nstores:\n  - url: http://127.0.0.1:9\n    token: t\n    scope: group:acme/eng\n')
})
afterEach(() => rmSync(home, { recursive: true, force: true }))

it.skipIf(!ptyAvailable)('the text output of a queued save names the reason once', async () => {
  const r = await runInPty([process.execPath, builtCliPath(join(__dirname, '..')), 'learn', 'Deploys need a tag', '--scope', 'group:acme/eng'], {
    env: ownerShellEnv({ ...isolatedHomeEnv(home), PLUR_DISABLE_EMBEDDINGS: '1' }), cwd: home,
  })
  expect(r.status, r.output).toBe(0)
  expect(r.output.match(/queued for group:acme\/eng/gi), r.output).toHaveLength(1)
  expect(r.output).toContain('Queued in the outbox:')
  expect(r.output).not.toContain('Saved:')
}, 60_000)
