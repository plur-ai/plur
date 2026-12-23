/**
 * Regression tests for pack install/uninstall/scan hardening:
 * 1. Concurrent install lock gap: collision resolution + swap + registry update
 *    run inside a single `withLock(packsDir)` critical section; `uninstallPack`
 *    holds `withLock(packsDir)` across registry removal and directory deletion.
 * 2. NUL-byte / control-char rejection in `resolveInside`, case-insensitive
 *    uninstall routed through `resolveInside`, and fail-closed `scan_truncated`
 *    on NUL-containing text files past `MAX_SCAN_BYTES`.
 * 3. Duplicate-ID `visibility: private` alignment with `resolveDuplicateIds`.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, symlinkSync, existsSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { spawn } from 'child_process'
import yaml from 'js-yaml'
import { EngramSchema } from '../src/schemas/engram.js'
import { exportPack, installPack, listPacks, previewPack, uninstallPack } from '../src/packs.js'
import { resolveInside } from '../src/packs/collision.js'
import { scanPackFiles } from '../src/packs/scan.js'
import { MAX_SCAN_BYTES, SCAN_TRUNCATED } from '../src/secrets.js'

let tmp: string
beforeEach(() => { tmp = mkdtempSync(join(tmpdir(), 'plur-pack-harden-')) })
afterEach(() => { rmSync(tmp, { recursive: true, force: true }) })

function makePack(dir: string, name: string, statement: string): string {
  exportPack([EngramSchema.parse({
    id: `ENG-2026-10-01-${name.length}`,
    statement,
    type: 'behavioral',
    scope: 'global',
    status: 'active',
    visibility: 'public',
    content_hash: 'a'.repeat(64),
  })], dir, { name, version: '1.0.0', license: 'cc-by-4.0' })
  return dir
}

describe('Fix 1: concurrent install/uninstall locking', () => {
  it('picks destination dir inside the packs lock so concurrent same-basename installs do not clobber each other', async () => {
    const packsDir = join(tmp, 'packs')
    mkdirSync(packsDir, { recursive: true })
    const srcA = makePack(join(tmp, 'a', 'shared'), 'pack-alpha', 'Alpha pack guidance for deploys')
    const srcB = makePack(join(tmp, 'b', 'shared'), 'pack-beta', 'Beta pack guidance for testing')

    // Child process holds `<packsDir>.lock`, installs pack A into `packs/shared`
    // while holding the lock, then releases it. Main process starts installing
    // pack B BEFORE pack A exists on disk. Without locking around
    // pickInstallDirName, pack B would pick `packs/shared` and overwrite pack A.
    const lockPath = `${packsDir}.lock`
    const readyFlag = join(tmp, 'lock-held')
    const childScript = `
      const fs = require('fs');
      const path = require('path');
      const lockPath = ${JSON.stringify(lockPath)};
      const readyFlag = ${JSON.stringify(readyFlag)};
      const srcA = ${JSON.stringify(srcA)};
      const destA = ${JSON.stringify(join(packsDir, 'shared'))};
      const fd = fs.openSync(lockPath, 'wx');
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token: 'child-lock', ts: Date.now() }));
      fs.writeFileSync(readyFlag, '1');
      setTimeout(() => {
        fs.cpSync(srcA, destA, { recursive: true });
        fs.closeSync(fd);
        try { fs.unlinkSync(lockPath); } catch {}
      }, 200);
    `
    const child = spawn(process.execPath, ['-e', childScript], { stdio: 'ignore' })
    const exited = new Promise<number | null>((resolve) => child.on('exit', resolve))

    // Wait until the child actually owns the lock file.
    const deadline = Date.now() + 5000
    while (!existsSync(readyFlag) && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 10))
    }
    expect(existsSync(readyFlag)).toBe(true)
    expect(existsSync(join(packsDir, 'shared'))).toBe(false)

    // Start installing pack B while pack A is still being written under the lock.
    const resultB = await installPack(packsDir, srcB, undefined, { acceptGlobal: true })
    expect(await exited).toBe(0)

    // Pack B must have waited for the lock, seen pack-alpha in `shared`, and
    // chosen `pack-beta` instead of overwriting `shared`.
    expect(resultB.name).toBe('pack-beta')
    expect(existsSync(join(packsDir, 'shared', 'SKILL.md'))).toBe(true)
    expect(existsSync(join(packsDir, 'pack-beta', 'SKILL.md'))).toBe(true)
    const listed = listPacks(packsDir)
    const names = listed.map(p => p.name).sort()
    expect(names).toEqual(['pack-alpha', 'pack-beta'])
    const beta = listed.find(p => p.name === 'pack-beta')!
    expect(beta.integrity_status).toBe('ok')
  })

  it('uninstallPack waits on the packs lock before removing directory and registry row', async () => {
    const packsDir = join(tmp, 'packs')
    const src = makePack(join(tmp, 'src', 'my-pack'), 'my-pack', 'Uninstall lock regression check')
    await installPack(packsDir, src, undefined, { acceptGlobal: true })

    const lockPath = `${packsDir}.lock`
    const readyFlag = join(tmp, 'uninstall-lock-held')
    const releasedFlag = join(tmp, 'uninstall-lock-released')
    const childScript = `
      const fs = require('fs');
      const fd = fs.openSync(${JSON.stringify(lockPath)}, 'wx');
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token: 'child-lock', ts: Date.now() }));
      fs.writeFileSync(${JSON.stringify(readyFlag)}, '1');
      setTimeout(() => {
        fs.writeFileSync(${JSON.stringify(releasedFlag)}, '1');
        fs.closeSync(fd);
        try { fs.unlinkSync(${JSON.stringify(lockPath)}); } catch {}
      }, 150);
    `
    const child = spawn(process.execPath, ['-e', childScript], { stdio: 'ignore' })
    const exited = new Promise<number | null>((resolve) => child.on('exit', resolve))
    const deadline = Date.now() + 5000
    while (!existsSync(readyFlag) && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 10))
    }

    const res = uninstallPack(packsDir, 'my-pack')
    expect(res.removed).toBe(true)
    expect(existsSync(releasedFlag)).toBe(true)
    expect(await exited).toBe(0)
    expect(listPacks(packsDir)).toEqual([])
  })
})

describe('Fix 2: NUL/control-char containment and NUL-byte scan truncation', () => {
  it('rejects NUL bytes and control characters in resolveInside and uninstallPack', () => {
    const packsDir = join(tmp, 'packs')
    mkdirSync(packsDir, { recursive: true })
    for (const bad of ['', 'bad\u0000name', 'bad\nname', 'bad\rname', 'bad\x1fname', 'bad\x7fname']) {
      expect(() => resolveInside(packsDir, bad, 'uninstall')).toThrow(/control characters|empty/i)
      expect(() => uninstallPack(packsDir, bad)).toThrow(/control characters|empty/i)
    }
  })

  it('routes case-insensitive uninstall matches through resolveInside (refusing symlinks and reserved names)', () => {
    const packsDir = join(tmp, 'packs')
    const outside = join(tmp, 'outside-target')
    mkdirSync(packsDir, { recursive: true })
    mkdirSync(outside, { recursive: true })
    writeFileSync(join(outside, 'keep.txt'), 'must not be deleted')
    symlinkSync(outside, join(packsDir, 'SymlinkPack'))

    // Calling uninstallPack with different casing hits the case-insensitive path
    // on case-sensitive FS and the onDiskEntryName path on case-insensitive FS;
    // both MUST refuse the symlink and leave the target untouched.
    expect(() => uninstallPack(packsDir, 'symlinkpack')).toThrow(/not a pack directory|refusing/i)
    expect(existsSync(join(outside, 'keep.txt'))).toBe(true)
  })

  it('fails closed with scan_truncated when a NUL-containing text file exceeds MAX_SCAN_BYTES', async () => {
    const src = makePack(join(tmp, 'nul-oversize'), 'nul-oversize', 'Clean engram statement')
    // Prepend a NUL byte to > 1 MiB of padding followed by a secret past 1 MiB.
    // File stays below MAX_PACK_FILE_BYTES (5 MiB) so it reaches the NUL branch.
    const payload = '\u0000' + 'a'.repeat(MAX_SCAN_BYTES + 1024) + '\nAKIAIOSFODNN7EXAMPLE\n'
    writeFileSync(join(src, 'notes.txt'), payload)

    const issues = scanPackFiles(src)
    expect(issues.some(i => i.engram_id === 'notes.txt' && i.detail.includes(SCAN_TRUNCATED))).toBe(true)

    const packsDir = join(tmp, 'packs')
    await expect(installPack(packsDir, src, undefined, { acceptGlobal: true, allowModified: true })).rejects.toThrow(/secrets — install blocked/i)
  })
})

describe('Fix 3: duplicate-ID visibility: private alignment', () => {
  it('refuses install when a duplicate-ID engram renamed by resolveDuplicateIds declares visibility: private', async () => {
    const src = join(tmp, 'dup-private')
    mkdirSync(src, { recursive: true })
    writeFileSync(join(src, 'SKILL.md'), '---\nname: dup-private\nversion: 1.0.0\n---\n\n# dup-private\n')
    const base = {
      type: 'behavioral',
      scope: 'global',
      status: 'active',
      content_hash: 'b'.repeat(64),
    }
    const e1 = EngramSchema.parse({ ...base, id: 'ENG-2026-10-01-001', statement: 'Public first copy', visibility: 'public' })
    const e2 = EngramSchema.parse({ ...base, id: 'ENG-2026-10-01-001', statement: 'Private second copy with same id', visibility: 'private' })
    writeFileSync(join(src, 'engrams.yaml'), yaml.dump({ engrams: [e1, e2] }))

    const preview = await previewPack(src)
    const privIssues = preview.security.issues.filter(i => i.type === 'private_visibility')
    expect(privIssues).toHaveLength(1)
    expect(privIssues[0].engram_id).toMatch(/^ENG-2026-10-01-001-D[0-9a-f]{8}$/)
    expect(privIssues[0].declared).toBe(true)

    const packsDir = join(tmp, 'packs')
    await expect(installPack(packsDir, src, undefined, { acceptGlobal: true })).rejects.toThrow(/declare visibility: private — install refused/i)
    expect(listPacks(packsDir)).toEqual([])
  })

  it('distinguishes declared private from omitted visibility on duplicate IDs', async () => {
    const src = join(tmp, 'dup-mixed')
    mkdirSync(src, { recursive: true })
    writeFileSync(join(src, 'SKILL.md'), '---\nname: dup-mixed\nversion: 1.0.0\n---\n\n# dup-mixed\n')
    const base = {
      type: 'behavioral',
      scope: 'global',
      status: 'active',
      content_hash: 'c'.repeat(64),
    }
    const e1 = EngramSchema.parse({ ...base, id: 'ENG-2026-10-01-002', statement: 'Declared private first copy', visibility: 'private' })
    const e2 = EngramSchema.parse({ ...base, id: 'ENG-2026-10-01-002', statement: 'Omitted visibility second copy' })
    writeFileSync(join(src, 'engrams.yaml'), yaml.dump({ engrams: [e1, e2] }))

    const preview = await previewPack(src)
    const privIssues = preview.security.issues.filter(i => i.type === 'private_visibility')
    expect(privIssues).toHaveLength(2)
    const first = privIssues.find(i => i.engram_id === 'ENG-2026-10-01-002')!
    const second = privIssues.find(i => i.engram_id.startsWith('ENG-2026-10-01-002-D'))!
    expect(first.declared).toBe(true)
    expect(second.declared).toBe(false)
  })
})
