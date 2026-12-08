/**
 * One config writer: `updateConfigFile` (#1220, #1934).
 *
 * Every change to config.yaml is one read-modify-write under the config lock:
 * the file is read again from disk, the change is applied to the raw document
 * (so keys this version does not know stay), the result is checked, and the
 * file is replaced atomically and owner-only. The stores list, discovery, the
 * dismissed scopes, the provenance identity, the schema version and duplicate
 * removal all go through it.
 *
 * What must break for these to fail: a writer that rebuilds the file from its
 * parsed config (unknown keys are lost); a writer that writes from what it
 * holds in memory (another writer's change is lost); a write that goes ahead
 * after the change threw or made the config invalid; a file left readable by
 * other accounts.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { spawn } from 'child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'fs'
import { dirname, join, relative } from 'path'
import { tmpdir } from 'os'
import { fileURLToPath, pathToFileURL } from 'url'
import yaml from 'js-yaml'
import ts from 'typescript'
import { Plur, updateConfigFile } from '../src/index.js'
import { setSchemaVersion } from '../src/migrations/runner.js'
import { removePrimaryStoreEntries } from '../src/store-duplicates.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const dirs: string[] = []
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function home(config?: Record<string, unknown> | string): { dir: string; file: string } {
  const dir = mkdtempSync(join(tmpdir(), 'plur-config-writer-'))
  dirs.push(dir)
  const file = join(dir, 'config.yaml')
  if (config !== undefined) writeFileSync(file, typeof config === 'string' ? config : yaml.dump(config, { noRefs: true }), { mode: 0o600 })
  return { dir, file }
}
const onDisk = (file: string) => yaml.load(readFileSync(file, 'utf8')) as Record<string, any>
const quiet = () => vi.spyOn(console, 'error').mockImplementation(() => {})

/** Keys this version does not know: one top-level, one inside a known block, one inside a store entry. */
function withUnknownKeys(dir: string): Record<string, unknown> {
  return {
    index: false,
    future_block: { a: 1, list: [1, 2], nested: { deep: true } },
    injection: { spread_cap: 4, future_knob: 'kept' },
    dedup: { mode: 'cosine', future_dedup_key: 7 },
    stores: [{ path: join(dir, 'team.yaml'), scope: 'project:writer-a', future_store_key: 'kept' }],
  }
}
function expectUnknownKeysKept(file: string): void {
  const doc = onDisk(file)
  expect(doc.future_block).toEqual({ a: 1, list: [1, 2], nested: { deep: true } })
  expect(doc.injection).toEqual({ spread_cap: 4, future_knob: 'kept' })
  expect(doc.dedup).toEqual({ mode: 'cosine', future_dedup_key: 7 })
  expect(doc.stores.find((s: any) => s.scope === 'project:writer-a')).toMatchObject({ future_store_key: 'kept' })
}

type Internals = { _updateRawStores(mutate: (raw: unknown[]) => boolean, authority: { kind: 'caller'; actor: 'owner' }): void }

/** The writers of config.yaml: each makes one change through its own entry point. */
const WRITERS: Array<{ name: string; write(dir: string, file: string): void; landed(doc: Record<string, any>): void }> = [
  {
    name: 'the stores list (addStore → persistStores)',
    write: dir => { new Plur({ path: dir, autoDiscover: false, actor: 'owner' }).addStore(join(dir, 'second.yaml'), 'project:writer-b') },
    landed: doc => expect(doc.stores.map((s: any) => s.scope)).toEqual(['project:writer-a', 'project:writer-b']),
  },
  {
    name: 'discovery (_updateRawStores)',
    write: dir => {
      const plur = new Plur({ path: dir, autoDiscover: false, actor: 'owner' }) as unknown as Internals
      plur._updateRawStores(raw => { (raw[0] as Record<string, unknown>).description = 'set by discovery'; return true }, { kind: 'caller', actor: 'owner' })
    },
    landed: doc => expect(doc.stores[0].description).toBe('set by discovery'),
  },
  {
    name: 'the dismissed scopes (dismissScope)',
    write: dir => { new Plur({ path: dir, autoDiscover: false }).dismissScope('group:acme/noise') },
    landed: doc => expect(doc.dismissed_scopes).toEqual(['group:acme/noise']),
  },
  {
    name: 'the provenance identity (setIdentity)',
    write: dir => { new Plur({ path: dir, autoDiscover: false }).setIdentity('local:alice') },
    landed: doc => expect(doc.provenance).toEqual({ identity: 'local:alice' }),
  },
  {
    name: 'the schema version (setSchemaVersion)',
    write: (_dir, file) => setSchemaVersion(file, 3),
    landed: doc => expect(doc.schema_version).toBe(3),
  },
  {
    name: 'updateConfigFile itself',
    write: (_dir, file) => { updateConfigFile(file, doc => { doc.auto_learn = false }) },
    landed: doc => expect(doc.auto_learn).toBe(false),
  },
]

describe('keys this version does not know survive every writer', () => {
  for (const w of WRITERS) {
    it(`${w.name}: an unknown top-level key and an unknown key inside a known block are kept`, () => {
      const { dir, file } = home()
      writeFileSync(file, yaml.dump(withUnknownKeys(dir), { noRefs: true }))
      quiet()
      w.write(dir, file)
      w.landed(onDisk(file))
      expectUnknownKeysKept(file)
    })
  }

  it('duplicate removal (removePrimaryStoreEntries) keeps them too, and every other byte', () => {
    const { dir, file } = home()
    const primary = join(dir, 'engrams.yaml')
    const text = `# my settings\nfuture_block:\n  a: 1\ninjection:\n  future_knob: kept\nstores:\n  - path: ${primary}\n    scope: project:dup\n  - path: ${join(dir, 'team.yaml')}\n    scope: project:writer-a\n`
    writeFileSync(file, text)
    expect(removePrimaryStoreEntries(file, primary)).toHaveLength(1)
    expect(readFileSync(file, 'utf8')).toBe(text.replace(`  - path: ${primary}\n    scope: project:dup\n`, ''))
  })
})

describe('two writers both land', () => {
  it('two engine instances: neither writes from what it held in memory', () => {
    const { dir, file } = home({ index: false })
    quiet()
    // Both loaded the same file before either wrote.
    const a = new Plur({ path: dir, autoDiscover: false, actor: 'owner' })
    const b = new Plur({ path: dir, autoDiscover: false, actor: 'owner' })
    a.dismissScope('group:acme/one')
    b.dismissScope('group:acme/two')
    a.addStore(join(dir, 'a.yaml'), 'project:from-a')
    b.addStore(join(dir, 'b.yaml'), 'project:from-b')
    a.setIdentity('local:alice')
    b.dismissScope('group:acme/three')
    setSchemaVersion(file, 2)
    a.dismissScope('group:acme/four')

    const doc = onDisk(file)
    expect(doc.dismissed_scopes).toEqual(['group:acme/four', 'group:acme/one', 'group:acme/three', 'group:acme/two'])
    expect(doc.stores.map((s: any) => s.scope)).toEqual(['project:from-a', 'project:from-b'])
    expect(doc.provenance).toEqual({ identity: 'local:alice' })
    expect(doc.schema_version).toBe(2)
    // Each instance sees the other's change after its own write.
    expect(a.getDismissedScopes()).toEqual(doc.dismissed_scopes)
  })

  it('reofferScopes still clears the list, whatever another instance added', () => {
    const { dir, file } = home({ index: false })
    quiet()
    const a = new Plur({ path: dir, autoDiscover: false })
    const b = new Plur({ path: dir, autoDiscover: false })
    a.dismissScope('group:acme/one')
    b.reofferScopes()
    expect(onDisk(file).dismissed_scopes).toEqual([])
  })

  it('two processes writing at the same time: every change of both is in the file', async () => {
    const { dir, file } = home({ index: false, stores: [] })
    const N = 12
    // Outside the repository, so it is a writer process and nothing else: it
    // imports core's source by absolute path and waits for the start signal.
    const worker = join(dir, 'writer.mts')
    writeFileSync(worker, [
      `import { existsSync, writeFileSync } from 'node:fs'`,
      `import { updateConfigFile } from ${JSON.stringify(pathToFileURL(join(HERE, '..', 'src', 'config.ts')).href)}`,
      `const [file, id, n, go] = process.argv.slice(2)`,
      `writeFileSync(go + '.ready-' + id, '')`,
      `while (!existsSync(go)) await new Promise(r => setTimeout(r, 5))`,
      `for (let i = 0; i < Number(n); i++) updateConfigFile(file, doc => { doc['writer_' + id + '_' + i] = i })`,
    ].join('\n'))
    const go = join(dir, 'go')
    const tsx = join(HERE, '..', 'node_modules', '.bin', 'tsx')
    const run = (id: string) => new Promise<void>((resolve, reject) => {
      const chunks: Buffer[] = []
      const child = spawn(tsx, [worker, file, id, String(N), go], { cwd: join(HERE, '..'), stdio: ['ignore', 'ignore', 'pipe'] })
      child.stderr.on('data', c => chunks.push(c))
      child.on('error', reject)
      child.on('close', code => code === 0 ? resolve() : reject(new Error(`writer ${id} exited ${code}: ${Buffer.concat(chunks).toString('utf8')}`)))
    })
    const done = Promise.all([run('a'), run('b')])
    const deadline = Date.now() + 90_000
    while (!(existsSync(`${go}.ready-a`) && existsSync(`${go}.ready-b`))) {
      if (Date.now() > deadline) throw new Error('the writer processes did not start')
      await new Promise(r => setTimeout(r, 20))
    }
    writeFileSync(go, '')
    await done

    const doc = onDisk(file)
    for (const id of ['a', 'b']) for (let i = 0; i < N; i++) expect(doc[`writer_${id}_${i}`], `writer_${id}_${i}`).toBe(i)
    expect(doc.index).toBe(false)
    expect(existsSync(`${file}.lock`)).toBe(false)
  }, 180_000)
})

describe('a change that fails leaves the file as it was', () => {
  const TEXT = '# hand-written\nindex: false\nscope_routing:\n  match_threshold: 0.8   # tightened\nfuture_block: {a: 1}\n'

  it('a mutate that throws: the file is byte-identical and the error is the mutate\'s', () => {
    const { file } = home(TEXT)
    expect(() => updateConfigFile(file, doc => { doc.auto_learn = false; throw new Error('changed my mind') })).toThrow('changed my mind')
    expect(readFileSync(file, 'utf8')).toBe(TEXT)
    expect(existsSync(`${file}.lock`)).toBe(false)
  })

  for (const [name, mutate] of [
    ['a block of the wrong type', (doc: Record<string, unknown>) => { doc.pinning = 'deny' }],
    ['an out-of-range value', (doc: Record<string, unknown>) => { doc.scope_routing = { match_threshold: 7 } }],
    ['a store entry that would be dropped at load', (doc: Record<string, unknown>) => { doc.stores = [{ scope: 'project:no-path-or-url' }] }],
    ['a stores list that is not a list', (doc: Record<string, unknown>) => { doc.stores = 'nope' }],
  ] as const) {
    it(`a mutate that makes the config invalid (${name}) is refused: the file is byte-identical`, () => {
      const { file } = home(TEXT)
      expect(() => updateConfigFile(file, mutate)).toThrow(/Nothing was changed/)
      expect(readFileSync(file, 'utf8')).toBe(TEXT)
    })
  }

  it('the refusal names the key and never the value', () => {
    const { file } = home(TEXT)
    let message = ''
    try { updateConfigFile(file, doc => { doc.registry_url = 'hunter2-not-a-url' }) } catch (err) { message = (err as Error).message }
    expect(message).toContain('registry_url')
    expect(message).not.toContain('hunter2')
  })

  it('something already invalid in the file does not block a change elsewhere', () => {
    const { dir, file } = home('index: false\nscope_routing:\n  match_threshold: 2\npinning: deny\n')
    quiet()
    new Plur({ path: dir, autoDiscover: false }).setIdentity('local:alice')
    const doc = onDisk(file)
    expect(doc.provenance).toEqual({ identity: 'local:alice' })
    // What the owner wrote is left for them to fix, not rewritten.
    expect(doc.scope_routing).toEqual({ match_threshold: 2 })
    expect(doc.pinning).toBe('deny')
  })

  it('YAML that cannot be parsed is never written over, by any writer', () => {
    const BROKEN = 'index: false\nstores: [unclosed\n'
    for (const w of WRITERS) {
      const { dir, file } = home(BROKEN)
      quiet()
      expect(() => w.write(dir, file), w.name).toThrow()
      expect(readFileSync(file, 'utf8'), w.name).toBe(BROKEN)
    }
  })

  it('an edit of the text is written as given when it reads back as the change, and refused when it does not', () => {
    const { file } = home(TEXT)
    // Not the change that was made: refused, nothing written.
    expect(() => updateConfigFile(file, doc => { doc.auto_learn = false }, { render: before => before })).toThrow(/Nothing was changed/)
    expect(readFileSync(file, 'utf8')).toBe(TEXT)
    // The same change, as text that keeps the comments.
    updateConfigFile(file, doc => { doc.auto_learn = false }, { render: before => `${before}auto_learn: false\n` })
    expect(readFileSync(file, 'utf8')).toBe(`${TEXT}auto_learn: false\n`)
  })

  it('a mutate that returns false writes nothing, and creates no file', () => {
    const { file } = home(TEXT)
    const before = statSync(file).mtimeMs
    expect(updateConfigFile(file, () => false).wrote).toBe(false)
    expect(readFileSync(file, 'utf8')).toBe(TEXT)
    expect(statSync(file).mtimeMs).toBe(before)

    const fresh = home()
    expect(updateConfigFile(fresh.file, () => false).wrote).toBe(false)
    expect(existsSync(fresh.file)).toBe(false)
  })
})

describe('what a write leaves behind', () => {
  it('returns the new config, as a load of the file would', () => {
    const { file } = home({ index: false })
    const r = updateConfigFile(file, doc => { doc.unscoped_default = 'local' })
    expect(r.wrote).toBe(true)
    expect(r.config.unscoped_default).toBe('local')
    expect(r.config.index).toBe(false)
    expect(r.issues).toEqual([])
    expect(r.after).toBe(readFileSync(file, 'utf8'))
  })

  it.skipIf(process.platform === 'win32')('the file stays owner-only: 0600 stays 0600, a wider file is tightened, a new file is born 0600', () => {
    const mode = (f: string) => statSync(f).mode & 0o777
    const { file } = home({ index: false })
    quiet()
    updateConfigFile(file, doc => { doc.auto_learn = false })
    expect(mode(file)).toBe(0o600)
    chmodSync(file, 0o644)
    updateConfigFile(file, doc => { doc.auto_learn = true })
    expect(mode(file)).toBe(0o600)

    const fresh = home()
    updateConfigFile(fresh.file, doc => { doc.auto_learn = false })
    expect(mode(fresh.file)).toBe(0o600)
    expect(onDisk(fresh.file)).toEqual({ auto_learn: false })
  })

  it('a token given by environment-variable reference is written as the reference, never the token', () => {
    const VAR = 'PLUR_TEST_STO6_TOKEN'
    const TOKEN = 'plur_sk_sto6-never-on-disk'
    vi.stubEnv(VAR, TOKEN)
    const { dir, file } = home({ index: false, stores: [{ url: 'https://plur.example.com', token_env: VAR, scope: 'group:acme/eng', shared: true }] })
    quiet()

    const r = updateConfigFile(file, doc => { doc.auto_learn = false })
    // In memory the token is resolved; on disk only the reference.
    expect(r.config.stores?.[0]).toMatchObject({ token_env: VAR, token: TOKEN })
    expect(readFileSync(file, 'utf8')).not.toContain(TOKEN)
    expect(r.after).not.toContain(TOKEN)

    // And through the engine's writers, which hold the resolved token in memory.
    const plur = new Plur({ path: dir, autoDiscover: false, actor: 'owner' })
    plur.addStore(join(dir, 'local.yaml'), 'project:writer-local')
    plur.setIdentity('local:alice')
    plur.dismissScope('group:acme/noise')
    setSchemaVersion(file, 1)
    const text = readFileSync(file, 'utf8')
    expect(text).not.toContain(TOKEN)
    expect(onDisk(file).stores[0]).toMatchObject({ url: 'https://plur.example.com', token_env: VAR, scope: 'group:acme/eng', shared: true })
    expect(onDisk(file).stores[0]).not.toHaveProperty('token')
  })
})

describe('one place writes config.yaml, and one place takes its lock', () => {
  const SRC = join(HERE, '..', 'src')
  const sources = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const p = join(dir, e.name)
    return e.isDirectory() ? sources(p) : p.endsWith('.ts') && !p.endsWith('.d.ts') ? [p] : []
  })
  /** `file#function` of every call whose callee matches. */
  function calls(callee: RegExp, arg?: RegExp): string[] {
    const found: string[] = []
    for (const path of sources(SRC)) {
      const rel = relative(SRC, path).split('\\').join('/')
      const sf = ts.createSourceFile(rel, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true)
      const visit = (n: ts.Node, fn: string) => {
        let name = fn
        if ((ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n) || ts.isPropertyAssignment(n)) && n.name) name = n.name.getText(sf)
        if (ts.isCallExpression(n) && callee.test(n.expression.getText(sf)) && (!arg || arg.test(n.arguments[0]?.getText(sf) ?? ''))) found.push(`${rel}#${name}`)
        ts.forEachChild(n, ch => visit(ch, name))
      }
      visit(sf, '')
    }
    return found
  }

  it('writeConfigFile is called by updateConfigFile and nowhere else in core', () => {
    expect(calls(/(^|\.)writeConfigFile$/)).toEqual(['config.ts#updateConfigFile'])
  })

  it('the config lock is taken by updateConfigFile and nowhere else in core', () => {
    expect(calls(/(^|\.)withLock$/, /config/i)).toEqual(['config.ts#updateConfigFile'])
  })
})
