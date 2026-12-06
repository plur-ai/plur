import { describe, it, expect, vi, afterEach } from 'vitest'
import { createServer, type RequestListener } from 'http'
import type { AddressInfo } from 'net'
import { makeHttpLlm, llmFromEnv } from '../src/llm.js'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('makeHttpLlm', () => {
  it('posts one user message to <base>/chat/completions and returns the first choice', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const out = await makeHttpLlm('https://llm.example.com/v1/', 'k', 'm')('hello')
    expect(out).toBe('ok')
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://llm.example.com/v1/chat/completions')
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer k')
    expect(JSON.parse(init.body as string)).toEqual({ model: 'm', messages: [{ role: 'user', content: 'hello' }], temperature: 0.1 })
  })

  it('throws on a non-2xx response and returns an empty string when there is no choice', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 429, statusText: 'Too Many Requests' })))
    await expect(makeHttpLlm('https://x', 'k')('p')).rejects.toThrow('LLM API error: 429 Too Many Requests')
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })))
    expect(await makeHttpLlm('https://x', 'k')('p')).toBe('')
  })
})

// #1939. A real server: what matters is that the connection is given up.
describe('makeHttpLlm is bounded', () => {
  async function against(handler: RequestListener, run: (url: string) => Promise<void>) {
    let closed!: () => void
    const connectionClosed = new Promise<void>(r => { closed = r })
    const server = createServer((req, res) => { res.on('close', closed); handler(req, res) })
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
    try {
      await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)
      await connectionClosed
    } finally {
      server.closeAllConnections()
      await new Promise(r => server.close(r))
    }
  }
  const drip = (bytes: number, everyMs: number): RequestListener => (_req, res) => {
    const timer = setInterval(() => res.write('x'.repeat(bytes)), everyMs)
    res.on('close', () => clearInterval(timer))
  }

  it('a server that never answers: a named error at the timeout', () =>
    against(() => {}, url => expect(makeHttpLlm(url, 'k', 'm', { timeoutMs: 200 })('p')).rejects.toThrow('did not answer within 0.2s')), 5_000)

  it('a reply that never ends: a named error at the timeout', () =>
    against(drip(1, 20), url => expect(makeHttpLlm(url, 'k', 'm', { timeoutMs: 300 })('p')).rejects.toThrow('did not answer within 0.3s')), 5_000)

  it('a reply over 4 MB: a named error, without waiting for the rest', () =>
    against(drip(1024 * 1024, 1), url => expect(makeHttpLlm(url, 'k')('p')).rejects.toThrow('sent more than 4194304 bytes')), 5_000)

  it('the caller can stop a call', () =>
    against(() => {}, url => expect(makeHttpLlm(url, 'k', 'm', { signal: AbortSignal.timeout(100) })('p')).rejects.toThrow(/abort/i)), 5_000)
})

describe('llmFromEnv', () => {
  it('prefers OpenRouter, falls back to OpenAI, and is undefined with neither key', async () => {
    const fetchMock = vi.fn(async () => new Response('{"choices":[{"message":{"content":""}}]}', { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    vi.stubEnv('OPENROUTER_API_KEY', '')
    vi.stubEnv('OPENAI_API_KEY', '')
    expect(llmFromEnv()).toBeUndefined()
    vi.stubEnv('OPENAI_API_KEY', 'oa')
    await llmFromEnv()!('p')
    expect((fetchMock.mock.calls[0] as unknown as [string])[0]).toBe('https://api.openai.com/v1/chat/completions')
    vi.stubEnv('OPENROUTER_API_KEY', 'or')
    await llmFromEnv()!('p')
    expect((fetchMock.mock.calls[1] as unknown as [string])[0]).toBe('https://openrouter.ai/api/v1/chat/completions')
  })
})
