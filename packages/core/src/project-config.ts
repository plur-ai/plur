import { existsSync, readFileSync, realpathSync } from 'fs'
import { basename, dirname, join, resolve } from 'path'
import { homedir } from 'os'
import { canonicalizePath, walkUpToCeiling } from './fs-walk.js'

/** Resolve symlinks and on-disk letter case (`realpathSync.native`) for safe path equality checks. */
export function canonicalize(p: string): string {
  return canonicalizePath(p, realpathSync.native)
}

/** Both case-folded and case-preserving realpaths so fail-closed checks match more paths, never fewer. */
export function canonicalSpellings(p: string): string[] {
  return [...new Set([canonicalize(p), canonicalizePath(p, realpathSync)])]
}

/** Project-level `.plur.yaml` config (`remote_*` fields apply only in trusted directories). */
export interface ProjectConfig {
  domain?: string
  scope?: string
  remote_url?: string
  remote_token?: string
  remote_scopes?: string[]
}

/**
 * Walk upward from `startDir` for `.plur.yaml`, stopping at `.git`, HOME, or filesystem root.
 * A `.plur.yaml` directly in HOME is refused; inside a repo the walk follows realpath, never above the repo root.
 */
export function findProjectConfigPath(startDir: string = process.cwd()): string | null {
  const home = canonicalize(homedir())
  const typed = resolve(startDir)
  const realRepo = realRepositoryRoot(typed)
  const found = realRepo !== null ? walkForConfig(canonicalize(typed), home) : walkForConfig(typed, home)
  if (found === null || realRepo === null) return found
  return typedSpelling(found, typed)
}

const MAX_DEPTH = 12

/** Walk upward for `.plur.yaml`, stopping at `.git` (never escaping the project), HOME, or root. */
function walkForConfig(start: string, home: string): string | null {
  return walkUpToCeiling(start, (dir, { atCeiling }) => {
    // Refuse `.plur.yaml` directly in HOME (compared canonically across symlinks).
    const atHome = atCeiling
    if (!atHome) {
      const candidate = join(dir, '.plur.yaml')
      if (existsSync(candidate)) return candidate
    }
    return undefined
  }, { ceiling: home, includeCeiling: true, stopAboveCeiling: false, stopAtGitRoot: true, maxDepth: MAX_DEPTH }) ?? null
}

/** Map a canonical `found` path back to the caller's typed ancestor spelling when possible. */
function typedSpelling(found: string, typed: string): string {
  const realDir = dirname(found)
  return walkUpToCeiling(typed, dir =>
    canonicalize(dir) === realDir ? join(dir, basename(found)) : undefined,
    { maxDepth: MAX_DEPTH },
  ) ?? found
}

/** Strip balanced single or double quotes around a YAML scalar value. */
function unquoteYamlValue(v: string): string {
  return v.replace(/^(['"])(.*)\1$/, '$2')
}

/** Read `.plur.yaml` from a pre-resolved path (returns `{}` for null/unreadable; resolve once to avoid TOCTOU). */
export function readProjectConfigFromPath(configPath: string | null): ProjectConfig {
  if (!configPath) return {}
  try {
    const content = readFileSync(configPath, 'utf8').replace(/^﻿/, '')
    const config: ProjectConfig = {}
    let inListKey: 'remote_scopes' | null = null
    let listAcc: string[] = []
    const finishList = () => {
      if (inListKey === 'remote_scopes') {
        // Always commit even an empty list so explicitly-empty stays distinct from absent.
        config.remote_scopes = listAcc
      }
      inListKey = null
      listAcc = []
    }

    for (const rawLine of content.split('\n')) {
      const line = rawLine.replace(/\r$/, '')
      const trimmed = line.trim()
      if (trimmed.startsWith('#') || !trimmed) continue

      if (inListKey === 'remote_scopes' && trimmed.startsWith('-')) {
        listAcc.push(unquoteYamlValue(trimmed.slice(1).trim()))
        continue
      }
      if (inListKey) finishList()

      const colonIdx = trimmed.indexOf(':')
      if (colonIdx < 0) continue
      const key = trimmed.slice(0, colonIdx).trim()
      const value = unquoteYamlValue(trimmed.slice(colonIdx + 1).trim())

      switch (key) {
        case 'domain':       config.domain = value; break
        case 'scope':        config.scope = value; break
        case 'remote_url':   config.remote_url = value; break
        case 'remote_token': config.remote_token = value; break
        case 'remote_scopes':
          if (value === '' || value === '|' || value === '>') {
            inListKey = 'remote_scopes'
            listAcc = []
          } else {
            config.remote_scopes = value.split(',').map(s => unquoteYamlValue(s.trim())).filter(Boolean)
          }
          break
      }
    }
    finishList()
    return config
  } catch {
    return {}
  }
}

/** Read nearest `.plur.yaml` via minimal line parser (use `findProjectConfigPath` + `readProjectConfigFromPath` if you also need the path). */
export function readProjectConfig(startDir: string = process.cwd()): ProjectConfig {
  return readProjectConfigFromPath(findProjectConfigPath(startDir))
}

/** The nearest folder holding `.git` above the real (canonical) `dir`, or `null`. */
function realRepositoryRoot(dir: string): string | null {
  return walkUpToCeiling(dir, cur => existsSync(join(cur, '.git')) ? cur : undefined, { canonicalize: true }) ?? null
}
