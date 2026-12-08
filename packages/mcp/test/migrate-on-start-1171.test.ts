// Starting the MCP server on an old store brings it to the current schema, with a backup (#1171).
import { afterEach, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { CURRENT_SCHEMA_VERSION, getSchemaVersion } from '@plur-ai/core'
import { createServer } from '../src/server.js'

const dir = mkdtempSync(join(tmpdir(), 'plur-mcp-1171-'))
afterEach(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }) })

it('an MCP server started on schema 0 leaves the store at the current version', async () => {
  vi.stubEnv('PLUR_PATH', dir)
  writeFileSync(join(dir, 'config.yaml'), 'schema_version: 0\nembeddings:\n  enabled: false\nindex: false\n')
  writeFileSync(join(dir, 'engrams.yaml'), 'engrams:\n  - id: ENG-2026-0105-001\n    statement: Deploy on Mondays\n    type: behavioral\n    scope: global\n    status: active\n')
  const server = await createServer()
  await vi.waitFor(() => expect(getSchemaVersion(join(dir, 'config.yaml'))).toBe(CURRENT_SCHEMA_VERSION), { timeout: 20_000 })
  expect(existsSync(join(dir, 'engrams.yaml.bak.0'))).toBe(true)
  await server.close()
}, 30_000)
