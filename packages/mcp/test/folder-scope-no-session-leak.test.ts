import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Plur } from '@plur-ai/core'
import {
  FOLDER_SCOPE,
  _resetSessionTelemetry,
  getToolDefinitions,
  type FolderScopeContext,
} from '../src/tools.js'

function toolByName(name: string) {
  const tool = getToolDefinitions('full').find(t => t.name === name)
  if (!tool) throw new Error(`tool not found: ${name}`)
  return tool
}

function makeFolderCtx(scope: string | null, key = `/tmp/work/${scope ?? 'local'}`): FolderScopeContext {
  const resolved = { scope, key }
  return {
    resolve: async () => resolved,
    admitted: () => resolved,
  }
}

describe('folder-scoped MCP calls do not leak synthetic session scopes (D11)', () => {
  let root: string
  let plur: Plur

  beforeEach(async () => {
    _resetSessionTelemetry()
    root = mkdtempSync(join(tmpdir(), 'plur-mcp-no-leak-'))
    plur = new Plur({ path: root })
  })

  afterEach(async () => {
    _resetSessionTelemetry()
    await plur.close()
    rmSync(root, { recursive: true, force: true })
  })

  it('routes folder-scoped learn/recall/inject/episodeToEngram without adding keys to Plur._sessionScopes', async () => {
    const learn = toolByName('plur_learn')
    const recall = toolByName('plur_recall')
    const inject = toolByName('plur_inject')
    const episodeToEngram = toolByName('plur_episode_to_engram')

    const scopes = ['project:alpha', 'project:beta', 'project:gamma']
    for (const s of scopes) {
      const ctx = makeFolderCtx(s)
      const learned = await learn.handler(
        { statement: `Convention for ${s}: always run build before commit`, [FOLDER_SCOPE]: ctx },
        plur,
      ) as Record<string, unknown>
      expect(learned.scope).toBe(s)
      expect(plur.trackedSessionScopes()).toEqual([])

      await recall.handler(
        { query: `Convention for ${s}`, [FOLDER_SCOPE]: ctx },
        plur,
      )
      expect(plur.trackedSessionScopes()).toEqual([])

      await inject.handler(
        { task: `Convention for ${s}`, mode: 'hybrid', [FOLDER_SCOPE]: ctx },
        plur,
      )
      expect(plur.trackedSessionScopes()).toEqual([])
    }

    const ep = plur.capture('Episode promoted in folder scope', { channel: 'mcp' })
    const promoted = await episodeToEngram.handler(
      { episode_id: ep.id, [FOLDER_SCOPE]: makeFolderCtx('project:delta') },
      plur,
    ) as Record<string, unknown>
    expect(promoted.id).toBeDefined()
    const stored = await plur.getByIds([String(promoted.id)])
    expect(stored[0]?.scope).toBe('project:delta')
    expect(plur.trackedSessionScopes()).toEqual([])
  })

  it('preserves precedence: explicit scope > active session scope > defaultScope > process default', async () => {
    plur.setSessionScope('project:process-default')
    const learn = toolByName('plur_learn')
    const sessionStart = toolByName('plur_session_start')

    // 1. No active session: folder defaultScope beats process default, without leaking
    const folderCtx = makeFolderCtx('project:folder-scope', '/tmp/ws-a')
    const fromFolder = await learn.handler(
      { statement: 'Uses folder defaultScope over process default', [FOLDER_SCOPE]: folderCtx },
      plur,
    ) as Record<string, unknown>
    expect(fromFolder.scope).toBe('project:folder-scope')
    expect(plur.trackedSessionScopes()).toEqual([])

    // 2. Explicit per-call scope beats folder defaultScope
    const explicit = await learn.handler(
      { statement: 'Uses explicit per-call scope', scope: 'project:explicit', [FOLDER_SCOPE]: folderCtx },
      plur,
    ) as Record<string, unknown>
    expect(explicit.scope).toBe('project:explicit')
    expect(plur.trackedSessionScopes()).toEqual([])

    // 3. Active session scope beats folder defaultScope
    const started = await sessionStart.handler(
      { task: 'precedence test', default_scope: 'project:session-scope', [FOLDER_SCOPE]: folderCtx },
      plur,
    ) as Record<string, unknown>
    const sid = String(started.session_id)
    const fromSession = await learn.handler(
      { statement: 'Uses active session scope over folder default', session_id: sid, [FOLDER_SCOPE]: folderCtx },
      plur,
    ) as Record<string, unknown>
    expect(fromSession.scope).toBe('project:session-scope')
    // Only the real session id is tracked — never any synthetic NUL-prefixed key.
    expect(plur.trackedSessionScopes()).toEqual([sid])
  })
})
