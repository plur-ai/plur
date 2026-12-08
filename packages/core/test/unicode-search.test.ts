/** Search and licences outside composed, English text (#995). */
import { describe, expect, it } from 'vitest'
import { ftsTokenize, searchEngrams, termMatches } from '../src/fts.js'
import { buildProvenanceRecord } from '../src/provenance.js'
import { EngramSchema, type Engram } from '../src/schemas/engram.js'

const row = (id: string, statement: string, extra = {}): Engram => EngramSchema.parse({ id, statement, type: 'behavioral', scope: 'global', status: 'active', ...extra }) as Engram
const find = (query: string, ...statements: string[]) => searchEngrams(statements.map((s, i) => row(`ENG-${i}`, s)), query, 10).map(e => e.statement)

describe('search', () => {
  it('a word is found whichever way its accents are encoded', () => {
    const [composed, decomposed] = ['café'.normalize('NFC'), 'café'.normalize('NFD')]
    for (const [saved, asked] of [[composed, decomposed], [decomposed, composed]]) expect(find(asked, `The ${saved} opens late`, 'Nothing here')).toHaveLength(1)
  })
  it('two-letter words are found', () => {
    expect(find('je', 'Ana je doma', 'Bor spi')).toEqual(['Ana je doma'])
    expect(find('بن', 'محمد بن راشد', 'مرحبا')).toEqual(['محمد بن راشد'])
    expect(find('Go', 'Write it in Go', 'Write it in Rust')).toEqual(['Write it in Go'])
  })
  it('a two-letter word matches that word only, not a part of another one', () => {
    expect(find('je', 'The project ships', 'Use jet fuel')).toEqual([])
    expect(find('gopher', 'We go home')).toEqual([])
    expect([termMatches('project', 'je'), termMatches('go', 'gopher'), termMatches('go', 'go')]).toEqual([false, false, true])
    // Korean words and character pairs of scripts without spaces match inside longer ones, as before.
    expect([termMatches('도커를', '도커'), termMatches('東京', '東京')]).toEqual([true, true])
  })
  it('common two-letter English words do not count', () => {
    expect(ftsTokenize('It is up to us to do it if we go on in an ID or by my UI')).toEqual(['go', 'id', 'ui'])
  })
})

describe('licences', () => {
  const recognised = (license: string) => JSON.stringify(buildProvenanceRecord(row('ENG-1', 'x', { provenance: { origin: 'test', license } }), [], {})).includes('"engram:licenseRecognised":true')
  it('an identifier in another form, or the licence\'s address, is recognised', () => {
    for (const l of ['CC BY 4.0', 'cc_by_4.0', 'ＭＩＴ', 'Apache 2.0', 'https://creativecommons.org/licenses/by-sa/4.0/deed.sl', 'http://www.apache.org/licenses/LICENSE-2.0', 'https://spdx.org/licenses/MIT.html']) expect(recognised(l), l).toBe(true)
  })
  it('a licence that only looks like one is not', () => {
    for (const l of ['CC BY', 'MIT-ish', 'https://evil.example/licenses/by/4.0/', 'https://creativecommons.org/licenses/by/3.0/', 'constructor', '優先ライセンス']) expect(recognised(l), l).toBe(false)
  })
})
