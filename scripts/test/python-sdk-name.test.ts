// The Python SDK's name on PyPI. It cannot be `plur-ai`: PyPI refuses that name as too
// similar to the existing project `plural` (it ignores separators and reads i, l and 1 as
// one character), so nothing that depends on `plur-ai` can be installed from PyPI. The SDK
// is published as `plur-memory`; its import name stays `plur_ai`. Every place that names the
// package for pip has to agree with packages/python/pyproject.toml, or a release uploads a
// plugin whose dependency does not exist.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = join(import.meta.dirname, '..', '..')
const read = (path: string) => readFileSync(join(ROOT, path), 'utf8')
const sdkName = /^name\s*=\s*"([^"]+)"/m.exec(read('packages/python/pyproject.toml'))?.[1] ?? ''

describe('the Python SDK has one name on PyPI, and it is one PyPI accepts', () => {
  it('packages/python is published as plur-memory, not as plur-ai', () => {
    expect(sdkName).toBe('plur-memory')
  })

  it.each(['hermes', 'langchain'])('plur-%s depends on the SDK by that name, and on no other plur package', (pkg) => {
    const pyproject = read(`packages/${pkg}/pyproject.toml`)
    expect(pyproject).toContain(`"${sdkName}>=`)
    expect(pyproject).not.toMatch(/"plur-ai\s*[>=<~!]/)
  })

  it('release.sh raises that dependency and waits for that project on PyPI', () => {
    const script = read('scripts/release.sh')
    expect(script).toContain(`s/\\"${sdkName}>=[^\\"]*\\"/\\"${sdkName}>=$VERSION\\"/`)
    expect(script).toContain(`https://pypi.org/pypi/${sdkName}/$VERSION/json`)
    expect(script).not.toMatch(/pypi\.org\/(pypi|project)\/plur-ai\//)
    expect(script).not.toContain('"plur-ai>=')
  })

  it('the publish workflow and the release guide name that project', () => {
    expect(read('.github/workflows/publish-python.yml')).toContain(`project "${sdkName}"`)
    const guide = read('RELEASING.md')
    expect(guide).toContain(`https://pypi.org/project/${sdkName}/<version>/`)
    expect(guide).not.toMatch(/project `plur-ai`/)
  })

  it.each([
    'README.md', 'packages/python/README.md', 'packages/python/examples/langchain_memory.py',
    'packages/python/examples/llamacpp_memory.py', 'packages/hermes/README.md', 'packages/langchain/README.md',
  ])('%s tells nobody to pip install plur-ai', (path) => {
    // Without the addresses: the GitHub organisation in a git install line is still plur-ai.
    const text = read(path).replace(/https?:\/\/\S+/g, '')
    expect(text).not.toMatch(/pip install[^\n]*\bplur-ai\b/)
  })

  it('the import name is unchanged', () => {
    expect(read('packages/python/pyproject.toml')).toMatch(/plur_ai/)
    expect(read('packages/hermes/plur_hermes/bridge.py')).toContain('from plur_ai.bridge import')
  })
})
