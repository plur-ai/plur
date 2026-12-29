import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { VERSION } from '../src/version.js'
import extension from '../src/extension.js'

/**
 * core's extension loader refuses an installed extension whose code version
 * differs from its package.json (#2088). release.sh bumps both package.json
 * and src/version.ts; if it ever bumps only one, this fails instead of every
 * installed copy of the next release failing to load. Same guard as the
 * mcp, cli and claw version-parity tests.
 */
describe('extension version parity', () => {
  const pkg = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf8')) as { version: string }

  it('src/version.ts matches package.json', () => {
    expect(VERSION).toBe(pkg.version)
  })

  it('the extension reports the package version, the field the loader compares', () => {
    expect(extension.version).toBe(pkg.version)
  })

  it('extension.ts imports VERSION instead of repeating it', () => {
    const src = readFileSync(join(__dirname, '..', 'src', 'extension.ts'), 'utf8')
    expect(src).toContain("from './version.js'")
    expect(src).not.toMatch(/const VERSION = '/)
    expect(src).not.toMatch(/version: '\d/)
  })

  it('is release-shaped', () => {
    expect(pkg.version).toMatch(/^\d+\.\d+\.\d+([.-][0-9A-Za-z.]+)?$/)
  })
})
