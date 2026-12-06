// Owner decision (0.24.0): every PLUR package ships at one version. The
// adapters (claw, dsh, opencode) carry core's version, and a release bumps and
// publishes them with core unless a different version is passed explicitly.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = join(import.meta.dirname, '..', '..')
const read = (path: string) => readFileSync(join(ROOT, path), 'utf8')
const version = (pkg: string): string => JSON.parse(read(`packages/${pkg}/package.json`)).version
const core = version('core')

describe('every package is at core version', () => {
  it.each(['plur', 'cli', 'mcp', 'claw', 'dsh', 'opencode'])('@plur-ai/%s', (pkg) => {
    expect(version(pkg)).toBe(core)
  })
})

describe('release.sh releases the adapters at the release version by default', () => {
  const script = read('scripts/release.sh')
  it.each(['CLAW_VERSION', 'DSH_VERSION', 'OPENCODE_VERSION'])('%s defaults to $VERSION', (v) => {
    expect(script).toContain(`${v}="\${${v}:-$VERSION}"`)
  })
  it('sets the defaults after the --tweet-only conflict check, which must still see only explicit flags', () => {
    const conflict = script.indexOf('must be used alone')
    const firstDefault = script.indexOf('CLAW_VERSION="${CLAW_VERSION:-$VERSION}"')
    expect(conflict).toBeGreaterThan(0)
    expect(firstDefault).toBeGreaterThan(conflict)
  })
})
