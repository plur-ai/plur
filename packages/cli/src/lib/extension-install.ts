/**
 * `plur extensions add`: have npm put a package and its dependencies into a
 * folder of their own under the PLUR home. None of the package's code runs:
 * npm is told to run no scripts, and nothing is imported.
 */
import { spawnSync } from 'child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'fs'
import { join, resolve } from 'path'
import {
  ENTRY_FILE, extensionsDir, hashPackageTree, packageDir, readExtensionManifest, rememberExtension, resolveNpmCli, type ExtensionManifest,
} from '@plur-ai/core'

/**
 * What npm is told, whatever the user's own npm settings are:
 * no package scripts; no dependencies from git, which npm would prepare by
 * running git with settings from the repository; no links, which would lead out of the
 * hashed folder; no development or peer dependencies (`@plur-ai/core` is the
 * running one, so npm does not even look for it).
 */
export const NPM_INSTALL_ARGS = [
  'install', '--ignore-scripts', '--allow-git=none', '--no-bin-links', '--install-links', '--omit=dev', '--omit=peer', '--legacy-peer-deps', '--save-exact', '--save-prod',
  '--no-global', '--no-workspaces', '--no-audit', '--no-fund', '--no-update-notifier', '--loglevel=error',
]

/**
 * The oldest npm that keeps a package's code from running during the install.
 * npm 10 (shipped with Node 22) runs the `prepare` script of a folder or git
 * dependency even with `--ignore-scripts`, and does not know `--allow-git`.
 */
export const MIN_NPM = [11, 9] as const

/** Why this npm may not install an extension, or null when it may. A version that does not read counts as too old. */
export function npmTooOld(version: string): string | null {
  const m = /^(\d+)\.(\d+)\.\d+/.exec(version.trim())
  if (m && (+m[1] > MIN_NPM[0] || (+m[1] === MIN_NPM[0] && +m[2] >= MIN_NPM[1]))) return null
  return `npm ${version.trim() || '(unknown version)'} can run an extension's code while installing it, before you approved it. `
    + `Update npm to ${MIN_NPM.join('.')} or later (npm install -g npm@latest), then run this again.`
}

/** `name`, `name@version`, or a local folder or .tgz. Addresses and git sources are refused. */
export function packageSpec(source: string, cwd: string): string {
  const local = /^(?:\.{1,2}(?:[\\/]|$)|[\\/]|[A-Za-z]:[\\/])/.test(source) || /\.(?:tgz|tar\.gz)$/.test(source)
  if (local && !/^[a-z][a-z0-9+.-]+:/i.test(source)) {
    const path = resolve(cwd, source)
    if (!existsSync(path)) throw new Error(`There is nothing at ${path}.`)
    return path
  }
  if (/^(?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~][a-z0-9._~-]*(?:@[0-9A-Za-z.+~^-]+)?$/.test(source)) return source
  throw new Error(`Cannot install ${JSON.stringify(source)}: name an npm package (plur-router, plur-router@1.2.0), or a folder or .tgz file on this machine.`)
}

type Json = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
const readJson = (path: string): Json => JSON.parse(readFileSync(path, 'utf8')) as Json

/** Install `source`, in place of an earlier version of the same package. Returns what it declares. */
export function installExtension(root: string, source: string, cwd: string = process.cwd()): ExtensionManifest {
  const spec = packageSpec(source, cwd)
  const npm = resolveNpmCli()
  if (!npm) throw new Error('npm was not found. Install npm, then run this again.')
  const npmVersion = spawnSync(process.execPath, [npm, '--version'], { encoding: 'utf8', windowsHide: true, timeout: 30_000 })
  const tooOld = npmTooOld(npmVersion.status === 0 ? npmVersion.stdout : '')
  if (tooOld) throw new Error(tooOld)
  const packages = join(extensionsDir(root), '.packages')
  mkdirSync(packages, { recursive: true, mode: 0o700 })
  const staging = mkdtempSync(join(packages, '.staging-'))
  try {
    writeFileSync(join(staging, 'package.json'), '{"private":true}\n')
    const r = spawnSync(process.execPath, [npm, ...NPM_INSTALL_ARGS, '--prefix', staging, '--', spec], { cwd: staging, encoding: 'utf8', windowsHide: true, timeout: 300_000 })
    if (r.status !== 0) throw new Error(`npm could not install ${source}: ${(r.stderr || r.error?.message || 'no message').trim().split('\n').slice(0, 5).join(' ')}`)
    const own = readJson(join(staging, 'package.json'))
    const pkg = Object.keys(own.dependencies ?? {})[0]
    if (!pkg) throw new Error(`npm installed nothing for ${source}.`)
    const locked = readJson(join(staging, 'package-lock.json')).packages?.[`node_modules/${pkg}`] ?? {}
    const resolved = [locked.resolved, locked.integrity].filter(v => typeof v === 'string').join(' ')
    writeFileSync(join(staging, 'package.json'), JSON.stringify({ ...own, plur: { package: pkg, source: spec, ...(resolved ? { resolved } : {}) } }, null, 2) + '\n')
    writeFileSync(join(staging, ENTRY_FILE), `export { default } from ${JSON.stringify(pkg)}\n`)
    const manifest = readExtensionManifest(staging, hashPackageTree(staging))

    const target = packageDir(root, manifest.name)
    if (existsSync(target)) {
      const there = readJson(join(target, 'package.json')).plur?.package
      if (there !== pkg) throw new Error(`An extension named "${manifest.name}" is already installed from the package ${String(there)}. Remove it first: plur extensions remove ${manifest.name}`)
    }
    rememberExtension(root, manifest.name)
    const old = `${staging}-old`
    if (existsSync(target)) renameSync(target, old)
    renameSync(staging, target)
    rmSync(old, { recursive: true, force: true })
    return manifest
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}
