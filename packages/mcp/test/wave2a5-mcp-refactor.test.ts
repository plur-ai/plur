import { describe, it, expect, afterEach } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { Client } from '@modelcontextprotocol/client'
import { InMemoryTransport } from '@modelcontextprotocol/server'
import { Plur, settleVersionChecks, clearVersionCache } from '@plur-ai/core'
import { createServer } from '../src/server.js'
import {
  CURSOR_CORE_TOOL_NAMES, _resetActiveToolProfile, _resetSessionTelemetry,
  getToolDefinitions, validateToolArgs,
} from '../src/tools.js'
import { ADMIN_UNGATED_TOOLS, FOLDER_GATED_TOOLS, parseProcStat } from '../src/folder-gate.js'

const dirs: string[] = []
function tmpDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  _resetSessionTelemetry()
  _resetActiveToolProfile()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('Wave 2A-5: per-server state isolation', () => {
  it('isolates activeToolProfile and session telemetry across concurrent createServer instances', async () => {
    const dirA = tmpDir('plur-srv-a-')
    const dirB = tmpDir('plur-srv-b-')
    const plurA = new Plur({ path: dirA })
    const plurB = new Plur({ path: dirB })
    await plurA.learn('Always prefer pnpm in repo A', { scope: 'global' })
    await plurB.learn('Always prefer pnpm in repo B', { scope: 'global' })

    const serverA = await createServer(plurA, { profile: 'full', folder: dirA, discovery: false })
    const serverB = await createServer(plurB, { profile: 'lean', folder: dirB, discovery: false })
    await settleVersionChecks()
    clearVersionCache()

    const [cAT, sAT] = InMemoryTransport.createLinkedPair()
    const [cBT, sBT] = InMemoryTransport.createLinkedPair()
    await serverA.connect(sAT)
    await serverB.connect(sBT)
    const clientA = new Client({ name: 'a', version: '1.0' })
    const clientB = new Client({ name: 'b', version: '1.0' })
    await clientA.connect(cAT)
    await clientB.connect(cBT)

    const call = async (client: Client, name: string, args: Record<string, unknown> = {}) => {
      const res = await client.callTool({ name, arguments: args })
      return JSON.parse((res.content as Array<{ text: string }>)[0].text)
    }

    // Server A created first with 'full', Server B created second with 'lean'.
    // Each server's plur_status and plur_doctor must report ITS OWN profile.
    const statusA = await call(clientA, 'plur_status')
    const statusB = await call(clientB, 'plur_status')
    expect(statusA.tool_profile).toBe('full')
    expect(statusB.tool_profile).toBe('lean')

    const doctorA = await call(clientA, 'plur_doctor')
    const doctorB = await call(clientB, 'plur_doctor')
    expect(doctorA.tool_surface.profile).toBe('full')
    expect(doctorB.tool_surface.profile).toBe('lean')

    await clientA.close()
    await clientB.close()
  }, 60_000)
})

describe('Wave 2A-5: parseProcStat and ancestorHosts', () => {
  it('parses Linux /proc/<pid>/stat even when comm contains spaces and parentheses', () => {
    const bootMs = 1_700_000_000_000
    // Fields: pid (comm) state ppid pgrp session tty_nr tpgid flags minflt cminflt majflt cmajflt utime stime cutime cstime priority nice num_threads itrealvalue starttime
    const stat = '4321 (my (weird) proc) S 1234 4321 4321 0 -1 4194304 1 0 0 0 10 2 0 0 20 0 1 0 500 12345'
    const parsed = parseProcStat(stat, bootMs, 100)
    expect(parsed).toEqual({ ppid: 1234, startedAt: bootMs + 5000 })
  })

  it('returns null for malformed /proc/<pid>/stat input', () => {
    expect(parseProcStat('invalid', 1_700_000_000_000)).toBeNull()
    expect(parseProcStat('123 (ok) S 1', 1_700_000_000_000)).toBeNull()
  })

  it('folder-gate.ts does not run a full ps -A process table scan', () => {
    const src = readFileSync(new URL('../src/folder-gate.ts', import.meta.url), 'utf8')
    expect(src).not.toMatch(/'-A'/)
  })
})

describe('Wave 2A-5: single tool registry & cached Zod validation', () => {
  it('derives disjoint, complete gate sets and cursor core set from the single tool registry', () => {
    const all = getToolDefinitions('full')
    expect(FOLDER_GATED_TOOLS.size + ADMIN_UNGATED_TOOLS.size).toBe(all.length)
    for (const tool of all) {
      expect(FOLDER_GATED_TOOLS.has(tool.name) !== ADMIN_UNGATED_TOOLS.has(tool.name)).toBe(true)
    }
    for (const name of CURSOR_CORE_TOOL_NAMES) {
      expect(all.some(t => t.name === name)).toBe(true)
    }
  })

  it('returns consistent validation results across repeated calls with cached schemas', () => {
    const learn = getToolDefinitions('full').find(t => t.name === 'plur_learn')!
    const first = validateToolArgs(learn, { statement: 'hello', tags: 'a, b' })
    const second = validateToolArgs(learn, { statement: 'world', tags: '["c"]' })
    const bad = validateToolArgs(learn, {})
    expect(first).toEqual({ ok: true, data: { statement: 'hello', tags: ['a', 'b'] } })
    expect(second).toEqual({ ok: true, data: { statement: 'world', tags: ['c'] } })
    expect(bad.ok).toBe(false)
    if (!bad.ok) expect(bad.errorPayload.missing_fields).toEqual(['statement'])
  })
})
