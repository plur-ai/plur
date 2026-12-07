// Forgetting a memory of a secondary store that is already retired changes nothing, as in the primary store.
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { Plur, readHistoryForEngram } from '../src/index.js'

it.each(['primary', 'secondary'])('%s store: a second forget writes no second retirement and leaves the file alone', async where => {
  const dir = mkdtempSync(join(tmpdir(), 'plur-forget-twice-'))
  try {
    const home = join(dir, 'home')
    const other = join(dir, 'team')
    mkdirSync(other)
    const author = new Plur({ path: other, autoDiscover: false })
    const plur = new Plur({ path: home, autoDiscover: false })
    let id: string
    if (where === 'secondary') {
      await author.learn('The walrus cache is cleared on Mondays', { scope: 'project:team' })
      plur.addStore(join(other, 'engrams.yaml'), 'project:team', { shared: true, readonly: false })
      id = (await plur.list({ scope: 'project:team' }))[0].id
    } else id = (await plur.learn('The walrus cache is cleared on Mondays', { scope: 'global' })).id
    const file = join(where === 'secondary' ? other : home, 'engrams.yaml')
    const forget = (force: boolean) => plur.forget(id, 'old', { force, scope: where === 'primary' ? 'primary' : undefined })
    await forget(true)
    const after = readFileSync(file, 'utf8')
    expect(after).toContain('status: retired')
    await forget(true)
    await forget(false)
    expect(readFileSync(file, 'utf8')).toBe(after)
    const events = readHistoryForEngram(home, id).map(e => e.event).filter(e => /retired|decremented/.test(e))
    expect(events).toEqual(['engram_retired'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
