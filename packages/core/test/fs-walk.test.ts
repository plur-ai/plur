/**
 * Unit tests for the unified upward directory walker (`walkUpToCeiling`,
 * `canonicalizePath`, `isPathWithin`).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, parse } from 'path'
import { canonicalizePath, isPathWithin, walkUpToCeiling } from '../src/fs-walk.js'

let tmp: string
beforeEach(() => { tmp = mkdtempSync(join(tmpdir(), 'plur-fs-walk-')) })
afterEach(() => { rmSync(tmp, { recursive: true, force: true }) })

describe('walkUpToCeiling', () => {
  it('walks upward to ceiling (excluding ceiling by default) and stops before ancestors of ceiling', () => {
    const home = join(tmp, 'home')
    const nested = join(home, 'work', 'repo', 'src')
    mkdirSync(nested, { recursive: true })

    const seen: string[] = []
    walkUpToCeiling(nested, dir => { seen.push(dir); return undefined }, { canonicalize: true, ceiling: home })

    expect(seen).toEqual([
      canonicalizePath(nested),
      canonicalizePath(join(home, 'work', 'repo')),
      canonicalizePath(join(home, 'work')),
    ])
  })

  it('visits ceiling itself when includeCeiling is true, then stops', () => {
    const home = join(tmp, 'home')
    const child = join(home, 'app')
    mkdirSync(child, { recursive: true })

    const seen: Array<{ dir: string; atCeiling: boolean }> = []
    walkUpToCeiling(
      child,
      (dir, { atCeiling }) => { seen.push({ dir, atCeiling }); return undefined },
      { canonicalize: true, ceiling: home, includeCeiling: true },
    )

    expect(seen).toEqual([
      { dir: canonicalizePath(child), atCeiling: false },
      { dir: canonicalizePath(home), atCeiling: true },
    ])
  })

  it('stops after visiting a .git root when stopAtGitRoot is true', () => {
    const repo = join(tmp, 'outer', 'repo')
    const deep = join(repo, 'a', 'b')
    mkdirSync(deep, { recursive: true })
    mkdirSync(join(repo, '.git'))

    const seen: string[] = []
    walkUpToCeiling(deep, dir => { seen.push(dir); return undefined }, { canonicalize: true, stopAtGitRoot: true })

    expect(seen).toEqual([
      canonicalizePath(deep),
      canonicalizePath(join(repo, 'a')),
      canonicalizePath(repo),
    ])
  })

  it('enforces maxDepth and returns early when visitor returns non-undefined (including null)', () => {
    const deep = join(tmp, 'a', 'b', 'c', 'd')
    mkdirSync(deep, { recursive: true })

    const seen: string[] = []
    walkUpToCeiling(deep, dir => { seen.push(dir); return undefined }, { maxDepth: 2 })
    expect(seen).toHaveLength(2)

    const earlyNull = walkUpToCeiling<string | null>(deep, (_dir, { depth }) => depth === 1 ? null : undefined)
    expect(earlyNull).toBeNull()
  })

  it('canonicalizes symlinks and resolves non-existent tails', () => {
    const realTarget = join(tmp, 'real', 'proj')
    mkdirSync(realTarget, { recursive: true })
    const link = join(tmp, 'link-proj')
    symlinkSync(realTarget, link)

    const hit = walkUpToCeiling(join(link, 'missing', 'child'), dir => dir, { canonicalize: true })
    expect(hit).toBe(join(canonicalizePath(realTarget), 'missing', 'child'))
  })

  it('terminates cleanly at filesystem root', () => {
    const root = parse(tmp).root
    const seen: string[] = []
    walkUpToCeiling(root, dir => { seen.push(dir); return undefined })
    expect(seen).toEqual([root])
  })

  it('isPathWithin handles exact match, child, sibling, and parent', () => {
    const a = join(tmp, 'dir')
    const b = join(tmp, 'dir-other')
    const c = join(a, 'sub')
    writeFileSync(join(tmp, 'f'), '')
    expect(isPathWithin(a, a)).toBe(true)
    expect(isPathWithin(a, c)).toBe(true)
    expect(isPathWithin(a, b)).toBe(false)
    expect(isPathWithin(c, a)).toBe(false)
  })
})
