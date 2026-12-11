/**
 * Tool-argument validation: parsed arguments (array coercion, unknown keys kept),
 * and on failure the `Invalid arguments: <path>: <message>` line (zod's own wording),
 * `missing_fields` and the drop classification (#281, #297, #772).
 */
import { describe, it, expect } from 'vitest'
import { getToolDefinitions, validateToolArgs } from '../src/tools.js'

const tools = getToolDefinitions('full')
const tool = (name: string) => {
  const t = tools.find((x) => x.name === name)
  if (!t) throw new Error(`no tool ${name}`)
  return t
}

interface Expected {
  ok: boolean
  data?: Record<string, unknown>
  /** The error text up to the received-fields note. */
  error?: string
  missing_fields?: string[]
  missingArrayParams?: string[]
  drop?: 'whole_payload' | 'partial'
}

const CASES: Array<[string, Record<string, unknown>, Expected]> = [
  ["plur_learn", {}, {"ok": false, "error": "Invalid arguments: statement: Invalid input: expected string, received undefined", "missing_fields": ["statement"], "missingArrayParams": [], "drop": "whole_payload"}],
  ["plur_learn", {"scope": "global"}, {"ok": false, "error": "Invalid arguments: statement: Invalid input: expected string, received undefined", "missing_fields": ["statement"], "missingArrayParams": [], "drop": "partial"}],
  ["plur_learn", {"statement": "s", "type": "nope"}, {"ok": false, "error": "Invalid arguments: type: Invalid option: expected one of \"behavioral\"|\"terminological\"|\"procedural\"|\"architectural\"", "missing_fields": [], "missingArrayParams": []}],
  ["plur_learn", {"statement": 5}, {"ok": false, "error": "Invalid arguments: statement: Invalid input: expected string, received number", "missing_fields": [], "missingArrayParams": []}],
  ["plur_learn", {"statement": "s", "tags": "a, b", "extra": 1}, {"ok": true, "data": {"statement": "s", "tags": ["a", "b"], "extra": 1}}],
  ["plur_learn", {"statement": "s", "tags": "[\"a\",\"b\"]", "pinned": "yes"}, {"ok": false, "error": "Invalid arguments: pinned: Invalid input: expected boolean, received string", "missing_fields": [], "missingArrayParams": []}],
  ["plur_learn", {"statement": "s", "tags": [1]}, {"ok": false, "error": "Invalid arguments: tags.0: Invalid input: expected string, received number", "missing_fields": [], "missingArrayParams": []}],
  ["plur_learn", {"statement": "s", "attribution": {"runtime": {}}}, {"ok": true, "data": {"statement": "s", "attribution": {"runtime": {}}}}],
  ["plur_learn", {"statement": "s", "attribution": {"runtime": {"name": "x", "extra": 1}}}, {"ok": true, "data": {"statement": "s", "attribution": {"runtime": {"name": "x", "extra": 1}}}}],
  ["plur_session_end", {"summary": "x"}, {"ok": false, "error": "Invalid arguments: engram_suggestions: Invalid input: expected array, received undefined", "missing_fields": ["engram_suggestions"], "missingArrayParams": ["engram_suggestions"], "drop": "partial"}],
  ["plur_session_end", {"summary": "x", "engram_suggestions": "Use pnpm, not npm"}, {"ok": true, "data": {"summary": "x", "engram_suggestions": ["Use pnpm, not npm"]}}],
  ["plur_session_end", {"summary": "x", "engram_suggestions": [5]}, {"ok": false, "error": "Invalid arguments: engram_suggestions.0: Invalid input", "missing_fields": [], "missingArrayParams": []}],
  ["plur_session_end", {"summary": "x", "engram_suggestions": [{"statement": "a"}, "b"]}, {"ok": true, "data": {"summary": "x", "engram_suggestions": [{"statement": "a"}, "b"]}}],
]

describe('validateToolArgs output', () => {
  for (const [name, args, expected] of CASES) {
    it(`${name} ${JSON.stringify(args)}`, () => {
      const r = validateToolArgs(tool(name), args)
      expect(r.ok).toBe(expected.ok)
      if (r.ok) {
        expect(JSON.stringify(r.data)).toBe(JSON.stringify(expected.data))
        return
      }
      expect(r.errorPayload.error.split('. Received')[0]).toBe(expected.error)
      expect(r.errorPayload.missing_fields).toEqual(expected.missing_fields)
      expect(r.missingArrayParams).toEqual(expected.missingArrayParams)
      expect(r.errorPayload.drop).toBe(expected.drop)
    })
  }
})
