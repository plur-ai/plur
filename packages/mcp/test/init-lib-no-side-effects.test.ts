import { describe, it, expect } from 'vitest'
import { existsSync, readdirSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'

// #1540: the init helpers lived in the bin entry, so a test importing one of
// them started a real stdio server, which opened (and created) ~/.plur.
describe('importing the init helpers', () => {
  it('starts nothing: ~/.plur is not created', async () => {
    expect(existsSync(join(homedir(), '.plur', 'server.pid'))).toBe(false)
    const before = existsSync(join(homedir(), '.plur')) ? readdirSync(join(homedir(), '.plur')) : null
    const lib = await import('../src/init-lib.js')
    expect(typeof lib.buildPlurHooks).toBe('function')
    // Long enough for the server the old import started to write its pid file.
    await new Promise(r => setTimeout(r, 1_500))
    expect(existsSync(join(homedir(), '.plur')) ? readdirSync(join(homedir(), '.plur')) : null).toEqual(before)
  })
})
