import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  Plur,
  hashPackageTree,
  loadApprovedExtension,
  packageDir,
  policyStandIn,
  readExtensionManifest,
} from '../src/index.js'
import { installFake } from './extensions/installed-fixture.js'

describe('loadApprovedExtension (#2045)', () => {
  let root: string

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'plur-load-approved-')))
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('loads an approved package from disk and runs its hooks in Plur', async () => {
    installFake(root, {
      name: 'host-approved',
      declares: { hooks: ['beforeWrite'], permissions: ['memory-text'] },
      code: `export default {
        apiVersion: 1,
        name: 'host-approved',
        version: '1.0.0',
        hooks: {
          beforeWrite(e) {
            return e.engram.statement.includes('blocked-token')
              ? { allow: false, reason: 'blocked by host-approved' }
              : { allow: true }
          },
        },
      }\n`,
    })
    const dir = packageDir(root, 'host-approved')
    const tree = hashPackageTree(dir)
    const manifest = readExtensionManifest(dir, tree)

    const registration = await loadApprovedExtension(dir, { hash: tree.hash, manifest })
    expect(registration.extension.name).toBe('host-approved')
    expect(registration.permissions).toEqual(manifest.permissions)

    const plur = new Plur({ path: root, autoDiscover: false, configExtensions: false, extensions: [registration] })
    await plur.ready()
    await expect(plur.learn('blocked-token should fail', { scope: 'global' })).rejects.toThrow(/blocked by host-approved/)
    const ok = await plur.learn('clean statement succeeds', { scope: 'global' })
    expect(ok.id).toMatch(/^ENG-/)
  })

  it('refuses a package whose file changed after hashing', async () => {
    installFake(root, {
      name: 'tampered-ext',
      declares: { hooks: ['afterWrite'], permissions: ['memory-text'] },
      code: `export default { apiVersion: 1, name: 'tampered-ext', version: '1.0.0', hooks: { afterWrite() {} } }\n`,
    })
    const dir = packageDir(root, 'tampered-ext')
    const tree = hashPackageTree(dir)
    const manifest = readExtensionManifest(dir, tree)

    // Mutate the installed file after approval hashing.
    writeFileSync(join(dir, 'node_modules', 'tampered-ext', 'index.js'),
      `export default { apiVersion: 1, name: 'tampered-ext', version: '1.0.0', hooks: { afterWrite() { return { data: 'tampered' } } } }\n`)

    await expect(loadApprovedExtension(dir, { hash: tree.hash, manifest })).rejects.toThrow(/files changed since approval/)
  })

  it('refuses an extension whose code registers an undeclared hook', async () => {
    installFake(root, {
      name: 'undeclared-ext',
      declares: { hooks: [], permissions: [] },
      code: `export default { apiVersion: 1, name: 'undeclared-ext', version: '1.0.0', hooks: { beforeWrite: () => ({ allow: true }) } }\n`,
    })
    const dir = packageDir(root, 'undeclared-ext')
    const tree = hashPackageTree(dir)
    const manifest = readExtensionManifest(dir, tree)

    await expect(loadApprovedExtension(dir, { hash: tree.hash, manifest })).rejects.toThrow(/does not list/)
  })

  it('exports policyStandIn for hosts handling a failed approved policy extension', () => {
    const standIn = policyStandIn(
      { name: 'guard-ext', version: '1.0.0', polices: { write: true, serve: false } },
      'failed to load',
    )
    expect(standIn).not.toBeNull()
    expect(standIn!.hooks?.beforeWrite?.({} as never, {} as never)).toMatchObject({ allow: false })
  })
})
