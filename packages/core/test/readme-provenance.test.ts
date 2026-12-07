// The README's section on proving what an agent remembered keeps the caveats a reader needs before relying on it (#1808).
import { readFileSync } from 'fs'
import { join } from 'path'
import { expect, it } from 'vitest'

const readme = readFileSync(join(__dirname, '..', '..', '..', 'README.md'), 'utf8')
const section = readme.slice(readme.indexOf('## Proving what your agent remembered'), readme.indexOf('## Syncing across devices'))

it.each([
  ['an identity comes first', /plur identity local:you/],
  ['a key signs nothing until a checkpoint', /plur keys init[\s\S]*plur checkpoint[\s\S]*--signatures/],
  ['what an upload publishes', /identity, the session id, the time window/],
  ['anyone holding a memory can confirm it', /already has a memory's text/],
  ['how long a free upload lasts', /about a day/],
  ['a verifier without the memories', /cannot verify/],
  ['every session end uploads', /every session end uploads/i],
  ['where the session id comes from', /plur_session_start/],
  ['a full rewrite needs an anchor', /recomputes every hash/],
  ['per-save records are an extension', /plur-provenance/],
])('says %s', (_what, text) => { expect(section).toMatch(text) })
