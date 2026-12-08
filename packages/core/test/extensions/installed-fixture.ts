/** An extension as `plur extensions add` leaves it on disk, written by hand so no npm runs. */
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { approvalRequest, approveExtension, configureExtension, ENTRY_FILE, packageDir } from '../../src/index.js'

export interface FakeExtension {
  name: string
  version?: string
  declares?: Record<string, unknown>
  /** The body of the package's index.js; default: an extension with no hooks. */
  code?: string
  files?: Record<string, string>
}

/** `globalThis.ranExtensions` collects the name of every fixture whose code ran. */
export const ran = (): string[] => ((globalThis as { ranExtensions?: string[] }).ranExtensions ??= [])

export function extensionCode(name: string, version = '1.0.0', members = ''): string {
  return `(globalThis.ranExtensions ??= []).push(${JSON.stringify(name)})\nexport default { apiVersion: 1, name: ${JSON.stringify(name)}, version: '${version}', ${members} }\n`
}

export function installFake(home: string, ext: FakeExtension): string {
  const { name, version = '1.0.0' } = ext
  const dir = packageDir(home, name)
  const files: Record<string, string> = {
    'package.json': JSON.stringify({ private: true, plur: { package: name, source: name } }),
    [ENTRY_FILE]: `export { default } from ${JSON.stringify(name)}\n`,
    [`node_modules/${name}/package.json`]: JSON.stringify({ name, version, type: 'module', exports: './index.js', plur: { extension: ext.declares ?? {} } }),
    [`node_modules/${name}/index.js`]: ext.code ?? extensionCode(name, version),
    ...ext.files,
  }
  for (const [rel, text] of Object.entries(files)) {
    const path = join(dir, ...rel.split('/'))
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, text)
  }
  configureExtension(home, name)
  return dir
}

export function approveFake(home: string, name: string): void {
  approveExtension(home, approvalRequest(home, name), new Date())
}
