import type { LlmFunction } from '@plur-ai/core'

/** Largest reply body accepted, the same as the CLI's command bridge. */
export const MAX_HTTP_LLM_BYTES = 4 * 1024 * 1024
/** Default limit for one call, reply body included. */
export const DEFAULT_HTTP_LLM_TIMEOUT_MS = 10 * 60_000

export interface HttpLlmOptions {
  timeoutMs?: number
  maxBytes?: number
  /** Stops the call early. */
  signal?: AbortSignal
}

/** The reply as JSON; stops reading, with an error, past `maxBytes`. */
async function readJson(response: Response, maxBytes: number): Promise<any> {
  if (!response.body) return response.json() // nothing to bound
  const chunks: Uint8Array[] = []
  let total = 0
  // Leaving the loop early cancels the stream, which closes the connection.
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    total += chunk.byteLength
    if (total > maxBytes) throw new Error(`The model endpoint sent more than ${maxBytes} bytes; the reply was dropped.`)
    chunks.push(chunk)
  }
  return JSON.parse(new TextDecoder().decode(Buffer.concat(chunks)))
}

/** An OpenAI-compatible chat-completions client as an LlmFunction, bounded in time and reply size (#1939). */
export function makeHttpLlm(baseUrl: string, apiKey: string, model = 'gpt-4o-mini', opts: HttpLlmOptions = {}): LlmFunction {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_HTTP_LLM_TIMEOUT_MS
  return async (prompt: string): Promise<string> => {
    const timeout = AbortSignal.timeout(timeoutMs)
    try {
      const response = await fetch(`${baseUrl.replace(/\/$/, '')}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model,
          messages: [{ role: 'user', content: prompt }],
          temperature: 0.1,
        }),
        signal: opts.signal ? AbortSignal.any([timeout, opts.signal]) : timeout,
      })
      if (!response.ok) {
        await response.body?.cancel().catch(() => {})
        throw new Error(`LLM API error: ${response.status} ${response.statusText}`)
      }
      const data = await readJson(response, opts.maxBytes ?? MAX_HTTP_LLM_BYTES)
      return data.choices?.[0]?.message?.content ?? ''
    } catch (err) {
      if (timeout.aborted && !opts.signal?.aborted) throw new Error(`The model endpoint did not answer within ${timeoutMs / 1000}s.`)
      throw err
    }
  }
}

/** The LLM configured by environment: OpenRouter first, then OpenAI; undefined when neither key is set. */
export function llmFromEnv(): LlmFunction | undefined {
  const openrouterKey = process.env.OPENROUTER_API_KEY
  const openaiKey = process.env.OPENAI_API_KEY
  if (openrouterKey) return makeHttpLlm('https://openrouter.ai/api/v1', openrouterKey, 'openai/gpt-4o-mini')
  if (openaiKey) return makeHttpLlm('https://api.openai.com/v1', openaiKey, 'gpt-4o-mini')
  return undefined
}
