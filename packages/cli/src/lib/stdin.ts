import { readSync } from 'fs'

/** All of stdin as text, for a command that is given a value there (`--token -`). */
export async function readStdin(): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  return Buffer.concat(chunks).toString('utf8')
}

/**
 * The payload an editor writes to a hook's stdin: a JSON object, or `{}` when
 * it is missing, cut off or anything else. Reads synchronously and does not throw.
 */
export function readHookPayload(): Record<string, unknown> {
  const chunks: Buffer[] = []
  const buf = Buffer.alloc(65536)
  try {
    for (let n; (n = readSync(0, buf, 0, buf.length, null)) > 0;) chunks.push(Buffer.from(buf.subarray(0, n)))
  } catch { /* closed or unreadable: what arrived so far decides */ }
  try {
    const v: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {}
  } catch {
    return {}
  }
}
