/**
 * The link the user is given (and that is logged, opened in the browser and put
 * in tool replies) carries the user code at most, never the device code: the
 * device code is what the client polls with, so whoever holds it can collect
 * the key.
 */
import { describe, it, expect } from 'vitest'
import { startDeviceSignIn } from '../src/device-sign-in.js'

const ORIGIN = 'https://plur.example.com'
const DEVICE_CODE = 'dc_secret_device_code_0123456789'
const USER_CODE = 'BCDF-GHJK'

function serverAnswering(extra: Record<string, unknown>) {
  return (async () => new Response(JSON.stringify({
    device_code: DEVICE_CODE,
    user_code: USER_CODE,
    verification_uri: `${ORIGIN}/me/device`,
    interval: 5,
    expires_in: 600,
    ...extra,
  }), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch
}

describe('device sign-in link', () => {
  it('uses a pre-filled link on the server origin that carries the user code', async () => {
    const s = await startDeviceSignIn({ server: ORIGIN, fetch: serverAnswering({ verification_uri_complete: `${ORIGIN}/me/device?code=${USER_CODE}` }) })
    expect(s.link).toBe(`${ORIGIN}/me/device?code=${USER_CODE}`)
  })

  it('falls back to the plain page when the pre-filled link carries the device code', async () => {
    const s = await startDeviceSignIn({ server: ORIGIN, fetch: serverAnswering({ verification_uri_complete: `${ORIGIN}/approve?device_code=${DEVICE_CODE}` }) })
    expect(s.link).toBe(`${ORIGIN}/me/device`)
    expect(s.link).not.toContain(DEVICE_CODE)
  })

  it('refuses a sign-in page that carries the device code', async () => {
    await expect(startDeviceSignIn({ server: ORIGIN, fetch: serverAnswering({ verification_uri: `${ORIGIN}/me/device?d=${DEVICE_CODE}` }) }))
      .rejects.toThrow()
  })
})
