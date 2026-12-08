import { z } from 'zod'
import type { ToolDefinition } from './types.js'

// Recursive JSON-Schema → Zod converter for tool input validation. Shared by
// the server's CallToolRequestSchema handler and plur_admin's dispatch handler,
// so there is one validator, not two copies that can drift.
function jsonSchemaPropToZod(prop: any): z.ZodTypeAny {
  if (!prop || typeof prop !== 'object') return z.unknown()
  const variants = (prop.anyOf as any[] | undefined) ?? (prop.oneOf as any[] | undefined)
  if (Array.isArray(variants) && variants.length > 0) {
    const zodVariants = variants.map(jsonSchemaPropToZod)
    if (zodVariants.length === 1) return zodVariants[0]
    return z.union(zodVariants as [z.ZodTypeAny, z.ZodTypeAny, ...z.ZodTypeAny[]])
  }
  if (prop.type === 'string') return prop.enum ? z.enum(prop.enum) : z.string()
  if (prop.type === 'number' || prop.type === 'integer') return z.number()
  if (prop.type === 'boolean') return z.boolean()
  if (prop.type === 'array') {
    const itemSchema = prop.items ? jsonSchemaPropToZod(prop.items) : z.unknown()
    return z.preprocess((val) => {
      if (typeof val !== 'string') return val
      const trimmed = val.trim()
      if (trimmed.startsWith('[')) {
        try {
          const parsed = JSON.parse(trimmed)
          return Array.isArray(parsed) ? parsed : val
        } catch {
          return val
        }
      }
      // A bare string for an array param. Two item shapes, two rules:
      //  - `items: {type: 'string'}` (tag-like lists: `tags`, …): split on
      //    commas, so `tags: "a, b"` works.
      //  - union items that ACCEPT a string (`anyOf`/`oneOf`, e.g.
      //    `engram_suggestions`): each item is a free-text statement, so
      //    the string is ONE item, `[string]`. Comma-splitting would turn
      //    "Use pnpm, not npm" into two engrams, one of them the inverted
      //    "not npm". Several items still arrive as a JSON-stringified array
      //    (handled above).
      const items = prop.items as any
      const itemVariants = (items?.anyOf as any[] | undefined) ?? (items?.oneOf as any[] | undefined)
      if (items?.type === 'string') {
        return trimmed.length === 0 ? [] : trimmed.split(',').map((s: string) => s.trim()).filter((s: string) => s.length > 0)
      }
      if (Array.isArray(itemVariants) && itemVariants.some((v: any) => v?.type === 'string')) {
        return trimmed.length === 0 ? [] : [trimmed]
      }
      return val
    }, z.array(itemSchema))
  }
  if (prop.type === 'object' && prop.properties) {
    const shape: Record<string, z.ZodTypeAny> = {}
    for (const [k, p] of Object.entries(prop.properties) as [string, any][]) {
      const field = jsonSchemaPropToZod(p)
      shape[k] = prop.required?.includes(k) ? field : field.optional()
    }
    return z.object(shape).passthrough()
  }
  return z.unknown()
}

/**
 * Validate raw tool-call arguments against a ToolDefinition's inputSchema.
 * Shared by the top-level CallToolRequestSchema handler (server.ts) and the
 * plur_admin dispatch handler below — one validation path AND one error-
 * formatting path, so tools dispatched through plur_admin get the same
 * array-shape hint and error flag. errorPayload is the full formatted error,
 * including the `_isError` marker server.ts checks generically after ANY tool
 * handler returns.
 */
export function validateToolArgs(
  tool: ToolDefinition,
  rawArgs: Record<string, unknown>,
): { ok: true; data: Record<string, unknown> } | {
  ok: false
  /**
   * Missing field NAMES that are array-typed. Sits OUTSIDE `errorPayload` so
   * the forensic log can separate the array-param drop from a scalar-only miss
   * without adding a field to the client-visible error response.
   */
  missingArrayParams: string[]
  errorPayload: {
    error: string
    success: false
    received_fields: string[]
    missing_fields: string[]
    drop?: 'whole_payload' | 'partial'
    _isError: true
  }
} {
  const schema = tool.inputSchema as any
  if (!schema?.properties) return { ok: true, data: rawArgs }

  const shape: Record<string, z.ZodTypeAny> = {}
  for (const [key, prop] of Object.entries(schema.properties) as [string, any][]) {
    const field = jsonSchemaPropToZod(prop)
    shape[key] = schema.required?.includes(key) ? field : field.optional()
  }
  // reportInput keeps each issue's input, which the missing-field check reads.
  const parsed = z.object(shape).passthrough().safeParse(rawArgs, { reportInput: true })
  if (!parsed.success) {
    const receivedFields = Object.keys(rawArgs)
    const details = parsed.error.issues.map(i => `${i.path.join('.') || 'root'}: ${i.message}`).join(', ')
    const missingFields = parsed.error.issues
      .filter((i) => i.code === 'invalid_type' && i.input === undefined)
      .map((i) => String(i.path[0] ?? ''))
      .filter((k: string) => k.length > 0)
    const missingArrayParams = missingFields
      .filter((k: string) => (schema.properties as any)?.[k]?.type === 'array')
    const wholePayloadDrop = receivedFields.length === 0
    const partialDrop = !wholePayloadDrop && missingFields.length > 0

    const receivedNote = receivedFields.length > 0
      ? `Received fields: [${receivedFields.join(', ')}].`
      : 'Received no fields (the arguments object was empty).'
    const hint = wholePayloadDrop
      ? 'Send the call again with its full arguments (as the only tool call in the message).'
      : partialDrop && missingArrayParams.length > 0
        ? 'Fix the field(s) above and send the call again (not a transport failure; array parameters may also be passed as a JSON string).'
        : 'Fix the field(s) above and send the call again (not a transport failure).'
    return {
      ok: false,
      missingArrayParams,
      errorPayload: {
        error: `Invalid arguments: ${details}. ${receivedNote} ${hint}`,
        success: false,
        received_fields: receivedFields,
        missing_fields: missingFields,
        ...(wholePayloadDrop
          ? { drop: 'whole_payload' as const }
          : partialDrop ? { drop: 'partial' as const } : {}),
        _isError: true,
      },
    }
  }
  return { ok: true, data: parsed.data as Record<string, unknown> }
}
