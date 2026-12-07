// #1847: the pages people and agents copy a PLUR setup from name no npx server
// entry without an exact version. Such an entry is resolved again on every
// release and races npx's cache (#1069).
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = join(import.meta.dirname, '..', '..')
const read = (path: string) => readFileSync(join(ROOT, path), 'utf8')
const pages = [
  'llms-install.md', 'README.md', 'examples/README.md', 'examples/02-mcp-integration.ts', 'plugins/plur/README.md',
  ...readdirSync(join(ROOT, 'packages')).map((p) => `packages/${p}/README.md`),
].filter((p) => existsSync(join(ROOT, p)))

/** A config entry's argument list naming the server with no version, or a tag. */
const UNPINNED_ENTRY = /args["']?\s*:\s*\[[^\]]*["']@plur-ai\/(?:mcp|plur)(?:@latest)?["']/

describe('install pages', () => {
  it('the check catches the entry it is for', () => {
    expect('"args": ["-y", "@plur-ai/mcp"]').toMatch(UNPINNED_ENTRY)
    expect("args: ['-y', '@plur-ai/plur@latest', 'mcp']").toMatch(UNPINNED_ENTRY)
    expect('"args": ["-y", "@plur-ai/plur@<version>", "mcp"]').not.toMatch(UNPINNED_ENTRY)
  })

  it.each(pages)('%s has no unpinned npx server entry', (page) => {
    expect(read(page)).not.toMatch(UNPINNED_ENTRY)
  })

  it('llms-install.md has no bare or @latest npx at all, and names the store variable the code reads', () => {
    const page = read('llms-install.md')
    expect(page).not.toMatch(/npx (?:-y )?@plur-ai\/[a-z]+(?:@latest)?(?![@\w-])/)
    expect(page).toContain('PLUR_PATH')
    expect(page).not.toContain('PLUR_HOME')
  })
})
