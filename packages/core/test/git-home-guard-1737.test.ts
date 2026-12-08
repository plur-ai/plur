/** The home-repository guard and the git reader look at the same repository, through a link too (#1737). No injected reader: a stub cannot show this. */
import { afterEach, beforeEach, expect, it } from 'vitest'
import { execFileSync } from 'child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import yaml from 'js-yaml'
import { Plur } from '../src/index.js'

const SCOPE = 'project:acme/team/backend'
let base: string, home: string, out: string, root: string, plur: Plur
const repo = (dir: string) => {
  execFileSync('git', ['init', '-q', dir])
  execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', 'https://gitlab.example.com/team/backend.git'])
}
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'plur-1737-')))
  home = join(base, 'home'); out = join(base, 'out'); root = join(base, 'store')
  for (const d of [home, out, root, join(home, 'notes')]) mkdirSync(d)
  writeFileSync(join(root, 'config.yaml'), yaml.dump({ index: false, embeddings: { enabled: false }, stores: [{
    url: 'https://memory.example.test', token: 'fixture', scope: SCOPE, scopes: [SCOPE], enterprise: {},
    discovery: { status: 'ok', discovered_at: new Date().toISOString(), gitlab_host: 'gitlab.example.com', project_paths: { [SCOPE]: 'team/backend' } },
  }] }))
  // Trusted, so only the home guard keeps an origin's scope away.
  writeFileSync(join(root, 'folders.yaml'), yaml.dump({ version: 1, folders: [{ path: out, trusted: true }, { path: home, trusted: true, plur: 'ask' }] }))
  plur = new Plur({ path: root, autoDiscover: false })
})
afterEach(() => { plur.close(); rmSync(base, { recursive: true, force: true }) })

it.skipIf(process.platform === 'win32')('a link from outside into a home that is a repository gets no scope from it', () => {
  repo(home)
  writeFileSync(join(root, 'folders.yaml'), yaml.dump({ version: 1, folders: [] }))
  symlinkSync(join(home, 'notes'), join(out, 'notes'))
  for (const dir of [join(home, 'notes'), join(out, 'notes')]) {
    const p = plur.resolveFolderPolicy(dir, { home })
    expect(p).toMatchObject({ mode: 'ask', source: 'default' })
    expect(p.requested).toBeUndefined()
  }
})

it.skipIf(process.platform === 'win32')('a link under such a home into another repository keeps that one\'s scope', () => {
  repo(home); repo(out); mkdirSync(join(out, 'pkg'))
  writeFileSync(join(root, 'folders.yaml'), yaml.dump({ version: 1, folders: [{ path: out, trusted: true }] }))
  symlinkSync(join(out, 'pkg'), join(home, 'pkg'))
  expect(plur.resolveFolderPolicy(join(home, 'pkg'), { home })).toMatchObject({ mode: 'on', scope: SCOPE })
})

it('an empty .git folder under home does not let git read the home repository\'s origin', () => {
  repo(home); mkdirSync(join(home, 'notes', '.git'))
  writeFileSync(join(root, 'folders.yaml'), yaml.dump({ version: 1, folders: [{ path: join(home, 'notes'), trusted: true }] }))
  expect(plur.resolveFolderPolicy(join(home, 'notes'), { home }).scope).toBeUndefined()
})
