/**
 * plur_recall_hybrid is gone (#1891).
 *
 * It was announced as deprecated in 0.16 with removal in 0.18 and still
 * shipped in 0.24.0. Tool directories counted it as a duplicate of
 * plur_recall, and plur_admin used it as its own example action, so the one
 * place that teaches agents how to call admin actions pointed at a deprecated
 * tool. plur_recall (mode defaults to hybrid) is the replacement.
 */
import { describe, it, expect } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { Plur } from '@plur-ai/core'
import { getToolDefinitions, describeToolSurface } from '../src/tools.js'

const isDeprecated = (t: { description: string; annotations?: { title?: string } }) =>
  /^\[Deprecated/i.test(t.description) || /deprecated/i.test(t.annotations?.title ?? '')

describe('plur_recall_hybrid is removed (#1891)', () => {
  it('is in neither the lean nor the full tool list', () => {
    expect(getToolDefinitions('lean').map(t => t.name)).not.toContain('plur_recall_hybrid')
    expect(getToolDefinitions('full').map(t => t.name)).not.toContain('plur_recall_hybrid')
    expect(getToolDefinitions('cursor').map(t => t.name)).not.toContain('plur_recall_hybrid')
  })

  it('is not a plur_admin action', () => {
    expect(describeToolSurface('lean').admin_actions).not.toContain('plur_recall_hybrid')
  })

  it('plur_admin answers a call to it with the removal and what to call instead', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'plur-recall-hybrid-gone-'))
    try {
      const admin = getToolDefinitions('lean').find(t => t.name === 'plur_admin')!
      const res = await admin.handler({ action: 'plur_recall_hybrid', args: { query: 'x' } }, new Plur({ path: dir })) as any
      expect(res._isError).toBe(true)
      expect(res.error).toMatch(/plur_recall_hybrid" was removed in 0\.25\.0/)
      expect(res.replacement).toBe('plur_recall')
      expect(res.hint).toMatch(/Call plur_recall instead/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('plur_admin description names no deprecated tool, and its example is a current action', () => {
    const admin = getToolDefinitions('lean').find(t => t.name === 'plur_admin')!
    expect(admin.description).not.toContain('plur_recall_hybrid')
    const example = admin.description.match(/Example: \{ action: "([a-z_]+)"/)
    expect(example).not.toBeNull()
    const exampleTool = getToolDefinitions('full').find(t => t.name === example![1])
    expect(exampleTool, `example action ${example![1]} is not a tool`).toBeDefined()
    expect(isDeprecated(exampleTool!), `example action ${example![1]} is deprecated`).toBe(false)
  })

  it('no tool in the full list is still marked as the deprecated recall alias', () => {
    for (const t of getToolDefinitions('full')) {
      expect(t.description, `${t.name} still describes the removed alias`).not.toMatch(/plur_recall_hybrid/)
    }
  })
})
