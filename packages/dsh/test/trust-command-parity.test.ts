/**
 * dsh keeps its own copy of the shell-argument rule: it must print a trust
 * remedy when the engine did not load or is too old to have one, so it cannot
 * import core for it. This test pins that copy to core's shell module: for
 * every value, dsh prints exactly the command core's trustCommand gives, or
 * words when core gives none.
 */
import { describe, expect, it } from 'vitest'
import { trustCommand as coreTrustCommand } from '@plur-ai/core'
import { trustCommand } from '../src/workspace-scope.js'

const WORDS = '`plur trust` for that directory, from a terminal (its path cannot be printed as a safe command)'
const VALUES = [
  '/repo', '/r/a b', `/r/O'Brien`, `/r/x'; touch CANARY; #`, '/r/x\u2019;touch C;#', '/r/x$(touch CANARY)', '/r/x`y`', '/r/a&b', '/r/x(1)',
  '/r/%PATH%', '/r/hey!', '/r/say "hi"', '/r/x\u201d; ni C; #', '/r/a\nb', '/r/a\rb', '/r/a\u0000b', '/r/a\u202eb', '/r/a\u200bb',
  '/r/a\u2028b', '/r/user@host', '/r/a,b', '/r/a=b', '/r/a+b', '/r/~x', '~/x', 'C:\\Users\\x\\proj', 'C:\\dir\\', '\\\\server\\share\\proj',
  'C:/Users/JOHNW~1/proj', 'C:\\Users\\JOHN(W~1', `C:\\Users\\O'BRIE~1`, 'C:\\Users\\A&BCO~1', '',
]

describe('dsh trustCommand follows core\'s shell module', () => {
  it.each(['linux', 'darwin', 'win32'] as const)('%s: the same command, or words where core gives none', (platform) => {
    for (const dir of VALUES) {
      for (const store of [undefined, '/srv/plur', '/srv/my plur', `/srv/it's`, '/srv/a\nb']) {
        expect(trustCommand(dir, store, platform), JSON.stringify({ dir, store })).toBe(coreTrustCommand(dir, store, platform) ?? WORDS)
      }
    }
  })

  it('a POSIX directory holding a single quote gets words, not the sh idiom (PowerShell reads it differently)', () => {
    expect(trustCommand(`/r/x'; touch CANARY; #`, undefined, 'linux')).toBe(WORDS)
    expect(trustCommand(`C:/r/x'; ni CANARY; #`, undefined, 'win32')).toBe(`plur trust "C:/r/x'; ni CANARY; #"`)
  })
})
