// release.sh, run for real in a copy of the repository where every command that
// could reach the outside (npm, pnpm, npx, gh, curl, ssh, rsync, python3, and
// git's push and fetch) is a stub that logs its call. HOME is a temp folder and
// the environment holds no credentials, so nothing can be published.
// #1087, #1012, #1089, #1255 (refuse before anything irreversible) and #1088,
// #1205, #1543 (report what happened).
import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

const ROOT = join(import.meta.dirname, '..', '..')
const VERSION = '0.99.0'
const base = mkdtempSync(join(tmpdir(), 'plur-release-run-'))
const repo = join(base, 'repo')
const bin = join(base, 'bin')
const home = join(base, 'home')
const site = join(base, 'website')
const calls = join(base, 'calls.log')
const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
const git = (...args: string[]) => execFileSync(realGit, ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: repo, stdio: 'pipe', encoding: 'utf8' })

function stub(name: string, body: string) {
  writeFileSync(join(bin, name), `#!/bin/bash\necho "${name} $*" >> "${calls}"\n${body}\n`, { mode: 0o755 })
}

const page = (version: string) => `<script>{"softwareVersion": "${version}"}</script>\n`

beforeAll(() => {
  for (const dir of [repo, bin, home, site]) mkdirSync(dir)
  // The files release.sh reads or bumps; no tests and no history.
  const tracked = execFileSync(realGit, ['ls-files', '-z', '--',
    'package.json', 'pnpm-lock.yaml', 'server.json', 'docs/KNOWN_ISSUES.md', 'scripts', 'skills', 'plugins',
    'extensions/claude-desktop', 'packages/*/package.json', 'packages/*/src/*', 'packages/hermes', 'packages/python',
    'packages/langchain/pyproject.toml',
    'packages/claw/openclaw.plugin.json', 'packages/claw/test/hello.test.ts', 'packages/mcp/test/server.test.ts',
  ], { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 26 }).split('\0').filter(f => f && existsSync(join(ROOT, f)))
  for (const file of tracked) {
    mkdirSync(dirname(join(repo, file)), { recursive: true })
    cpSync(join(ROOT, file), join(repo, file))
  }
  writeFileSync(join(repo, 'CHANGELOG.md'), `# Changelog\n\n## ${VERSION}\n\nA release.\n\n- one thing\n\n## 0.9.11\n\nThe eleventh.\n\n- eleven\n\n## 0.9.1\n\nThe first.\n\n- first\n`)
  writeFileSync(join(repo, '.gitignore'), 'node_modules\ndist\n')
  symlinkSync(join(ROOT, 'node_modules'), join(repo, 'node_modules'))
  // Steps with their own tests: the packaged smoke test, the desktop bundle,
  // the Windows gate and npm staging (its dry run is the real one).
  writeFileSync(join(repo, 'scripts/smoke-release.sh'), 'exit 0\n')
  writeFileSync(join(repo, 'scripts/smoke-install.sh'), 'exit 0\n')
  writeFileSync(join(repo, 'scripts/release-windows-gate.sh'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  writeFileSync(join(repo, 'extensions/claude-desktop/build.mjs'),
    `import { mkdirSync, writeFileSync } from 'node:fs'\nmkdirSync('extensions/claude-desktop/dist', { recursive: true })\nwriteFileSync('extensions/claude-desktop/dist/plur-${VERSION}.mcpb', '')\n`)
  cpSync(join(repo, 'scripts/release-stage-publish.sh'), join(repo, 'scripts/stage-real.sh'))
  writeFileSync(join(repo, 'scripts/release-stage-publish.sh'),
    `case " $* " in *" --dry-run "*) exec bash "$(dirname "$0")/stage-real.sh" "$@" ;; esac\necho "STAGE $*" >> "${calls}"\n`)
  git('init', '-q', '-b', 'main')

  stub('git', `case "$1" in push|fetch|ls-remote) exit 0 ;; esac\nexec "${realGit}" -c user.name=t -c user.email=t@example.com "$@"`)
  // GNU sed with the BSD \`-i ''\` form release.sh uses (RELEASING.md).
  writeFileSync(join(bin, 'sed'), `#!/bin/bash\nif [ "$1" = -i ] && [ "$2" = "" ] && /usr/bin/sed --version >/dev/null 2>&1; then shift 2; exec /usr/bin/sed -i "$@"; fi\nexec /usr/bin/sed "$@"\n`, { mode: 0o755 })
  stub('pnpm', `if [ "$1" = test ]; then printf '%b' "$STUB_TESTS"; fi`)
  stub('npm', `case "$1 $2" in
  "view $STUB_NPM_FAILS") echo "npm error code $STUB_NPM_ERROR" >&2; exit 1 ;;
  "dist-tag add") if [ "$3" = "$STUB_TAG_FAILS" ]; then echo "npm error E500 registry said no"; exit 1; fi ;;
  "install --no-save") mkdir -p node_modules/@plur-ai/core && cd node_modules/@plur-ai/core \\
    && echo '{"name":"@plur-ai/core","version":"${VERSION}","type":"module","exports":{".":"./i.js","./package.json":"./package.json"}}' > package.json \\
    && echo 'export class Plur {}' > i.js ;;
esac`)
  stub('npx', `echo ${VERSION}`)
  stub('gh', `if [ "$1" = release ] && [ -n "$STUB_GH_FAILS" ]; then echo "HTTP 502 from GitHub"; exit 1; fi`)
  stub('curl', `case "$*" in
  *plur.ai/*) echo '{"softwareVersion": "'"$STUB_LIVE"'"}' ;;
  *pypi.org/pypi/plur-memory/*) if [ -n "$STUB_NO_PLUR_AI" ]; then exit 22; fi ;;
esac`)
  stub('python3', `case "$*" in
  "-m build --version") if [ -n "$STUB_NO_BUILD" ]; then echo "No module named build" >&2; exit 1; fi; echo "build 1.3.0" ;;
  "-m twine --version") if [ "$STUB_TWINE" = none ]; then echo "No module named twine" >&2; exit 1; fi; echo "twine version $STUB_TWINE (keyring: 25.6.0)" ;;
esac`)
  for (const name of ['rsync', 'ssh', 'sleep']) stub(name, 'exit 0')
})
afterAll(() => rmSync(base, { recursive: true, force: true }))

beforeEach(() => {
  // Each run starts from the same committed tree, as Step 0 requires.
  rmSync(join(repo, 'extensions/claude-desktop/dist'), { recursive: true, force: true })
  for (const tag of git('tag').split('\n').filter(Boolean)) git('tag', '-d', tag)
  if (existsSync(join(repo, '.git/refs/heads/main'))) git('reset', '-q', '--hard', 'start')
  else { git('add', '-A'); git('commit', '-q', '-m', 'start'); git('branch', 'start') }
  git('update-ref', 'refs/remotes/origin/main', 'HEAD')
  writeFileSync(join(site, 'index.html'), page(VERSION))
  writeFileSync(calls, '')
})

function release(args: string[], env: Record<string, string> = {}) {
  const run = spawnSync('bash', [join(repo, 'scripts/release.sh'), ...args], {
    cwd: repo, encoding: 'utf8', input: '',
    env: {
      PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`, HOME: home, WEBSITE_DIR: site, DEPLOY_KEY: join(home, 'no-key'),
      PYPI_TOKEN_PLUR_HERMES: 'stub', STUB_TWINE: '6.2.0', STUB_LIVE: VERSION,
      STUB_TESTS: ' 3 failed lines in a log\\n Test Files  9 passed (9)\\n', ...env,
    },
  })
  return { status: run.status, out: run.stdout + run.stderr, calls: readFileSync(calls, 'utf8') }
}
/** Nothing that leaves the machine ran. */
const expectNothingPublished = (log: string) =>
  expect(log).not.toMatch(/^(git (push|tag|commit)|npm (dist-tag|publish|stage)|STAGE|gh |rsync|python3 -m twine upload)/m)

describe('release.sh refuses before anything irreversible', () => {
  it.each([
    ['build is missing', { STUB_NO_BUILD: '1' }, /cannot run 'build': No module named build/],
    ['twine is missing', { STUB_TWINE: 'none' }, /cannot run 'twine': No module named twine/],
    ['twine is too old', { STUB_TWINE: '6.0.1' }, /twine 6\.0 is too old/],
    ['the PyPI token is not set', { PYPI_TOKEN_PLUR_HERMES: '' }, /PYPI_TOKEN_PLUR_HERMES is not set/],
  ])('when %s (#1087)', (_label, env, message) => {
    const r = release([VERSION, '--skip-tweet'], env as Record<string, string>)
    expect(r.out).toMatch(message)
    expect(r.status).toBe(1)
    expectNothingPublished(r.calls)
    expect(r.calls).not.toMatch(/^pnpm/m) // before the build and the tests, too
  })

  it('on a second positional argument, such as `dry-run` without its dashes (#1255)', () => {
    const r = release([VERSION, 'dry-run'])
    expect(r.out).toContain("unexpected argument 'dry-run'")
    expect(r.status).toBe(1)
    expect(r.calls).toBe('')
  })

  it('when the website is stale, in a dry run too (#1089)', () => {
    writeFileSync(join(site, 'index.html'), page('0.98.0'))
    const r = release([VERSION, '--skip-tweet', '--dry-run'])
    expect(r.out).toContain('softwareVersion=0.98.0, expected 0.99.0')
    expect(r.status).toBe(1)
    expectNothingPublished(r.calls)
  })

  it('when the website folder has no index.html, and says that (#1012)', () => {
    rmSync(join(site, 'index.html'))
    const r = release([VERSION, '--skip-tweet'])
    expect(r.out).toContain('exists but has no index.html')
    expect(r.out).not.toContain('Website dir not found')
    expect(r.status).toBe(1)
    expectNothingPublished(r.calls)
  })

  it('when there is no deploy key and the live site is behind (#1012)', () => {
    const r = release([VERSION, '--skip-tweet'], { STUB_LIVE: '0.98.0' })
    expect(r.out).toMatch(/No deploy key at .*plur\.ai serves 0\.98\.0, not 0\.99\.0/)
    expect(r.status).toBe(1)
    expectNothingPublished(r.calls)
  })

  it.each([
    ['a package name npm has never seen', 'E404', /@plur-ai\/plur is not on npm yet/],
    ['npm that does not answer', 'ENOTFOUND', /@plur-ai\/plur: npm did not answer: .*ENOTFOUND/],
  ])('on %s, in a dry run too', (_label, error, message) => {
    const r = release([VERSION, '--skip-tweet', '--dry-run'], { STUB_NPM_FAILS: '@plur-ai/plur', STUB_NPM_ERROR: error })
    expect(r.out).toMatch(message)
    expect(r.out).toContain('✓ @plur-ai/core@0.99.0 available')
    expect(r.status).toBe(1)
    expectNothingPublished(r.calls)
  })

  it('when tests fail, with the number it decided on; or when the test run died early (#1205)', () => {
    const failed = release([VERSION, '--skip-tweet'], { STUB_TESTS: ' FAIL  a.test.ts > x\\n FAIL  b.test.ts > y\\n Test Files  2 failed (9)\\n' })
    expect(failed.out).toContain('Tests: 2 unexpected failure(s)')
    expect(failed.status).toBe(1)
    const died = release([VERSION, '--skip-tweet', '--dry-run'], { STUB_TESTS: 'Killed\\n' })
    expect(died.out).toContain('ended without a summary')
    expect(died.status).toBe(1)
    expectNothingPublished(failed.calls + died.calls)
  })
})

describe('release.sh and the Python packages', () => {
  // plur-hermes imports from plur-memory, and plur-langchain calls its newer methods. Both must
  // require the plur-memory of the release, and plur-hermes may reach PyPI only after it.
  it('raises the plur-memory minimum of plur-hermes and plur-langchain to the release', () => {
    const r = release([VERSION, '--skip-tweet', '--dry-run'])
    expect(r.status, r.out).toBe(0)
    for (const pkg of ['hermes', 'langchain']) {
      expect(readFileSync(join(repo, `packages/${pkg}/pyproject.toml`), 'utf8')).toContain(`"plur-memory>=${VERSION}"`)
    }
  })

  it('uploads plur-hermes only once plur-memory at that version is on PyPI', () => {
    const r = release([VERSION, '--skip-tweet'])
    expect(r.status, r.out).toBe(0)
    const asked = r.calls.indexOf(`pypi.org/pypi/plur-memory/${VERSION}/json`)
    const uploaded = r.calls.indexOf('python3 -m twine upload')
    expect(asked).toBeGreaterThan(-1)
    expect(uploaded).toBeGreaterThan(asked)
    expect(r.out).not.toContain('STILL TO DO — PyPI')
  })

  it('without plur-memory on PyPI it uploads nothing to PyPI, finishes the rest and says what is left', () => {
    const r = release([VERSION, '--skip-tweet'], { STUB_NO_PLUR_AI: '1' })
    expect(r.status, r.out).toBe(0)
    expect(r.calls).not.toContain('python3 -m twine upload')
    expect(r.calls).toMatch(/^gh release create/m)
    expect(r.out).toContain(`gh workflow run publish-python.yml --repo plur-ai/plur --ref v${VERSION}`)
    expect(r.out).toMatch(/STILL TO DO — PyPI: plur-memory 0\.99\.0 is not on PyPI, so plur-hermes 0\.99\.0 was not uploaded/)
    expect(r.out).not.toContain(`PyPI: plur-hermes==${VERSION}`)
  })
})

describe('release.sh reports what happened', () => {
  it('a green dry run prints 0 failures and the staging plan, and publishes nothing (#1205)', () => {
    const r = release([VERSION, '--skip-tweet', '--dry-run'])
    expect(r.status, r.out).toBe(0)
    expect(r.out).toContain('Tests: 0 unexpected failure(s)')
    expect(r.out).toMatch(/npm stage publish/)
    expect(r.out).toContain('✓ @plur-ai/core@0.99.0 available')
    expectNothingPublished(r.calls)
    // core's loader refuses an extension whose code version differs from its package (#2088).
    for (const ext of ['ext-graph', 'ext-harness-audit', 'ext-importers', 'ext-meta']) {
      expect(readFileSync(join(repo, 'packages', ext, 'src/version.ts'), 'utf8'), ext).toContain(`export const VERSION = '${VERSION}'`)
    }
  })

  it('a full run ends with every published package and the website', () => {
    const r = release([VERSION, '--skip-tweet'])
    expect(r.status, r.out).toBe(0)
    expect(r.out).toMatch(/npm: .*core@0\.99\.0.*claw@0\.99\.0.*dsh@0\.99\.0.*opencode@0\.99\.0/)
    expect(r.out.trimEnd().split('\n').at(-1)).toBe('  Website: https://plur.ai (0.99.0)')
  })

  it('--no-website: the last line names the pending deploy (#1089)', () => {
    const r = release([VERSION, '--skip-tweet', '--no-website'])
    expect(r.status, r.out).toBe(0)
    expect(r.out.trimEnd().split('\n').at(-1)).toMatch(/STILL TO DO — website: plur\.ai was not deployed/)
  })

  it('the pending deploy is repeated right before the tweet (#1089)', () => {
    const lines = readFileSync(join(ROOT, 'scripts/release.sh'), 'utf8').split('\n')
    const post = lines.lastIndexOf('  post_tweet_pair')
    expect(lines.slice(post - 3, post).join('\n')).toContain('WEBSITE PENDING: $WEBSITE_PENDING')
  })

  it('a failed `npm dist-tag` names the package, shows npm\'s output and stops (#1088)', () => {
    const r = release([VERSION, '--skip-tweet'], { STUB_TAG_FAILS: `@plur-ai/cli@${VERSION}` })
    expect(r.status).toBe(1)
    expect(r.out).toContain('E500 registry said no')
    expect(r.out).toContain('could not move @plur-ai/cli@0.99.0 to @latest')
    expect(r.calls).not.toContain('@plur-ai/mcp@0.99.0 latest')
  })

  it('a failed `gh release create` says so, with gh\'s output (#1088)', () => {
    const r = release([VERSION, '--skip-tweet'], { STUB_GH_FAILS: '1' })
    expect(r.status).toBe(1)
    expect(r.out).toContain('HTTP 502 from GitHub')
    expect(r.out).toContain('gh release create failed for v0.99.0')
  })

  it('0.9.1 takes the 0.9.1 section, with 0.9.11 above it (#1543)', () => {
    const r = release(['0.9.1', '--preview-tweet'])
    expect(r.out).toContain('The first.')
    expect(r.out).not.toContain('The eleventh.')
  })
})
