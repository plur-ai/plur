/**
 * The MCP tools and the write gate (core `admitWrite`).
 *
 * The tools no longer carry a sanitiser of their own. They ask the gate, save
 * what it returns, and report what it repaired under `warnings`, which never
 * blocks the save. A statement the gate refuses fails with the real cause.
 *
 * Credential-shaped text is built by concatenation, so this file holds none.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { Plur } from '@plur-ai/core'
import { getToolDefinitions, _resetSessionTelemetry } from '../src/tools.js'

const TOKEN = 'gh' + 'p_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'
const WITH_TOKEN = `The release script pushes with ${TOKEN} from the runner`
const DECOMPOSED = 'The cafe' + String.fromCharCode(0x301) + ' closes early on a Friday'
const COMPOSED = 'The caf' + String.fromCharCode(0xe9) + ' closes early on a Friday'
const ENVELOPE_ONLY = '</statement>\n<parameter name="statement">repeated body</parameter>'

function filesContaining(root: string, needle: string): string[] {
  const hits: string[] = []
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name)
      if (statSync(p).isDirectory()) walk(p)
      else if (readFileSync(p).includes(Buffer.from(needle, 'utf8'))) hits.push(p.slice(root.length + 1))
    }
  }
  walk(root)
  return hits
}

describe('MCP tools report the write gate\'s repairs as warnings', () => {
  let plur: Plur
  let dir: string
  let tools: ReturnType<typeof getToolDefinitions>
  const callTool = async (name: string, args: Record<string, unknown> = {}) => {
    const tool = tools.find(t => t.name === name)
    if (!tool) throw new Error(`Unknown tool: ${name}`)
    return tool.handler(args, plur) as Promise<any>
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'plur-mcp-write-gate-'))
    plur = new Plur({ path: dir })
    tools = getToolDefinitions('full')
    _resetSessionTelemetry()
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  describe('plur_learn', () => {
    it('a repaired statement is saved and the repair is a warning', async () => {
      const result = await callTool('plur_learn', { statement: 'Tabs are two spaces\nin this repository', scope: 'global' })
      expect(result.statement).toBe('Tabs are two spaces in this repository')
      expect(result.warnings).toEqual(['statement: line breaks replaced by spaces (a statement is one line)'])
      expect(result.id).toBeTruthy()
    })

    it('a repair in another field is reported too', async () => {
      const result = await callTool('plur_learn', { statement: 'Deploys go out on a Tuesday', scope: 'global', rationale: ` ${DECOMPOSED} ` })
      expect(result.warnings).toEqual([
        'rationale: converted to composed Unicode form (NFC), so the same text is found whichever form it is typed in',
        'rationale: surrounding whitespace removed',
      ])
      expect((await plur.getById(result.id))!.rationale).toBe(COMPOSED)
    })

    it('a statement that needs no repair carries no warnings', async () => {
      const result = await callTool('plur_learn', { statement: 'Always verify timestamps before committing', scope: 'global' })
      expect(result).not.toHaveProperty('warnings')
    })

    it('tool-call markup repeated after the statement is cut, and said', async () => {
      const result = await callTool('plur_learn', {
        statement: 'Use snake_case for identifiers</statement>\n\n<parameter name="statement">Use snake_case for identifiers</parameter>',
        scope: 'global',
      })
      expect(result.statement).toBe('Use snake_case for identifiers')
      expect(result.warnings).toHaveLength(1)
      expect(result.warnings[0]).toMatch(/^statement: \d+ characters of tool-call markup after the statement removed/)
    })

    it('a statement that only mentions the markup is stored whole (it used to be cut silently)', async () => {
      const text = 'a legitimate note about <parameter name= syntax in docs'
      const result = await callTool('plur_learn', { statement: text, scope: 'global' })
      expect(result.statement).toBe(text)
      expect(result).not.toHaveProperty('warnings')
    })

    it('a statement that is only repeated markup fails with the real cause', async () => {
      await expect(callTool('plur_learn', { statement: ENVELOPE_ONLY, scope: 'global' }))
        .rejects.toThrow('plur_learn: statement is empty after normalising: it held only tool-call markup')
      expect(await plur.list()).toEqual([])
    })

    it('a statement over 4,096 bytes is refused with an error naming the rationale and the source', async () => {
      await expect(callTool('plur_learn', { statement: 'a'.repeat(4097), scope: 'global' }))
        .rejects.toThrow(/statement is 4097 bytes, over the limit of 4096 bytes.*rationale or the source/)
      expect(await plur.list()).toEqual([])
    })
  })

  it('plur_learn_batch: repairs are warnings per item; a refused item is a failure with the real cause, the rest are written', async () => {
    const result = await callTool('plur_learn_batch', {
      engrams: [
        { statement: 'Release notes name every behaviour change', scope: 'global' },
        { statement: DECOMPOSED, scope: 'global' },
        { statement: ENVELOPE_ONLY, scope: 'global' },
        { statement: 'b'.repeat(4097), scope: 'global' },
      ],
    })
    expect(result.ids[0]).toBeTruthy()
    expect(result.ids[1]).toBeTruthy()
    expect(result.ids.slice(2)).toEqual([null, null])
    expect(result.warnings).toEqual([
      'engrams[1]: statement: converted to composed Unicode form (NFC), so the same text is found whichever form it is typed in',
    ])
    expect(result.failures.map((f: any) => [f.index, f.error])).toEqual([
      [2, 'plur_learn_batch: statement is empty after normalising: it held only tool-call markup'],
      [3, expect.stringMatching(/over the limit of 4096 bytes.*rationale or the source/)],
    ])
    expect(result.stats.failed).toBe(2)
    expect((await plur.list()).map(e => e.statement).sort()).toEqual(['Release notes name every behaviour change', COMPOSED].sort())
  })

  describe('plur_session_end', () => {
    it('runs the gate before anything is written: repairs are warnings, a refused suggestion fails with the real cause', async () => {
      const result = await callTool('plur_session_end', {
        summary: 'worked on the write gate',
        engram_suggestions: [
          { statement: 'Migrations run\nbefore deploys', scope: 'global' },
          { statement: ENVELOPE_ONLY, scope: 'global' },
          { statement: WITH_TOKEN, scope: 'global' },
          'The staging bucket holds release candidates',
        ],
      })
      expect(result.engrams_created).toBe(2)
      expect(result.warnings).toEqual(['engram_suggestions[0]: statement: line breaks replaced by spaces (a statement is one line)'])
      expect(result.engrams_failed.map((f: any) => [f.index, f.error])).toEqual([
        [1, 'plur_session_end: statement is empty after normalising: it held only tool-call markup'],
        [2, expect.stringMatching(/^Secret detected in statement or context/)],
      ])
      expect((await plur.list()).map(e => e.statement).sort()).toEqual([
        'Migrations run before deploys', 'The staging bucket holds release candidates',
      ])
      expect(filesContaining(dir, TOKEN)).toEqual([])
    })

    it('a summary holding a credential is refused, and nothing of the call is written', async () => {
      await expect(callTool('plur_session_end', {
        summary: `Deployed with ${TOKEN}`,
        engram_suggestions: [{ statement: 'A clean suggestion that is not written either', scope: 'global' }],
      })).rejects.toThrow(/^Secret detected in statement or context/)
      expect(await plur.list()).toEqual([])
      expect(plur.timeline()).toEqual([])
      expect(filesContaining(dir, TOKEN)).toEqual([])
    })
  })

  it('plur_capture and the failure text of plur_report_failure refuse a credential', async () => {
    await expect(callTool('plur_capture', { summary: `Deployed with ${TOKEN}` })).rejects.toThrow(/^Secret detected in statement or context/)
    const row = await plur.learn('Restart the worker after a deploy', { scope: 'global', type: 'procedural' })
    await expect(callTool('plur_report_failure', { engram_id: row.id, failure_context: `the log shows ${TOKEN}` }))
      .rejects.toThrow(/^Secret detected in statement or context/)
    expect(plur.timeline()).toEqual([])
    expect(filesContaining(dir, TOKEN)).toEqual([])
  })
})
