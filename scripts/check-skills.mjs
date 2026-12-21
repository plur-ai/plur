#!/usr/bin/env node
/**
 * Agent Skills specification conformance check for skills/<name>/SKILL.md (#2016).
 *
 * Rules enforced (https://agentskills.io/specification):
 *   1. Frontmatter exists and parses as a YAML mapping.
 *   2. Only allowed top-level keys: name, description, license, compatibility, metadata, allowed-tools.
 *   3. `name` is a non-empty string matching ^[a-z0-9]+(?:-[a-z0-9]+)*$ (<= 64 chars) and equals the folder name.
 *   4. `description` is a non-empty string (<= 1024 chars).
 *   5. If `metadata` is present, it is a plain object whose every key and value is a string.
 *   6. The markdown body after frontmatter is at most 500 lines.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'fs'
import { createRequire } from 'module'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'

const hereDir = dirname(fileURLToPath(import.meta.url))
const requireFromCore = createRequire(join(hereDir, '..', 'packages', 'core', 'package.json'))
const yaml = requireFromCore('js-yaml')

const ALLOWED_KEYS = new Set(['name', 'description', 'license', 'compatibility', 'metadata', 'allowed-tools'])
const NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

export function validateSkillFile(filePath, folderName) {
  const errors = []
  const raw = readFileSync(filePath, 'utf8')
  const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(raw)
  if (!match) return [`${filePath}: missing YAML frontmatter`]

  let fm
  try { fm = yaml.load(match[1]) } catch (err) { return [`${filePath}: invalid YAML frontmatter (${err.message})`] }
  if (!fm || typeof fm !== 'object' || Array.isArray(fm)) return [`${filePath}: frontmatter must be a mapping`]

  for (const key of Object.keys(fm)) {
    if (!ALLOWED_KEYS.has(key)) errors.push(`${filePath}: disallowed frontmatter field "${key}"`)
  }
  if (typeof fm.name !== 'string' || fm.name.length === 0 || fm.name.length > 64 || !NAME_RE.test(fm.name)) {
    errors.push(`${filePath}: invalid name "${fm.name}" (expected ^[a-z0-9]+(?:-[a-z0-9]+)*$, <= 64 chars)`)
  } else if (fm.name !== folderName) {
    errors.push(`${filePath}: name "${fm.name}" does not match folder "${folderName}"`)
  }
  if (typeof fm.description !== 'string' || fm.description.trim().length === 0 || fm.description.length > 1024) {
    errors.push(`${filePath}: description must be a non-empty string <= 1024 chars`)
  }
  if (fm.metadata !== undefined) {
    if (!fm.metadata || typeof fm.metadata !== 'object' || Array.isArray(fm.metadata)) {
      errors.push(`${filePath}: metadata must be a string-to-string map`)
    } else {
      for (const [k, v] of Object.entries(fm.metadata)) {
        if (typeof v !== 'string') {
          errors.push(`${filePath}: metadata.${k} must be a string (got ${Array.isArray(v) ? 'array' : typeof v})`)
        }
      }
    }
  }
  const bodyLines = match[2].trimEnd().length === 0 ? 0 : match[2].trimEnd().split('\n').length
  if (bodyLines > 500) errors.push(`${filePath}: body has ${bodyLines} lines (max 500)`)
  return errors
}

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(here, '..')
const skillsDir = join(repoRoot, 'skills')

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  if (!existsSync(skillsDir)) {
    console.error(`check-skills: no skills directory at ${skillsDir}`)
    process.exit(1)
  }
  const allErrors = []
  let checked = 0
  for (const entry of readdirSync(skillsDir).sort()) {
    const dir = join(skillsDir, entry)
    if (!statSync(dir).isDirectory()) continue
    const skillFile = join(dir, 'SKILL.md')
    if (!existsSync(skillFile)) continue
    checked++
    allErrors.push(...validateSkillFile(skillFile, entry))
  }
  if (checked === 0) {
    console.error('check-skills: no skills/*/SKILL.md found')
    process.exit(1)
  }
  if (allErrors.length > 0) {
    for (const e of allErrors) console.error(`FAIL: ${e}`)
    process.exit(1)
  }
  console.log(`check-skills: ${checked} skill(s) conform to Agent Skills specification`)
}
