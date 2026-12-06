/**
 * The shared stub team server, with a log of every request it received.
 *
 * Kept beside the tests that use it rather than in `test/helpers/`: the helpers
 * there are shared with the promise evals and change only in an evals change.
 * This wraps an instance from the outside and leaves the helper as it is.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { StubServer } from './helpers/stub-server.js'

export interface RecordedRequest { method: string; path: string; body: string }

export type RecordingStubServer = StubServer & {
  /** Every request received, in arrival order, with its raw body. Cleared by reset(). */
  requestLog: RecordedRequest[]
}

export function recordingStubServer(token: string): RecordingStubServer {
  const server = new StubServer(token) as RecordingStubServer
  server.requestLog = []
  const inner = server as unknown as { handleRequest(req: IncomingMessage, res: ServerResponse): void }
  const handle = inner.handleRequest.bind(server)
  inner.handleRequest = (req, res) => {
    // Copy the body as the HTTP parser hands it to the request stream, without
    // reading the stream: a `data` listener here would start it flowing before
    // a route that waits first attaches its own, and that route would lose the
    // body. Recorded whether or not the route reads it.
    const entry: RecordedRequest = { method: req.method ?? 'GET', path: req.url ?? '/', body: '' }
    server.requestLog.push(entry)
    const push = req.push.bind(req)
    req.push = (chunk: unknown, encoding?: BufferEncoding) => {
      if (chunk != null) entry.body += Buffer.isBuffer(chunk) ? chunk.toString('utf-8') : String(chunk)
      return push(chunk, encoding)
    }
    handle(req, res)
  }
  const reset = server.reset.bind(server)
  server.reset = () => { reset(); server.requestLog = [] }
  return server
}
