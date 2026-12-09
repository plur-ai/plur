/**
 * #1973: a read an agent makes by calling a tool tells the team server
 * `X-Plur-Source: tool`, never a hook value.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { Plur } from '@plur-ai/core'
import { getToolDefinitions } from '../src/tools.js'
import { StubServer } from '../../core/test/helpers/stub-server.js'

/**
 * The headers of the last POST /api/v1/recall the stub received. Read from the
 * stub's own HTTP server, so the shared helper stays as it is.
 */
let lastRecallHeaders: Record<string, string | string[] | undefined> | null = null
function recordRecallHeaders(stub: StubServer): void {
  const http = (stub as unknown as { server: import('http').Server | null }).server
  if (!http) throw new Error('start the stub before recording its headers')
  http.on('request', req => {
    if (req.method === 'POST' && req.url?.split('?')[0] === '/api/v1/recall') lastRecallHeaders = { ...req.headers }
  })
}

const TOKEN = 'trigger-1973-token'
const TEAM_SCOPE = 'group:plur/plur-ai/engineering'
const tool = (name: string) => getToolDefinitions('full').find(t => t.name === name)!

let server: StubServer
let baseUrl: string
const dirs: string[] = []

function plurFor(): Plur {
  const dir = mkdtempSync(join(tmpdir(), 'plur-mcp-trigger-'))
  dirs.push(dir)
  writeFileSync(
    join(dir, 'config.yaml'),
    `embeddings:\n  enabled: false\nstores:\n  - url: "${baseUrl}"\n    token: "${TOKEN}"\n    scope: "${TEAM_SCOPE}"\n`,
  )
  return new Plur({ path: dir })
}

beforeAll(async () => {
  server = new StubServer(TOKEN)
  baseUrl = (await server.start()).url
  recordRecallHeaders(server)
})
afterAll(async () => {
  await server.stop()
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})
beforeEach(() => { server.reset(); lastRecallHeaders = null })

describe('tool calls report tool (#1973)', () => {
  for (const mode of ['keyword', 'hybrid'] as const) {
    it(`plur_recall (${mode}) sends X-Plur-Source: tool`, async () => {
      await tool('plur_recall').handler({ query: 'remote statement', mode, scope: 'project:plur/anything' }, plurFor())
      expect(server.recallCalls).toBe(1)
      expect(lastRecallHeaders?.['x-plur-source']).toBe('tool')
    })
  }

  it('plur_inject (hybrid) sends X-Plur-Source: tool', async () => {
    await tool('plur_inject').handler({ task: 'remote statement', mode: 'hybrid', scope: 'project:plur/anything' }, plurFor())
    expect(server.recallCalls).toBe(1)
    expect(lastRecallHeaders?.['x-plur-source']).toBe('tool')
  })
})
