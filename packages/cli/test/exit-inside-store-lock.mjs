/**
 * Test preload (`node --import <this> cli.js hook-codex-…`): puts a hook at its
 * exit step while its abandoned hybrid search is taking the store lock, every
 * time, whatever the load on the machine (#1343).
 *
 * Two events wait for each other, so no delay has to be long enough:
 * - `runCodexHook` writes '' to stdout as its last act before exiting. That
 *   write reports "not drained" until a store lock acquisition has started.
 * - The acquisition (core's `link` of `engrams.yaml.lock`) is held open until
 *   the hook is at that step, and 300 ms longer. A hook that exits without
 *   waiting does so inside those 300 ms.
 *
 * PLUR_TEST_EXIT_AT says which half of the acquisition is held:
 *   held       the lock file is on disk, the call has not returned
 *   in-flight  the call is issued, the file is not on disk yet. A real link can
 *              still land after `process.exit()`, so an exit handler lands it.
 *
 * PLUR_TEST_EXIT_LOG receives one line per event, so a test can prove that the
 * race happened. A preload that wraps a call core no longer makes is inert.
 */
import fsp from 'node:fs/promises'
import { appendFileSync, linkSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'

const log = event => appendFileSync(process.env.PLUR_TEST_EXIT_LOG, event + '\n')
const signal = () => { let fire; const seen = new Promise(r => { fire = r }); return { seen, fire } }
const acquiring = signal()
const exiting = signal()
let started = false

const realLink = fsp.link
fsp.link = async function heldLockLink(from, to) {
  if (started || !String(to).endsWith('engrams.yaml.lock')) return realLink.call(this, from, to)
  started = true
  const inFlight = process.env.PLUR_TEST_EXIT_AT === 'in-flight'
  const land = () => { try { linkSync(from, to) } catch { /* source gone */ } }
  if (inFlight) process.on('exit', land)
  else await realLink.call(this, from, to)
  acquiring.fire()
  await exiting.seen
  await new Promise(r => setTimeout(r, 300))
  if (inFlight) {
    process.off('exit', land)
    await realLink.call(this, from, to)
  }
  log('acquired')
}
syncBuiltinESMExports()

const realWrite = process.stdout.write
process.stdout.write = function gatedWrite(chunk, ...rest) {
  if (chunk !== '') return realWrite.call(this, chunk, ...rest)
  void acquiring.seen.then(() => {
    log('exit-step')
    exiting.fire()
    process.stdout.emit('drain')
  })
  return false
}
