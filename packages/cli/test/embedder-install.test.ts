/**
 * The embedding library is installed by `plur init` into ~/.plur/embedder, from
 * a lockfile with exact versions and hashes, without running package scripts
 * (#1194, #1227). npm is a stand-in here; the real install is exercised by
 * scripts/smoke-release.sh.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

// This workspace has the library as a dev dependency; an installed PLUR does not.
vi.mock('@plur-ai/core', async importOriginal => {
  const core = await importOriginal<typeof import('@plur-ai/core')>()
  return {
    ...core,
    embeddingLibrary: () => {
      const version = core.installedEmbedderVersion()
      const path = version && join(core.embedderHome(), version, 'node_modules', '@huggingface', 'transformers', 'dist', 'transformers.node.mjs')
      return path && existsSync(path) ? { source: 'embedder', path } : null
    },
  }
})
const { embedderSpec, installEmbedder } = await import('../src/lib/embedder-install.js')

let home: string
const saved = { ...process.env }
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'plur-embedder-'))
  Object.assign(process.env, { HOME: home, USERPROFILE: home })
  for (const k of ['PLUR_OFFLINE', 'HF_HUB_OFFLINE', 'TRANSFORMERS_OFFLINE']) delete process.env[k]
})
afterEach(() => {
  // Key by key: os.homedir() reads the real environment, which a replaced process.env no longer is.
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]
  Object.assign(process.env, saved)
  rmSync(home, { recursive: true, force: true })
})

const dir = () => join(home, '.plur', 'embedder')
/** An npm that records how it was called and "installs" native builds for `targets`. */
function fakeNpm(targets = [`${process.platform}/${process.arch}`, 'win32/ia32', 'linux/mips'], fail = ''): () => { args: string[]; env: Record<string, string>; lock: string } {
  const cli = join(home, 'npm-cli.js'), log = join(home, 'npm.json')
  writeFileSync(cli, `
    const fs = require('fs'), path = require('path')
    fs.writeFileSync(${JSON.stringify(log)}, JSON.stringify({ args: process.argv.slice(2), env: process.env, lock: fs.readFileSync('package-lock.json', 'utf8') }))
    if (${JSON.stringify(fail)}) { console.error(${JSON.stringify(fail)}); process.exit(1) }
    const put = (f, t) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, t) }
    put('node_modules/@huggingface/transformers/dist/transformers.node.mjs', '')
    put('node_modules/onnxruntime-node/package.json', '{"main":"dist/index.js"}')
    put('node_modules/onnxruntime-node/dist/index.js', '')
    for (const t of ${JSON.stringify(targets)}) put('node_modules/onnxruntime-node/bin/napi-v6/' + t + '/onnxruntime_binding.node', '')
  `)
  process.env.npm_execpath = cli
  return () => JSON.parse(readFileSync(log, 'utf8'))
}

describe('what is installed', () => {
  it.each([['linux', 'x64', '1.30.0'], ['darwin', 'arm64', '1.30.0'], ['win32', 'x64', '1.30.0'], ['darwin', 'x64', '1.23.2']] as const)('%s-%s: exact versions, every one with a hash', (platform, arch, runtime) => {
    const { manifest, lock } = embedderSpec(platform, arch)
    for (const v of Object.values({ ...JSON.parse(manifest).dependencies })) expect(v).toMatch(/^\d+\.\d+\.\d+$/)
    const packages = Object.entries<any>(JSON.parse(lock).packages).filter(([path]) => path !== '')
    expect(packages.length).toBeGreaterThan(10)
    for (const [path, p] of packages) {
      expect(p.integrity, path).toMatch(/^sha512-/)
      expect(p.resolved, path).toMatch(/^https:\/\/registry\.npmjs\.org\//)
    }
    const at = (name: string) => JSON.parse(lock).packages[`node_modules/${name}`]
    expect(at('onnxruntime-node').version).toBe(runtime)
    // The 130 MB browser runtime is replaced by a package that is needed anyway.
    expect(at('onnxruntime-web').name).toBe('onnxruntime-common')
  })

  it('the library version is the one this repository tests with', () => {
    const core = JSON.parse(readFileSync(join(__dirname, '..', '..', 'core', 'node_modules', '@huggingface', 'transformers', 'package.json'), 'utf8'))
    expect(JSON.parse(embedderSpec().manifest).dependencies['@huggingface/transformers']).toBe(core.version)
  })
})

describe('installEmbedder', () => {
  it('runs npm ci with scripts off, in a folder of its own, and keeps only this machine\'s runtime', async () => {
    process.env.npm_config_global = 'true'
    process.env.npm_config_registry = 'https://npm.corp.example/'
    const call = fakeNpm()
    expect(await installEmbedder()).toBe(`installed in ${dir()}`)
    expect(call().args[0]).toBe('ci')
    expect(call().args).toContain('--ignore-scripts')
    expect(call().lock).toBe(embedderSpec().lock)
    expect(call().env.npm_config_global).toBeUndefined()
    expect(call().env.npm_config_registry).toBe('https://npm.corp.example/')
    const { version } = embedderSpec()
    expect(readdirSync(dir()).sort()).toEqual([version, 'current.json'].sort())
    expect(readdirSync(join(dir(), version, 'node_modules', 'onnxruntime-node', 'bin', 'napi-v6'))).toEqual([process.platform])
    rmSync(join(home, 'npm.json'))
    expect(await installEmbedder()).toBe(`already installed in ${dir()}`)
    expect(existsSync(join(home, 'npm.json'))).toBe(false)
  })

  it('an upgrade replaces the old version and keeps the downloaded model', async () => {
    mkdirSync(join(dir(), '0123456789ab'), { recursive: true })
    mkdirSync(join(dir(), 'models', 'm'), { recursive: true })
    fakeNpm()
    await installEmbedder()
    expect(readdirSync(dir()).sort()).toEqual([embedderSpec().version, 'current.json', 'models'].sort())
  })

  it('a failed download says why and that search is keyword only, and leaves nothing half-installed', async () => {
    fakeNpm([], 'npm error code EINTEGRITY')
    expect(await installEmbedder()).toBe('not installed (code EINTEGRITY); search is keyword only; run `plur init` again to retry')
    expect(readdirSync(dir())).toEqual([])
  })

  it('a platform the runtime has no build for is named', async () => {
    fakeNpm(['win32/ia32'])
    expect(await installEmbedder()).toContain(`not available on ${process.platform}-${process.arch}`)
    expect(readdirSync(dir())).toEqual([])
  })

  it('offline, or asked not to: npm is not started', async () => {
    fakeNpm()
    expect(await installEmbedder({ skip: '--no-embedder' })).toBe('skipped (--no-embedder); search is keyword only')
    process.env.PLUR_OFFLINE = '1'
    expect(await installEmbedder()).toContain('not installed (offline)')
    expect(existsSync(join(home, 'npm.json'))).toBe(false)
  })

  it('only plur init can start it: no hook, no other command, no server', () => {
    const src = join(__dirname, '..', 'src')
    const users = readdirSync(src, { recursive: true, encoding: 'utf8' }).filter(f => f.endsWith('.ts') && /embedder-install/.test(readFileSync(join(src, f), 'utf8')))
    expect(users).toEqual([join('commands', 'init', 'run.ts')])
  })
})
