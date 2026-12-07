/**
 * No MCP tool, and so no `plur_admin` action, can add, approve, switch or
 * remove an extension: those are the owner's, from a terminal.
 */
import { describe, expect, it } from 'vitest'
import { readdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { getToolDefinitions } from '../src/tools.js'

const SRC = join(__dirname, '..', 'src')
const sources = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(e =>
  e.isDirectory() ? sources(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : [])

describe('extensions and the MCP server', () => {
  it('no source of the server calls a function that changes extensions', () => {
    const changes = /\b(approveExtension|recordApproval|configureExtension|setExtensionEnabled|removeExtension|purgeRecords|purgeExtensionSlots|rememberExtension)\b|extensions-approved/
    expect(sources(SRC).length).toBeGreaterThan(3)
    expect(sources(SRC).filter(f => changes.test(readFileSync(f, 'utf8')))).toEqual([])
  })

  it('one tool is named for extensions, and it only asks one to do what it offers', () => {
    const names = getToolDefinitions('full').map(t => t.name)
    expect(names.length).toBeGreaterThan(10)
    expect(names.filter(n => /extension/.test(n))).toEqual(['plur_extension'])
  })
})
