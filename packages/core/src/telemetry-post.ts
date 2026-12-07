/** POST `payload` as JSON. False when it was not accepted within `timeoutMs`, for any reason; it does not throw. */
export async function postJson(endpoint: string, payload: unknown, timeoutMs: number, fetchImpl = globalThis.fetch): Promise<boolean> {
  if (!fetchImpl) return false
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal,
    })
    return res.ok
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}
