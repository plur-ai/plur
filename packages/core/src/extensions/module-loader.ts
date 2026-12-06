/**
 * Import an approved extension so that the code that runs is the code that was
 * hashed.
 *
 * Each module is read once, its bytes are compared with the hash taken when
 * the whole extension was checked, and those same bytes are given to Node. A
 * module that changed, that was added since, or that lies outside the
 * extension's folder is refused, also when it is imported much later.
 *
 * What this does not cover: a native addon is compared just before Node opens
 * the file itself, which leaves a moment in between; files the extension reads
 * for itself; and code it starts in another process or worker, or builds from
 * text. An approved extension is trusted code, not contained code.
 */
import * as nodeModule from 'node:module'
import { existsSync, readFileSync, realpathSync } from 'fs'
import { isAbsolute, join, relative, sep } from 'path'
import { fileURLToPath, pathToFileURL } from 'url'
import { ENTRY_FILE, readPlainFile, sha256, type PackageTree } from './package-tree.js'

/** The approved extensions of this process: their folder and the hash of each file. */
const guarded = new Map<string, PackageTree['files']>()
let hooked = false

/** The extension folder a module URL lies in, and its path there; null for any other module. */
function locate(url: string | undefined): { dir: string; rel: string; path: string } | null {
  if (!url?.startsWith('file:')) return null
  const path = fileURLToPath(url.replace(/[?#].*$/, ''))
  for (const dir of guarded.keys()) {
    const rel = relative(dir, path)
    if (rel && !rel.startsWith('..') && !isAbsolute(rel)) return { dir, rel: rel.split(sep).join('/'), path }
  }
  return null
}

function readApproved(dir: string, rel: string): Buffer {
  const bytes = readPlainFile(join(dir, ...rel.split('/')))
  if (guarded.get(dir)!.get(rel) !== sha256(bytes)) throw new Error(`${rel} is not the file that was approved`)
  return bytes
}

/** `module` or `commonjs` for a `.js` file, from the nearest package.json. */
function packageType(dir: string, rel: string): 'module' | 'commonjs' {
  const parts = rel.split('/').slice(0, -1)
  for (;;) {
    const manifest = [...parts, 'package.json'].join('/')
    if (guarded.get(dir)!.has(manifest)) return (JSON.parse(readApproved(dir, manifest).toString('utf8')) as { type?: unknown }).type === 'module' ? 'module' : 'commonjs'
    if (parts.pop() === undefined) return 'commonjs'
  }
}

const FORMATS: Record<string, string> = { mjs: 'module', cjs: 'commonjs', json: 'json', wasm: 'wasm' }

/** The running `@plur-ai/core`, so an extension that uses it needs no copy of its own. Null when core is bundled into something else. */
function hostCore(): string | null {
  try {
    const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { name?: unknown }
    const url = new URL('./index.js', import.meta.url)
    return manifest.name === '@plur-ai/core' && existsSync(url) ? url.href : null
  } catch {
    return null
  }
}

function installHooks(): void {
  if (hooked) return
  if (typeof nodeModule.registerHooks !== 'function' || process.versions.bun) {
    throw new Error('this runtime cannot check code as it loads it; extensions need Node.js 22.15 or later')
  }
  nodeModule.registerHooks({
    resolve(specifier, context, next) {
      const parent = locate(context.parentURL)
      if (!parent) return next(specifier, context)
      let found: ReturnType<typeof next> | undefined
      let failure: unknown
      try { found = next(specifier, context) } catch (err) { failure = err }
      if (found?.url.startsWith('node:')) return found
      const target = locate(found?.url)
      if (target?.dir === parent.dir) {
        // Node opens a native addon itself, so it is compared here.
        if (target.rel.endsWith('.node')) readApproved(target.dir, target.rel)
        return found!
      }
      if (specifier === '@plur-ai/core') {
        const url = hostCore()
        if (url) return { url, format: 'module', shortCircuit: true }
      }
      if (failure) throw failure
      throw new Error(`${parent.rel} imports ${JSON.stringify(specifier)}, which is outside the approved extension`)
    },
    load(url, context, next) {
      const at = locate(url)
      if (!at || at.rel.endsWith('.node')) return next(url, context)
      const source = readApproved(at.dir, at.rel)
      const format = context.format ?? FORMATS[at.rel.split('.').pop()!] ?? packageType(at.dir, at.rel)
      return { format, source, shortCircuit: true } as ReturnType<typeof next>
    },
  })
  hooked = true
}

/**
 * Import the extension in `dir`, whose files hash to `tree`. Called once per
 * folder and process: Node keeps a module for as long as the process runs.
 */
export async function importApproved(dir: string, tree: PackageTree): Promise<unknown> {
  installHooks()
  const real = realpathSync(dir)
  guarded.set(real, tree.files)
  const url = pathToFileURL(join(real, ENTRY_FILE)).href
  const loaded = await import(/* @vite-ignore */ url) as { default?: unknown }
  const value = loaded.default as { default?: unknown; apiVersion?: unknown } | undefined
  // A CommonJS build of an ES module puts the default export one level down.
  return value && value.apiVersion === undefined && value.default !== undefined ? value.default : value
}
