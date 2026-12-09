/**
 * plur provenance (#980).
 *
 * Follows the receipt command: prose by default, machine output when asked, and
 * never a blank where something was simply not recorded — a blank reads as
 * zero, an explicit "not recorded" reads as the truth.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { helpText } from '../src/help.js'

const SRC = join(__dirname, '../src')

describe('plur provenance is wired up (#980)', () => {
  const index = readFileSync(join(SRC, 'index.ts'), 'utf8')

  it('is registered in the command map', () => {
    expect(index).toContain("provenance: './commands/provenance.js'")
  })

  it('appears in the help text, with a line saying what it is for', () => {
    // The help text lives in help.ts since 0.24 (grouped help); read it rendered.
    expect(helpText('0.0.0', { color: false })).toMatch(/provenance <id\|search>\s+Where a memory came from/)
  })

  it('exports the run function the dispatcher calls', () => {
    const cmd = readFileSync(join(SRC, 'commands/provenance.ts'), 'utf8')
    expect(cmd).toContain('export async function run(')
  })

  it('keeps --json and --record as different things', () => {
    // --json is the repo-wide machine-output flag. --record asks for the
    // JSON-LD document, which is not the same request.
    const cmd = readFileSync(join(SRC, 'commands/provenance.ts'), 'utf8')
    expect(cmd).toContain("flag: '--record'")
    expect(cmd).toContain('parsed.values.record')
    expect(cmd).not.toContain('shouldOutputJson(flags) || parsed.values.record')
  })
})

describe('plur packs export ships provenance by default (#980, #970 case 2)', () => {
  const packs = readFileSync(join(SRC, 'commands/packs.ts'), 'utf8')
  const packsExport = readFileSync(join(SRC, 'commands/packs/export.ts'), 'utf8')

  it('starts from on, not off', () => {
    expect(packs).toContain('!v.noProvenance')
  })

  it('offers a way out', () => {
    expect(packs).toContain("'--no-provenance'")
  })

  it('still accepts the old flag, so existing scripts keep working', () => {
    expect(packs).toContain("'--provenance'")
  })

  it('passes it to the export', () => {
    expect(packsExport).toMatch(/exportPack\([\s\S]*?provenance:/)
  })

  it('documents the way out in the usage text', () => {
    expect(packsExport).toContain('--no-provenance')
    expect(packsExport).toMatch(/Provenance is included by default/)
  })

  it('reports the files it wrote', () => {
    expect(packsExport).toContain('provenance_files')
  })
})

describe('plur packs preview shows where the contents came from (#970 case 3)', () => {
  const packs = readFileSync(join(SRC, 'commands/packs.ts'), 'utf8')
  const packsPreview = readFileSync(join(SRC, 'commands/packs/preview.ts'), 'utf8')

  it('never puts a trust marker on an unsigned record', () => {
    // Nothing in a pack is signed. A tick would convert a claim into a belief
    // without anybody deciding to, which is worse than showing nothing.
    //
    // The check is for POSITIVE assurance only. "not verified" is the honest
    // wording we want and must not trip this; an earlier version of this test
    // searched for "verified" and failed on the very sentence it was meant to
    // protect.
    const positive = /(?<!not )(?<!never )\b(verified|trusted|authentic|genuine)\b/i
    for (const line of packsPreview.split('\n').filter(l => l.includes('outputText'))) {
      expect(line, `this line asserts trust the code cannot back: ${line.trim()}`).not.toMatch(positive)
    }
    expect(packsPreview).not.toContain('\u2713')
  })

  it('says out loud that the pack is only claiming this', () => {
    expect(packsPreview).toContain('claimed by the pack, not verified')
  })

  it('keeps the full document behind a flag, so a routine preview stays short', () => {
    expect(packs).toContain("'--provenance'")
    expect(packsPreview).toContain('pack_record')
  })
})

describe('plur packs install states what was checked (#987)', () => {
  const packsInstall = readFileSync(join(SRC, 'commands/packs/install.ts'), 'utf8')

  it('reports the integrity verdict with a verb, not a bare hash', () => {
    // "Integrity: sha256:…" was read by a tester as certification of the pack.
    expect(packsInstall).toContain('matches the value the pack shipped')
    expect(packsInstall).toContain('DOES NOT MATCH the value the pack shipped')
    expect(packsInstall).toContain('the pack shipped no value')
  })

  it('shows the not-signed caveat on the terminal, not only in the JSON', () => {
    // The caveat existed and was correct; it reached only piped output, so the
    // people most likely to be misled were the only ones never shown it.
    const install = packsInstall.slice(packsInstall.indexOf('Installed pack'))
    expect(install).toContain('check.note')
  })
})

describe('plur provenance <search> stays local (#776, #1002 review)', () => {
  it('passes remote:false to recall, so the phrase is not sent to every host', () => {
    // A remote top hit would only fail `provenanceFor`, which reads our store.
    const cmd = readFileSync(join(SRC, 'commands/provenance.ts'), 'utf8')
    expect(cmd).toMatch(/plur\.recall\(query, \{[^}]*remote: false/)
  })
})
