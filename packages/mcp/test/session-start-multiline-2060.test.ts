import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { Plur } from '@plur-ai/core'
import { formatSessionStartMcpContent } from '../src/session-start-format.js'

describe('plur_session_start multiline output (#2060)', () => {
  it('splits a >50,000-char engram payload so no line exceeds 3,000 characters in raw or JSON form', () => {
    const lines: string[] = ['## Constraints']
    const ids: string[] = []
    for (let i = 1; i <= 450; i++) {
      const id = `ENG-2026-1220-${String(i).padStart(4, '0')}`
      ids.push(id)
      lines.push(`[${id}] Rule ${i}: always verify the deployment pipeline state before merging changes to production branches.`)
    }
    const text = lines.join('\n')
    expect(text.length).toBeGreaterThan(50_000)

    const content = formatSessionStartMcpContent({
      session_id: 'sess-2060',
      memory: { status: 'loaded', engrams_selected: ids.length, engrams_shown: ids.length, page: 1, pages: 1, chars: text.length, budget: 100_000 },
      guide: '## PLUR Quick Start\nCall plur_learn on corrections.',
      engrams: { text, count: ids.length, injected_ids: ids },
    })

    expect(content.length).toBeGreaterThan(2)
    const meta = JSON.parse(content[0]!.text)
    expect(meta.session_id).toBe('sess-2060')
    expect(meta.engrams.count).toBe(ids.length)
    expect(meta.engrams.text).toBeUndefined()
    expect(meta.engrams.delivered_in_blocks).toBe(content.length - 1)

    const rawCombined = content.map(b => b.text).join('\n')
    expect(rawCombined.length).toBeGreaterThan(50_000)
    const maxRawLine = Math.max(...rawCombined.split('\n').map(l => l.length))
    expect(maxRawLine).toBeLessThan(3_000)

    const jsonSerializedBlocks = JSON.stringify(content.slice(1), null, 2)
    const maxJsonLine = Math.max(...jsonSerializedBlocks.split('\n').map(l => l.length))
    expect(maxJsonLine).toBeLessThan(3_000)

    // Middle rule must survive intact (not head/tail truncated).
    expect(rawCombined).toContain('[ENG-2026-1220-0200] Rule 200:')
  })

  describe('over MCP wire', () => {
    let home: string
    let root: string
    let workspace: string
    let client: Client | undefined

    beforeEach(async () => {
      home = realpathSync(mkdtempSync(join(tmpdir(), 'plur-2060-home-')))
      root = join(home, '.plur')
      workspace = join(home, 'ws')
      mkdirSync(root, { recursive: true })
      mkdirSync(workspace, { recursive: true })
      writeFileSync(join(root, 'config.yaml'), 'index: false\nembeddings:\n  enabled: false\n')
      writeFileSync(join(root, 'folders.yaml'), `folders:\n  - path: ${JSON.stringify(workspace)}\n    plur: on\n`)
      const plur = new Plur({ path: root, autoDiscover: false })
      await plur.learn('Never skip schema validation before persisting config changes', { domain: 'ops', tags: ['deploy', 'config'] })
      await plur.learn('Always tag release builds with semantic version numbers', { domain: 'ops', tags: ['deploy', 'release'] })
      plur.close()
    })

    afterEach(async () => {
      await client?.close()
      client = undefined
      rmSync(home, { recursive: true, force: true })
    })

    it('delivers metadata JSON in content[0] and plain-text multiline engrams in content[1..]', async () => {
      client = new Client({ name: 'test-2060', version: '1' })
      const env = {
        PATH: process.env.PATH ?? '',
        HOME: home,
        USERPROFILE: home,
        XDG_CONFIG_HOME: join(home, '.config'),
        PLUR_PATH: root,
        PLUR_TOOL_PROFILE: 'full',
      }
      await client.connect(new StdioClientTransport({
        command: process.execPath,
        args: [join(__dirname, '../dist/index.js')],
        cwd: workspace,
        env,
        stderr: 'ignore',
      }))

      const res = await client.callTool({
        name: 'plur_session_start',
        arguments: { task: 'deploy config release' },
      })
      const blocks = res.content as Array<{ type: string; text: string }>
      expect(blocks.length).toBeGreaterThanOrEqual(2)
      const meta = JSON.parse(blocks[0]!.text)
      expect(meta.session_id).toBeTruthy()
      expect(meta.engrams.count).toBeGreaterThanOrEqual(2)
      expect(meta.engrams.text).toBeUndefined()

      const engramBlocks = blocks.slice(1).map(c => c.text).join('\n')
      expect(engramBlocks).toContain('\n')
      expect(engramBlocks).toContain('Never skip schema validation')
      expect(engramBlocks).toContain('Always tag release builds')
    })
  })
})
