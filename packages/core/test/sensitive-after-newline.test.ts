import { describe, expect, it } from 'vitest'
import { mkdtempSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Plur } from '../src/index.js'

describe('a sensitive value at the start of a line', () => {
  // Fields beside the statement are scanned as JSON, where the line break is the letters \n.
  it.each(['Note:\npassword is hunter2', 'Host:\ndb.internal', 'Endpoint:\t8.8.4.4:8443'])('keeps a shared memory on this machine: %j', async rationale => {
    const plur = new Plur({ path: mkdtempSync(join(tmpdir(), 'plur-newline-')), autoDiscover: false })
    const saved = await plur.learn('How to reach the machine', { scope: 'group:ops', rationale })
    expect(saved).toMatchObject({ scope: 'local', visibility: 'private' })
  })
})
