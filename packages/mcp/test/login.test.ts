import { expect, it } from 'vitest'
import { join } from 'path'
import { serverPidPath } from '../src/server.js'

// `plur login` looks for this file to say whether a server is running.
it('serverPidPath is server.pid in the PLUR home', () => {
  expect(serverPidPath('/home/x/.plur')).toBe(join('/home/x/.plur', 'server.pid'))
})
