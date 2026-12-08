import { describe, it, expect, vi } from 'vitest'

// The real date rules, wrapped so a test can count calls to them.
vi.mock('../src/validity.js', async importOriginal => {
  const real = await importOriginal<typeof import('../src/validity.js')>()
  return {
    ...real,
    isNotYetValid: vi.fn(real.isNotYetValid),
    isExpired: vi.fn(real.isExpired),
    isExpiredBeyondGrace: vi.fn(real.isExpiredBeyondGrace),
    isCurrentlyValid: vi.fn(real.isCurrentlyValid),
    evaluationInstant: vi.fn(real.evaluationInstant),
  }
})

import * as validity from '../src/validity.js'
import { ATTRIBUTION_UNIDENTIFIED, EngramSchema } from '../src/schemas/engram.js'
import {
  compileServe,
  decideServe,
  serveColumns,
  servePredicate,
  SERVE_TABLE,
  type RefuseReason,
  type ServableEngram,
  type ServeColumns,
  type ServeContext,
  type ServeDecision,
  type ServeMark,
  type ServePredicate,
  type ServePurpose,
  type ServeRequest,
} from '../src/serve-rule.js'

const NOW = Date.UTC(2026, 11, 6, 12, 0, 0)
const DAY = 86_400_000
const PURPOSES: readonly ServePurpose[] = ['automatic', 'search', 'get', 'export', 'forensic']

/**
 * The decision table, written out by hand from the design: reason by purpose.
 * Not derived from the module, so a wrong cell in SERVE_TABLE fails here.
 * Row order is the evaluation order.
 */
const HAND: Record<string, Record<string, string>> = {
  scope_not_permitted:   { automatic: 'refuse', search: 'refuse', get: 'refuse', export: 'refuse', forensic: 'refuse' },
  not_a_reader:          { automatic: 'refuse', search: 'refuse', get: 'refuse', export: 'refuse', forensic: 'refuse' },
  suppressed:            { automatic: 'refuse', search: 'refuse', get: 'refuse', export: 'refuse', forensic: 'refuse' },
  other_agent:           { automatic: 'refuse', search: 'refuse', get: 'refuse', export: 'refuse', forensic: 'refuse' },
  forgotten:             { automatic: 'refuse', search: 'refuse', get: 'refuse', export: 'refuse', forensic: 'refuse' },
  awaiting_review:       { automatic: 'refuse', search: 'mark',   get: 'mark',   export: 'refuse', forensic: 'mark' },
  replaced:              { automatic: 'refuse', search: 'refuse', get: 'refuse', export: 'refuse', forensic: 'mark' },
  lost_contradiction:    { automatic: 'refuse', search: 'refuse', get: 'refuse', export: 'refuse', forensic: 'mark' },
  outside_validity:      { automatic: 'refuse', search: 'refuse', get: 'refuse', export: 'refuse', forensic: 'mark' },
  unreadable_gate_field: { automatic: 'refuse', search: 'refuse', get: 'refuse', export: 'refuse', forensic: 'refuse' },
}

const ALLOW: ServeDecision = { serve: true, marks: [] }
const refuse = (reason: RefuseReason): ServeDecision => ({ serve: false, reason })
const marked = (...marks: ServeMark[]): ServeDecision => ({ serve: true, marks })

function mem(over: Record<string, unknown> = {}): ServableEngram {
  return { id: 'ENG-2026-1206-001', scope: 'project:a', status: 'active', ...over } as unknown as ServableEngram
}
function req(purpose: ServePurpose, over: Partial<ServeRequest> = {}): ServeRequest {
  return { purpose, nowMs: NOW, ...over }
}
/** A context that resolves the given rows by id. */
function rows(...list: ServableEngram[]): ServeContext {
  const byId = new Map(list.map(e => [e.id, e]))
  return { resolve: id => byId.get(id) }
}

const WINNER = mem({ id: 'ENG-2026-1206-002' })
const EXPIRED = { learned_at: '2026-01-01', valid_until: '2026-12-01' }
const NOT_YET = { learned_at: '2026-01-01', valid_from: '2027-01-01' }

/** Per reason: the one field that makes a memory fail that reason and nothing else, with the request parts it needs. */
const ONE_REASON: Record<RefuseReason, { over: Record<string, unknown>; with: Partial<ServeRequest>; mark?: ServeMark }> = {
  scope_not_permitted: { over: { scope: 'project:b' }, with: { permittedScopes: ['project:a'] } },
  not_a_reader: {
    over: { readers: { mode: 'named', principals: ['user:alice'] } },
    with: { requester: { principal: 'user:bob' } },
  },
  suppressed: {
    over: { content_hash: 'hash-gone' },
    with: { context: { suppressed: (_scope, hash) => hash === 'hash-gone' } },
  },
  other_agent: { over: { scope: 'agent:other' }, with: { requester: { agent: 'agent:me' } } },
  forgotten: { over: { status: 'retired' }, with: {}, mark: 'forgotten' },
  awaiting_review: { over: { commitment: 'draft' }, with: {}, mark: 'awaiting_review' },
  replaced: {
    over: { relations: { superseded_by: [WINNER.id] } },
    with: { context: rows(WINNER) },
    mark: 'replaced',
  },
  lost_contradiction: {
    over: {},
    with: {
      context: {
        ...rows(WINNER),
        replacedBy: id => (id === 'ENG-2026-1206-001' ? { ids: [WINNER.id], why: 'tension' } : undefined),
      },
    },
    mark: 'lost_contradiction',
  },
  outside_validity: { over: { temporal: EXPIRED }, with: {}, mark: 'expired' },
  unreadable_gate_field: { over: { commitment: 42 }, with: {} },
}
const REASONS = Object.keys(HAND) as RefuseReason[]

/** Merge the request parts of two one-reason fixtures. */
function mergeWith(a: Partial<ServeRequest>, b: Partial<ServeRequest>): Partial<ServeRequest> {
  return {
    ...a,
    ...b,
    requester: a.requester || b.requester ? { ...a.requester, ...b.requester } : undefined,
    context: a.context || b.context ? { ...a.context, ...b.context } : undefined,
  }
}

describe('SERVE_TABLE', () => {
  it('the decision table equals the hand-written table, in evaluation order', () => {
    expect(SERVE_TABLE).toEqual(HAND)
    expect(Object.keys(SERVE_TABLE)).toEqual(REASONS)
    for (const reason of REASONS) expect(Object.keys(SERVE_TABLE[reason])).toEqual(PURPOSES)
  })

  describe('a memory failing exactly one reason gets the tabled outcome', () => {
    for (const reason of Object.keys(SERVE_TABLE) as RefuseReason[]) {
      for (const purpose of PURPOSES) {
        it(`${reason} under ${purpose}: ${SERVE_TABLE[reason][purpose]}`, () => {
          const fx = ONE_REASON[reason]
          const cell = SERVE_TABLE[reason][purpose]
          expect(cell).toBe(HAND[reason][purpose])
          const got = decideServe(mem(fx.over), req(purpose, fx.with))
          if (cell === 'refuse') expect(got).toMatchObject({ serve: false, reason })
          else if (cell === 'mark') expect(got).toEqual(marked(fx.mark!))
          else expect(got).toEqual(ALLOW)
          // The same request allows a memory without the one failing field.
          expect(decideServe(mem({ id: 'ENG-2026-1206-009' }), req(purpose, fx.with))).toEqual(ALLOW)
        })
      }
    }
  })

  it('the table cannot be changed at run time', () => {
    expect(Object.isFrozen(SERVE_TABLE)).toBe(true)
    for (const reason of REASONS) expect(Object.isFrozen(SERVE_TABLE[reason])).toBe(true)
  })
})

describe('decideServe', () => {
  it('a clean memory is allowed with no marks under every purpose, with and without a requester', () => {
    const requesters = [
      undefined,
      {},
      { principal: 'user:alice' },
      { principal: 'user:alice', roles: ['maintainer'], agent: 'agent:miles' },
      { owner: true },
    ]
    for (const purpose of PURPOSES) {
      for (const requester of requesters) {
        expect(decideServe(mem(), req(purpose, { requester }))).toEqual(ALLOW)
        expect(decideServe(mem({ scope: 'global', commitment: 'locked', relations: { superseded_by: [] } }), req(purpose, { requester }))).toEqual(ALLOW)
      }
    }
  })

  it('a request with an unusable time or an unknown purpose throws instead of answering', () => {
    expect(() => decideServe(mem(), req('search', { nowMs: Number.NaN }))).toThrow(RangeError)
    expect(() => decideServe(mem(), req('search', { nowMs: Number.POSITIVE_INFINITY }))).toThrow(RangeError)
    expect(() => compileServe({ purpose: 'peek' as ServePurpose, nowMs: NOW })).toThrow(TypeError)
    expect(() => servePredicate({ purpose: 'search', nowMs: Number.NaN })).toThrow(RangeError)
  })

  describe('order', () => {
    const ordered = REASONS.filter(r => r !== 'unreadable_gate_field')
    for (let i = 0; i < ordered.length; i++) {
      for (let j = i + 1; j < ordered.length; j++) {
        it(`a memory failing ${ordered[i]} and ${ordered[j]} is refused for ${ordered[i]}`, () => {
          const a = ONE_REASON[ordered[i]]
          const b = ONE_REASON[ordered[j]]
          const engram = mem({ ...a.over, ...b.over })
          // Loading automatically, every reason refuses, so the earlier one must win.
          const got = decideServe(engram, req('automatic', mergeWith(a.with, b.with)))
          expect(got).toMatchObject({ serve: false, reason: ordered[i] })
        })
      }
    }

    it('waiting for review and outside its dates under search: refused for the dates, or marked for both with includeExpired', () => {
      const e = mem({ commitment: 'draft', temporal: EXPIRED })
      expect(decideServe(e, req('search'))).toEqual(refuse('outside_validity'))
      expect(decideServe(e, req('search', { options: { includeExpired: true } }))).toEqual(marked('awaiting_review', 'expired'))
      expect(decideServe(e, req('forensic'))).toEqual(marked('awaiting_review', 'expired'))
      expect(decideServe(e, req('automatic'))).toEqual(refuse('awaiting_review'))
    })

    it('an unreadable field is reported at its own gate, after the gates before it', () => {
      const outOfScope = mem({ scope: 'project:b', readers: 'everyone' })
      expect(decideServe(outOfScope, req('search', { permittedScopes: ['project:a'] }))).toEqual(refuse('scope_not_permitted'))
      expect(decideServe(mem({ status: 'retired', commitment: 42 }), req('search'))).toEqual(refuse('forgotten'))
      expect(decideServe(mem({ commitment: 'draft', temporal: { valid_until: 'soon' } }), req('automatic'))).toEqual(refuse('awaiting_review'))
      expect(decideServe(mem({ commitment: 'draft', readers: 'everyone' }), req('search', { requester: { principal: 'user:a' } }))).toEqual(refuse('unreadable_gate_field'))
    })
  })

  describe('permitted scopes', () => {
    it('an absent permitted-scopes list allows every scope', () => {
      for (const scope of ['global', 'project:a', 'group:acme/eng', 'user:alice', 'agent:miles']) {
        expect(decideServe(mem({ scope }), req('search'))).toEqual(ALLOW)
      }
    })

    it('an empty permitted-scopes list refuses every memory', () => {
      for (const purpose of PURPOSES) {
        for (const scope of ['global', 'local', 'project:a', 'user:alice']) {
          expect(decideServe(mem({ scope }), req(purpose, { permittedScopes: [], requester: { owner: true } }))).toEqual(refuse('scope_not_permitted'))
        }
      }
    })

    it('a permitted-scopes list is exact and never widens', () => {
      const r = req('search', { permittedScopes: ['project:a'], requester: { principal: 'user:alice', owner: true } })
      expect(decideServe(mem({ scope: 'project:a' }), r)).toEqual(ALLOW)
      for (const scope of ['project:a:sub', 'project:a/x', 'project:ab', 'global', 'local', 'user:alice', 'Project:a']) {
        expect(decideServe(mem({ scope }), r)).toEqual(refuse('scope_not_permitted'))
      }
    })
  })

  describe('readers', () => {
    const authored = (readers: unknown, by: unknown = 'user:alice') => mem({ readers, attribution: { asserted_by: by } })

    it('author mode allows only the author', () => {
      const e = authored({ mode: 'author' })
      expect(decideServe(e, req('search', { requester: { principal: 'user:alice' } }))).toEqual(ALLOW)
      expect(decideServe(e, req('search', { requester: { principal: 'user:bob' } }))).toEqual(refuse('not_a_reader'))
      expect(decideServe(e, req('search', { requester: { principal: 'user:bob', roles: ['maintainer'], owner: true } }))).toEqual(refuse('not_a_reader'))
      expect(decideServe(e, req('search', { requester: { agent: 'agent:miles' } }))).toEqual(refuse('not_a_reader'))
    })

    it('author mode with no identified author allows nobody', () => {
      for (const by of [ATTRIBUTION_UNIDENTIFIED, undefined, 7]) {
        const e = by === undefined ? mem({ readers: { mode: 'author' } }) : authored({ mode: 'author' }, by)
        expect(decideServe(e, req('search', { requester: { principal: ATTRIBUTION_UNIDENTIFIED } }))).toEqual(refuse('not_a_reader'))
        expect(decideServe(e, req('search', { requester: { principal: 'user:alice' } }))).toEqual(refuse('not_a_reader'))
        expect(decideServe(e, req('search', { requester: {} }))).toEqual(refuse('not_a_reader'))
      }
    })

    it('named mode allows listed principals and anyone holding a listed role', () => {
      const e = authored({ mode: 'named', principals: ['user:bob'], roles: ['maintainer'] })
      expect(decideServe(e, req('search', { requester: { principal: 'user:bob' } }))).toEqual(ALLOW)
      expect(decideServe(e, req('search', { requester: { principal: 'user:carol', roles: ['guest', 'maintainer'] } }))).toEqual(ALLOW)
      expect(decideServe(e, req('search', { requester: { roles: ['maintainer'] } }))).toEqual(ALLOW)
      expect(decideServe(e, req('search', { requester: { principal: 'user:carol', roles: ['guest'] } }))).toEqual(refuse('not_a_reader'))
      // The author is not a reader of a named memory unless listed.
      expect(decideServe(e, req('search', { requester: { principal: 'user:alice' } }))).toEqual(refuse('not_a_reader'))
      // A role is not a principal and a principal is not a role.
      expect(decideServe(e, req('search', { requester: { principal: 'maintainer' } }))).toEqual(refuse('not_a_reader'))
      expect(decideServe(e, req('search', { requester: { roles: ['user:bob'] } }))).toEqual(refuse('not_a_reader'))
    })

    it('scope mode and absent readers allow everyone', () => {
      for (const requester of [undefined, {}, { principal: 'user:zed' }, { agent: 'agent:miles' }]) {
        expect(decideServe(authored({ mode: 'scope' }), req('search', { requester }))).toEqual(ALLOW)
        expect(decideServe(authored(undefined), req('search', { requester }))).toEqual(ALLOW)
      }
    })

    it('a malformed readers field refuses', () => {
      const bad = [
        null, 'everyone', 7, true, [], ['user:alice'], {},
        { mode: 'public' }, { mode: 'Author' }, { principals: ['user:alice'] },
        { mode: 'named', principals: 'user:alice' }, { mode: 'named', principals: [7] },
        { mode: 'named', roles: { maintainer: true } }, { mode: 'scope', roles: [null] },
        { mode: 'named', principals: null },
      ]
      for (const readers of bad) {
        for (const requester of [undefined, { principal: 'user:alice', roles: ['maintainer'], owner: true }]) {
          for (const purpose of PURPOSES) {
            expect(decideServe(authored(readers), req(purpose, { requester })), JSON.stringify(readers)).toEqual(refuse('unreadable_gate_field'))
          }
        }
      }
    })

    // The choice: a request that names no requester cannot be shown to be a
    // reader, so a restricted memory is refused under every purpose, with no
    // exception. The other way it could have gone (no requester = unrestricted)
    // is the second half: it holds only for memories that restrict nobody.
    it('with no requester a restricted memory is refused under every purpose', () => {
      for (const purpose of PURPOSES) {
        for (const readers of [{ mode: 'author' }, { mode: 'named', principals: ['user:alice'], roles: ['maintainer'] }]) {
          expect(decideServe(authored(readers), req(purpose))).toEqual(refuse('not_a_reader'))
          // The owner flag alone names nobody, forensic included.
          expect(decideServe(authored(readers), req(purpose, { requester: { owner: true }, options: { includeForgotten: true } }))).toEqual(refuse('not_a_reader'))
          // Naming a reader is the only way in.
          expect(decideServe(authored(readers), req(purpose, { requester: { principal: 'user:alice' } }))).toEqual(ALLOW)
        }
      }
    })

    it('with no requester an unrestricted memory is still allowed under every purpose', () => {
      for (const purpose of PURPOSES) {
        expect(decideServe(authored({ mode: 'scope' }), req(purpose))).toEqual(ALLOW)
        expect(decideServe(authored(undefined), req(purpose))).toEqual(ALLOW)
      }
    })
  })

  describe('suppressed', () => {
    it('a suppressed memory is refused under every purpose, and matching is by scope and stored hash', () => {
      const list = [{ scope: 'project:a', hash: 'hash-gone' }]
      for (const purpose of PURPOSES) {
        const r = req(purpose, { requester: { owner: true }, options: { includeForgotten: true }, context: { suppressedHashes: list } })
        expect(decideServe(mem({ content_hash: 'hash-gone' }), r)).toEqual(refuse('suppressed'))
        expect(decideServe(mem({ content_hash: 'hash-kept' }), r)).toEqual(ALLOW)
        expect(decideServe(mem({ scope: 'project:b', content_hash: 'hash-gone' }), r)).toEqual(ALLOW)
        expect(decideServe(mem(), r)).toEqual(ALLOW)
      }
    })

    it('the suppression function and the suppression list both refuse', () => {
      const context: ServeContext = {
        suppressed: (scope, hash) => scope === 'project:a' && hash === 'by-function',
        suppressedHashes: [{ scope: 'project:a', hash: 'by-list' }],
      }
      expect(decideServe(mem({ content_hash: 'by-function' }), req('get', { context }))).toEqual(refuse('suppressed'))
      expect(decideServe(mem({ content_hash: 'by-list' }), req('get', { context }))).toEqual(refuse('suppressed'))
      expect(decideServe(mem({ content_hash: 'other' }), req('get', { context }))).toEqual(ALLOW)
    })

    it('a stored hash that is not text refuses', () => {
      expect(decideServe(mem({ content_hash: 7 }), req('search'))).toEqual(refuse('unreadable_gate_field'))
    })
  })

  describe('replaced', () => {
    const A = 'ENG-2026-1206-001'
    const B = 'ENG-2026-1206-002'
    const C = 'ENG-2026-1206-003'
    const replacedA = mem({ id: A, relations: { superseded_by: [B] } })

    it('a replaced memory is hidden when its replacement can be served to this asker', () => {
      const context = rows(mem({ id: B }))
      for (const purpose of ['automatic', 'search', 'get', 'export'] as const) {
        expect(decideServe(replacedA, req(purpose, { context }))).toEqual({ serve: false, reason: 'replaced', replacedBy: [B] })
      }
      expect(decideServe(replacedA, req('forensic', { context }))).toEqual(marked('replaced'))
    })

    it('a replaced memory stays visible and unmarked when its replacement cannot be served to this asker', () => {
      const cases: Array<[string, ServableEngram | undefined, Partial<ServeRequest>]> = [
        ['replacement in a scope the asker is not permitted', mem({ id: B, scope: 'project:b' }), { permittedScopes: ['project:a'] }],
        ['replacement forgotten', mem({ id: B, status: 'retired' }), {}],
        ['replacement waiting for review', mem({ id: B, commitment: 'draft' }), {}],
        ['replacement expired', mem({ id: B, temporal: EXPIRED }), {}],
        ['replacement not yet valid', mem({ id: B, temporal: NOT_YET }), {}],
        ['replacement the asker is not a reader of', mem({ id: B, readers: { mode: 'named', principals: ['user:alice'] } }), { requester: { principal: 'user:bob' } }],
        ["replacement in another agent's scope", mem({ id: B, scope: 'agent:other' }), { requester: { agent: 'agent:me' } }],
        ['replacement unreadable', mem({ id: B, commitment: 42 }), {}],
        ['replacement not loaded', undefined, {}],
      ]
      for (const [name, replacement, withReq] of cases) {
        const context = replacement ? rows(replacement) : rows()
        for (const purpose of PURPOSES) {
          for (const options of [undefined, { includeReplaced: true, includeExpired: true }]) {
            expect(decideServe(replacedA, req(purpose, { ...withReq, context, options })), `${name} / ${purpose}`).toEqual(ALLOW)
          }
        }
      }
      // No way to look rows up at all: nothing is known to replace it.
      expect(decideServe(replacedA, req('search'))).toEqual(ALLOW)
      expect(decideServe(replacedA, req('search', { context: {} }))).toEqual(ALLOW)
    })

    it('includeReplaced returns a replaced memory marked, under search and get only', () => {
      const context = rows(mem({ id: B }))
      const options = { includeReplaced: true }
      expect(decideServe(replacedA, req('search', { context, options }))).toEqual(marked('replaced'))
      expect(decideServe(replacedA, req('get', { context, options }))).toEqual(marked('replaced'))
      expect(decideServe(replacedA, req('automatic', { context, options }))).toMatchObject({ serve: false, reason: 'replaced' })
      expect(decideServe(replacedA, req('export', { context, options }))).toMatchObject({ serve: false, reason: 'replaced' })
    })

    it('a chain hides every memory but its tip, and a loop hides nothing', () => {
      const chain = rows(replacedA, mem({ id: B, relations: { superseded_by: [C] } }), mem({ id: C }))
      expect(decideServe(replacedA, req('search', { context: chain }))).toEqual({ serve: false, reason: 'replaced', replacedBy: [B] })
      expect(decideServe(chain.resolve!(B)!, req('search', { context: chain }))).toEqual({ serve: false, reason: 'replaced', replacedBy: [C] })
      expect(decideServe(chain.resolve!(C)!, req('search', { context: chain }))).toEqual(ALLOW)

      const loop = rows(replacedA, mem({ id: B, relations: { superseded_by: [A] } }))
      expect(decideServe(replacedA, req('search', { context: loop }))).toEqual(ALLOW)
      expect(decideServe(loop.resolve!(B)!, req('search', { context: loop }))).toEqual(ALLOW)
      const self = mem({ id: A, relations: { superseded_by: [A] } })
      expect(decideServe(self, req('search', { context: rows(self) }))).toEqual(ALLOW)
    })

    it('a replacement link from the primary store counts, and a forward link on another row alone does not', () => {
      const plain = mem({ id: A })
      const claimant = mem({ id: B, relations: { supersedes: [A] } })
      // Another row claiming to replace A hides nothing by itself.
      expect(decideServe(plain, req('search', { context: rows(claimant) }))).toEqual(ALLOW)
      // The same link, reported by the caller as coming from a primary row, does.
      const context: ServeContext = {
        ...rows(claimant),
        replacedBy: id => (id === A ? { ids: [B], why: 'superseded' } : undefined),
      }
      expect(decideServe(plain, req('search', { context }))).toEqual({ serve: false, reason: 'replaced', replacedBy: [B] })
    })

    it('a memory that lost a contradiction is hidden when the winner can be served, with the winner named', () => {
      const context: ServeContext = {
        ...rows(mem({ id: B })),
        replacedBy: id => (id === A ? { ids: [B], why: 'tension' } : undefined),
      }
      expect(decideServe(mem({ id: A }), req('search', { context }))).toEqual({ serve: false, reason: 'lost_contradiction', replacedBy: [B] })
      expect(decideServe(mem({ id: A }), req('search', { context, options: { includeReplaced: true } }))).toEqual(marked('lost_contradiction'))
      const hiddenWinner: ServeContext = { ...context, ...rows(mem({ id: B, status: 'retired' })) }
      expect(decideServe(mem({ id: A }), req('search', { context: hiddenWinner }))).toEqual(ALLOW)
    })

    it('a locked memory named as the loser of a contradiction is allowed', () => {
      const context: ServeContext = {
        ...rows(mem({ id: B })),
        replacedBy: id => (id === A ? { ids: [B], why: 'tension' } : undefined),
      }
      const locked = mem({ id: A, commitment: 'locked' })
      for (const purpose of PURPOSES) {
        expect(decideServe(locked, req(purpose, { context }))).toEqual(ALLOW)
        expect(decideServe(locked, req(purpose, { context, options: { includeReplaced: true } }))).toEqual(ALLOW)
      }
      // Being locked protects against a contradiction, not against its own replacement link.
      const lockedAndReplaced = mem({ id: A, commitment: 'locked', relations: { superseded_by: [B] } })
      expect(decideServe(lockedAndReplaced, req('search', { context }))).toEqual({ serve: false, reason: 'replaced', replacedBy: [B] })
    })

    it('loading automatically, a replacement inside the soft grace period still hides what it replaced', () => {
      const context = rows(mem({ id: B, temporal: EXPIRED }))
      expect(decideServe(replacedA, req('automatic', { context, options: { softExpiryGraceDays: 30 } }))).toEqual({ serve: false, reason: 'replaced', replacedBy: [B] })
      expect(decideServe(replacedA, req('automatic', { context, options: { softExpiryGraceDays: 2 } }))).toEqual(ALLOW)
      expect(decideServe(replacedA, req('search', { context, options: { softExpiryGraceDays: 30 } }))).toEqual(ALLOW)
    })

    it('a malformed replacement link refuses', () => {
      const bad = ['ENG-2026-1206-002', 7, [], ['ENG-2026-1206-002'], { superseded_by: 'ENG-2026-1206-002' }, { superseded_by: [7] }, { superseded_by: {} }, { superseded_by: ['ENG-2026-1206-002', null] }]
      for (const relations of bad) {
        for (const purpose of PURPOSES) {
          expect(decideServe(mem({ relations }), req(purpose, { context: rows(mem({ id: B })) })), JSON.stringify(relations)).toEqual(refuse('unreadable_gate_field'))
        }
      }
    })
  })

  describe('forgotten', () => {
    it('a forgotten memory is refused for every purpose and requester', () => {
      const requesters = [undefined, {}, { principal: 'user:alice' }, { agent: 'agent:miles' }, { owner: true }, { principal: 'user:alice', agent: 'agent:miles', roles: ['admin'] }]
      const optionSets = [undefined, {}, { includeForgotten: true, includeReplaced: true, includeExpired: true }]
      for (const purpose of PURPOSES) {
        for (const requester of requesters) {
          for (const options of optionSets) {
            const lifted = purpose === 'forensic' && requester?.owner === true && options?.includeForgotten === true
            if (lifted) continue
            expect(decideServe(mem({ status: 'retired' }), req(purpose, { requester, options }))).toEqual(refuse('forgotten'))
          }
        }
      }
    })

    it('only the owner, with the explicit option, under forensic gets a forgotten memory, marked', () => {
      const e = mem({ status: 'retired' })
      expect(decideServe(e, req('forensic', { requester: { owner: true }, options: { includeForgotten: true } }))).toEqual(marked('forgotten'))
      expect(decideServe(e, req('forensic', { requester: { owner: true } }))).toEqual(refuse('forgotten'))
      expect(decideServe(e, req('forensic', { requester: { owner: 'yes' as unknown as boolean }, options: { includeForgotten: true } }))).toEqual(refuse('forgotten'))
      expect(decideServe(e, req('forensic', { requester: { agent: 'agent:miles' }, options: { includeForgotten: true } }))).toEqual(refuse('forgotten'))
      for (const purpose of ['automatic', 'search', 'get', 'export'] as const) {
        expect(decideServe(e, req(purpose, { requester: { owner: true }, options: { includeForgotten: true } }))).toEqual(refuse('forgotten'))
      }
    })

    it('only an active memory is live: the legacy states are refused like a forgotten one, an unknown state is unreadable', () => {
      for (const status of EngramSchema.shape.status.options) {
        const got = decideServe(mem({ status }), req('search'))
        expect(got).toEqual(status === 'active' ? ALLOW : refuse('forgotten'))
      }
      for (const status of ['Active', 'deleted', '', undefined, null, 1]) {
        expect(decideServe(mem({ status }), req('search'))).toEqual(refuse('unreadable_gate_field'))
        expect(decideServe(mem({ status }), req('forensic', { requester: { owner: true }, options: { includeForgotten: true } }))).toEqual(refuse('unreadable_gate_field'))
      }
    })
  })

  describe('waiting for review', () => {
    it('every commitment the schema allows is readable, and only draft waits for review', () => {
      for (const commitment of EngramSchema.shape.commitment.unwrap().options) {
        expect(decideServe(mem({ commitment }), req('automatic'))).toEqual(commitment === 'draft' ? refuse('awaiting_review') : ALLOW)
      }
    })

    it('a commitment that is not one of the known values refuses', () => {
      for (const commitment of [42, 'Draft', 'pending', '', true, {}]) {
        for (const purpose of PURPOSES) {
          expect(decideServe(mem({ commitment }), req(purpose))).toEqual(refuse('unreadable_gate_field'))
        }
      }
      expect(decideServe(mem({ commitment: null }), req('automatic'))).toEqual(ALLOW)
    })
  })

  describe('agent isolation', () => {
    const me = { agent: 'agent:me', principal: 'user:alice' }

    it("a requester naming an agent is refused another agent's scope and another person's scope", () => {
      for (const purpose of PURPOSES) {
        for (const scope of ['agent:other', 'agent:other:notes', 'agent:me2', 'Agent:other', 'user:bob', 'user:alice2', 'user:acme:alice', 'USER:bob']) {
          expect(decideServe(mem({ scope }), req(purpose, { requester: { ...me, owner: true } })), scope).toEqual(refuse('other_agent'))
        }
      }
      // An agent with no principal has no person's scope of its own.
      expect(decideServe(mem({ scope: 'user:alice' }), req('search', { requester: { agent: 'agent:me' } }))).toEqual(refuse('other_agent'))
    })

    it("a requester naming an agent is allowed its own agent scope and its own person's scope", () => {
      for (const scope of ['agent:me', 'agent:me:notes', 'agent:me/x', 'user:alice', 'user:alice:notes', 'global', 'local', 'project:a', 'group:acme/eng', 'agents-notes']) {
        expect(decideServe(mem({ scope }), req('search', { requester: me })), scope).toEqual(ALLOW)
      }
      // A principal given as a bare name owns user:<name>.
      expect(decideServe(mem({ scope: 'user:alice' }), req('search', { requester: { agent: 'agent:me', principal: 'alice' } }))).toEqual(ALLOW)
      // Scopes the caller states are the requester's own, and agents the owner shares.
      expect(decideServe(mem({ scope: 'user:acme:alice' }), req('search', { requester: { ...me, ownScopes: ['user:acme:alice'] } }))).toEqual(ALLOW)
      expect(decideServe(mem({ scope: 'agent:shared' }), req('search', { requester: me, context: { sharedAgents: ['agent:shared'] } }))).toEqual(ALLOW)
      expect(decideServe(mem({ scope: 'agent:other' }), req('search', { requester: me, context: { sharedAgents: ['agent:shared'] } }))).toEqual(refuse('other_agent'))
    })

    it('with no requester, or a requester naming no agent, every personal scope is allowed', () => {
      for (const requester of [undefined, {}, { principal: 'user:alice' }, { owner: true }]) {
        for (const scope of ['agent:other', 'user:bob', 'agent:me', 'user:alice']) {
          for (const purpose of PURPOSES) {
            expect(decideServe(mem({ scope }), req(purpose, { requester }))).toEqual(ALLOW)
          }
        }
      }
    })
  })

  describe('validity', () => {
    const windows: Array<Record<string, string>> = [
      { valid_until: '2026-12-06' },
      { valid_from: '2026-12-06' },
      { valid_from: '2026-12-01', valid_until: '2026-12-06' },
      { valid_until: '2026-12-06T10:00:00Z' },
      { valid_from: '2026-12-06T10:00:00Z' },
      { valid_until: '2026-12-06T12:00:00+02:00' },
      { valid_from: '2026-12-06T12:00:00-0500' },
      { valid_until: '2026-12-06T10:00:00' },
      { valid_from: '2026-12-06T10:00:00.250', valid_until: '2026-12-07' },
      { valid_from: '2026-12-08', valid_until: '2026-12-05' },
      { valid_from: '', valid_until: '2026-12-06' },
    ]
    /** Instants around every boundary a window can have. */
    const instants: number[] = []
    for (const base of [
      Date.UTC(2026, 11, 1), Date.UTC(2026, 11, 5), Date.UTC(2026, 11, 6), Date.UTC(2026, 11, 7), Date.UTC(2026, 11, 8), Date.UTC(2026, 11, 9),
      Date.UTC(2026, 11, 6, 10), Date.UTC(2026, 11, 6, 17), Date.UTC(2026, 11, 6, 10, 0, 0, 250),
      Date.UTC(2026, 11, 6) + 30 * DAY, Date.UTC(2026, 11, 7) + 30 * DAY, Date.UTC(2026, 11, 6, 10) + 30 * DAY,
    ]) instants.push(base - 1, base, base + 1)

    it('uses the same instants as validity.ts, for date-only and zoned forms', () => {
      for (const w of windows) {
        const temporal = { learned_at: '2026-01-01', ...w }
        const e = mem({ temporal })
        for (const nowMs of instants) {
          const early = validity.isNotYetValid(temporal, nowMs)
          const late = validity.isExpired(temporal, nowMs)
          const label = `${JSON.stringify(w)} at ${nowMs}`
          expect(early || late, label).toBe(!validity.isCurrentlyValid(temporal, nowMs))
          const marks: ServeMark[] = [...(early ? ['not_yet_valid' as const] : []), ...(late ? ['expired' as const] : [])]
          const outside = early || late
          for (const purpose of ['search', 'get'] as const) {
            expect(decideServe(e, { purpose, nowMs }), label).toEqual(outside ? refuse('outside_validity') : ALLOW)
            expect(decideServe(e, { purpose, nowMs, options: { includeExpired: true } }), label).toEqual(marked(...marks))
          }
          expect(decideServe(e, { purpose: 'export', nowMs, options: { includeExpired: true } }), label).toEqual(outside ? refuse('outside_validity') : ALLOW)
          expect(decideServe(e, { purpose: 'forensic', nowMs }), label).toEqual(marked(...marks))
          expect(decideServe(e, { purpose: 'automatic', nowMs, options: { includeExpired: true } }), label).toEqual(outside ? refuse('outside_validity') : ALLOW)
          const inGrace = late && !early && !validity.isExpiredBeyondGrace(temporal, nowMs, 30)
          expect(decideServe(e, { purpose: 'automatic', nowMs, options: { softExpiryGraceDays: 30 } }), label)
            .toEqual(inGrace ? marked('expired') : outside ? refuse('outside_validity') : ALLOW)
        }
      }
    })

    it('the soft grace period applies to automatic loading only', () => {
      const e = mem({ temporal: EXPIRED })
      const options = { softExpiryGraceDays: 30 }
      expect(decideServe(e, req('automatic', { options }))).toEqual(marked('expired'))
      expect(decideServe(e, req('automatic'))).toEqual(refuse('outside_validity'))
      expect(decideServe(e, req('automatic', { options: { softExpiryGraceDays: 0 } }))).toEqual(refuse('outside_validity'))
      expect(decideServe(e, req('automatic', { options: { softExpiryGraceDays: 2 } }))).toEqual(refuse('outside_validity'))
      for (const purpose of ['search', 'get', 'export'] as const) {
        expect(decideServe(e, req(purpose, { options }))).toEqual(refuse('outside_validity'))
      }
      // A memory that is not valid yet gets no grace.
      expect(decideServe(mem({ temporal: NOT_YET }), req('automatic', { options }))).toEqual(refuse('outside_validity'))
    })

    it('takes now from the request, not from the clock', () => {
      const e = mem({ temporal: { learned_at: '2020-01-01', valid_until: '2020-06-01' } })
      expect(decideServe(e, { purpose: 'search', nowMs: Date.UTC(2020, 0, 2) })).toEqual(ALLOW)
      expect(decideServe(e, { purpose: 'search', nowMs: Date.UTC(2020, 6, 1) })).toEqual(refuse('outside_validity'))
    })

    it('a date that cannot be read never hides a memory: it counts as no bound (promise FDB-5)', () => {
      const bad = [
        'forever', 7, [], { valid_until: 'soon' }, { valid_from: 'yesterday' }, { valid_until: 20261206 },
        { valid_from: { year: 2026 } }, { valid_until: '2026-13-45' }, { valid_from: '2026-12-01', valid_until: 'never' },
        { valid_from: true }, { valid_until: ' ' },
      ]
      for (const temporal of bad) {
        for (const purpose of PURPOSES) {
          expect(decideServe(mem({ temporal }), req(purpose)), JSON.stringify(temporal)).toEqual(ALLOW)
          expect(decideServe(mem({ temporal }), req(purpose, { options: { includeExpired: true, softExpiryGraceDays: 30 } })), JSON.stringify(temporal)).toEqual(ALLOW)
        }
      }
      // A readable bound beside an unreadable one still applies.
      const mixed = mem({ temporal: { valid_from: 'never', valid_until: '2020-01-01' } })
      expect(decideServe(mixed, { purpose: 'search', nowMs: Date.UTC(2021, 0, 1) })).toEqual(refuse('outside_validity'))
      // No window is no bound either.
      for (const temporal of [null, undefined, {}, { learned_at: 'whenever' }, { valid_from: null, valid_until: '' }]) {
        expect(decideServe(mem({ temporal }), req('search')), JSON.stringify(temporal)).toEqual(ALLOW)
      }
    })

    it('does not call the date rules for a memory with no validity window', () => {
      const spies = [validity.isNotYetValid, validity.isExpired, validity.isExpiredBeyondGrace, validity.isCurrentlyValid, validity.evaluationInstant].map(f => vi.mocked(f))
      const serve = compileServe(req('automatic', { options: { softExpiryGraceDays: 30 } }))
      for (const s of spies) s.mockClear()
      for (const temporal of [undefined, null, {}, { learned_at: '2026-01-01' }, { learned_at: '2026-01-01', valid_from: '', valid_until: null }]) {
        expect(serve(mem({ temporal, commitment: 'decided', relations: { superseded_by: [] } }))).toEqual(ALLOW)
      }
      for (const s of spies) expect(s).not.toHaveBeenCalled()
      // With a window they are what decides.
      expect(serve(mem({ temporal: EXPIRED }))).toEqual(marked('expired'))
      expect(vi.mocked(validity.isExpired)).toHaveBeenCalled()
    })

    it('a memory with nothing to mark gets one shared answer, not a new one each time', () => {
      const serve = compileServe(req('search'))
      const first = serve(mem())
      expect(serve(mem({ id: 'ENG-2026-1206-005', scope: 'global' }))).toBe(first)
      expect(Object.isFrozen(first)).toBe(true)
    })
  })
})

// --- generated memories ---

/** mulberry32: a small seeded generator, so a failure can be replayed from its seed. */
function rng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const SCOPES = ['global', 'local', 'project:a', 'project:a:sub', 'project:b', 'group:acme/eng', 'user:alice', 'user:bob', 'agent:me', 'agent:other', 'agent:shared', 'Agent:odd']
const PEOPLE = ['user:alice', 'user:bob', 'user:carol', 'unidentified']
const HASHES = ['h0', 'h1', 'h2', 'h3', 'h4', 'h5']
const BOUNDS = [
  '2026-11-01', '2026-12-05', '2026-12-06', '2026-12-07', '2027-02-01', '2026-12-06T10:00:00Z', '2026-12-06T14:00:00+01:00',
  '2026-12-06T11:59:59.999', '2026-11-20T00:00:00-0500', '2025-01-01',
]

function generate(seed: number, n: number): ServableEngram[] {
  const next = rng(seed)
  const pick = <T,>(list: readonly T[]): T => list[Math.floor(next() * list.length)]
  const chance = (p: number) => next() < p
  const id = (i: number) => `ENG-2026-1206-${String(i).padStart(5, '0')}`
  const out: ServableEngram[] = []
  for (let i = 0; i < n; i++) {
    const e: Record<string, unknown> = { id: id(i), scope: pick(SCOPES), status: chance(0.15) ? pick(['retired', 'retired', 'dormant', 'candidate', 'gone']) : 'active' }
    if (chance(0.5)) e.attribution = { asserted_by: pick(PEOPLE) }
    if (chance(0.5)) e.commitment = chance(0.04) ? pick([7, 'Draft', {}]) : pick(['exploring', 'leaning', 'decided', 'locked', 'draft', 'draft'])
    if (chance(0.3)) {
      e.readers = chance(0.06)
        ? pick([null, 'all', { mode: 'team' }, { mode: 'named', principals: 'user:alice' }, []])
        : pick([
          { mode: 'scope' }, { mode: 'author' }, { mode: 'named', principals: [pick(PEOPLE)] },
          { mode: 'named', roles: [pick(['maintainer', 'guest'])] }, { mode: 'named', principals: [pick(PEOPLE)], roles: ['maintainer'] },
          { mode: 'named' },
        ])
    }
    if (chance(0.6)) e.content_hash = chance(0.02) ? 9 : pick(HASHES)
    if (chance(0.4)) {
      const t: Record<string, unknown> = { learned_at: '2026-01-01' }
      if (chance(0.6)) t.valid_from = chance(0.05) ? pick(['later', 5, '']) : pick(BOUNDS)
      if (chance(0.7)) t.valid_until = chance(0.05) ? pick(['never', false, null]) : pick(BOUNDS)
      e.temporal = chance(0.02) ? 'always' : t
    }
    if (chance(0.3)) {
      const links = Array.from({ length: 1 + Math.floor(next() * 2) }, () => id(Math.floor(next() * (n + 20))))
      e.relations = chance(0.04) ? pick<unknown>([{ superseded_by: links[0] }, 'none', { superseded_by: [3] }]) : { superseded_by: chance(0.2) ? [] : links }
    }
    out.push(e as unknown as ServableEngram)
  }
  return out
}

function requestsFor(memories: readonly ServableEngram[], seed: number): ServeRequest[] {
  const byId = new Map(memories.map(e => [e.id, e]))
  const next = rng(seed ^ 0x5eed)
  const tension = new Map<string, { ids: readonly string[]; why: 'superseded' | 'tension' }>()
  for (const e of memories) {
    if (next() < 0.1) tension.set(e.id, { ids: [memories[Math.floor(next() * memories.length)].id], why: next() < 0.6 ? 'tension' : 'superseded' })
  }
  const lookup: ServeContext = { resolve: id => byId.get(id), replacedBy: id => tension.get(id) }
  const list = [{ scope: 'project:a', hash: 'h1' }, { scope: 'global', hash: 'h2' }, { scope: 'user:alice', hash: 'h3' }]
  const alice = { principal: 'user:alice', roles: ['maintainer'] }
  return [
    { purpose: 'automatic', nowMs: NOW },
    { purpose: 'search', nowMs: NOW },
    { purpose: 'get', nowMs: NOW, context: lookup },
    { purpose: 'export', nowMs: NOW, context: lookup, requester: alice },
    { purpose: 'forensic', nowMs: NOW, context: lookup, requester: { owner: true }, options: { includeForgotten: true } },
    { purpose: 'forensic', nowMs: NOW, context: lookup, requester: { agent: 'agent:me' }, options: { includeForgotten: true } },
    { purpose: 'automatic', nowMs: NOW, context: lookup, requester: { ...alice, agent: 'agent:me' }, options: { softExpiryGraceDays: 30 } },
    { purpose: 'automatic', nowMs: NOW + 3 * DAY, context: { ...lookup, sharedAgents: ['agent:shared'], suppressedHashes: list }, requester: { principal: 'user:bob', agent: 'agent:other' }, permittedScopes: ['global', 'project:a', 'agent:other', 'agent:shared', 'user:bob', 'user:alice'], options: { softExpiryGraceDays: 1.5 } },
    { purpose: 'search', nowMs: NOW, context: { ...lookup, suppressedHashes: list }, requester: alice, options: { includeReplaced: true, includeExpired: true } },
    { purpose: 'search', nowMs: NOW - 40 * DAY, context: { ...lookup, suppressed: (scope, hash) => scope.startsWith('project:') && hash === 'h4' }, permittedScopes: ['project:a', 'project:b', 'group:acme/eng'] },
    { purpose: 'get', nowMs: NOW, context: lookup, requester: { principal: 'carol', agent: 'agent:me', ownScopes: ['user:bob'] }, options: { includeExpired: true } },
    { purpose: 'search', nowMs: NOW, permittedScopes: [] },
    { purpose: 'export', nowMs: NOW + 400 * DAY, context: { ...lookup, suppressed: (_s, h) => h === 'h0', suppressedHashes: list }, requester: { roles: ['guest'] } },
  ]
}

/** What the options of a request turn a tabled refusal into. Written from the design, not read from the module. */
function expectedCell(reason: RefuseReason, r: ServeRequest): string {
  const cell = HAND[reason][r.purpose]
  if (cell !== 'refuse') return cell
  const explicit = r.purpose === 'search' || r.purpose === 'get'
  if (reason === 'forgotten' && r.purpose === 'forensic' && r.requester?.owner === true && r.options?.includeForgotten === true) return 'mark'
  if ((reason === 'replaced' || reason === 'lost_contradiction') && explicit && r.options?.includeReplaced === true) return 'mark'
  if (reason === 'outside_validity' && explicit && r.options?.includeExpired === true) return 'mark'
  if (reason === 'outside_validity' && r.purpose === 'automatic' && r.options?.softExpiryGraceDays) return 'refuse-or-grace'
  return 'refuse'
}
const MARK_REASON: Record<ServeMark, RefuseReason> = {
  awaiting_review: 'awaiting_review', replaced: 'replaced', lost_contradiction: 'lost_contradiction',
  expired: 'outside_validity', not_yet_valid: 'outside_validity', forgotten: 'forgotten',
}

const SEED = Number(process.env.PLUR_SERVE_RULE_SEED ?? 20261206)

describe('generated memories', () => {
  const memories = generate(SEED, 3000)
  const requests = requestsFor(memories, SEED)

  it('compileServe(req)(e) equals decideServe(e, req) over generated memories and a dozen requests', () => {
    expect(requests.length).toBeGreaterThanOrEqual(12)
    const seen = new Set<string>()
    requests.forEach((r, ri) => {
      const compiled = compileServe(r)
      // Every compiled answer first, so state kept between calls would show.
      const fast = memories.map(e => compiled(e))
      memories.forEach((e, i) => {
        const slow = decideServe(e, r)
        expect(fast[i], `seed ${SEED}, request ${ri}, memory ${e.id}`).toEqual(slow)
        expect(compiled(e), `seed ${SEED}, request ${ri}, memory ${e.id} (asked twice)`).toEqual(slow)
        seen.add(slow.serve ? (slow.marks.length ? `mark:${slow.marks.join('+')}` : 'allow') : slow.reason)
      })
    })
    // The generator reaches every outcome, so the comparison is not about allows only.
    for (const reason of REASONS) expect([...seen], `seed ${SEED}`).toContain(reason)
    for (const mark of Object.keys(MARK_REASON)) expect([...seen].some(s => s.startsWith('mark:') && s.includes(mark)), `seed ${SEED}: mark ${mark}`).toBe(true)
  })

  it('every generated outcome is one the hand-written table permits for that request', () => {
    requests.forEach((r, ri) => {
      const serve = compileServe(r)
      for (const e of memories) {
        const d = serve(e)
        const label = `seed ${SEED}, request ${ri}, memory ${e.id}`
        if (!d.serve) {
          expect(['refuse', 'refuse-or-grace'], label).toContain(expectedCell(d.reason, r))
          if (d.reason === 'replaced' || d.reason === 'lost_contradiction') expect(d.replacedBy?.length, label).toBeGreaterThan(0)
          else expect(d.replacedBy, label).toBeUndefined()
        } else {
          for (const mark of d.marks) {
            const cell = expectedCell(MARK_REASON[mark], r)
            expect(mark === 'expired' ? ['mark', 'refuse-or-grace'] : ['mark'], `${label}, mark ${mark}`).toContain(cell)
          }
          expect(new Set(d.marks).size, label).toBe(d.marks.length)
        }
      }
    })
  })

  // A small reading of the predicate struct, the way a storage backend would
  // compile it, over the columns serveColumns gives.
  const within = (scope: string, root: string) => scope === root || scope.startsWith(root + ':') || scope.startsWith(root + '/')
  function passes(p: ServePredicate, c: ServeColumns): boolean {
    if (p.excludeUnreadable && c.unreadable) return false
    if (p.status !== null && c.status !== p.status) return false
    if (p.scopes !== null && !p.scopes.includes(c.scope as string)) return false
    if (p.excludeDraft && c.commitment === 'draft') return false
    if (p.validAtMs !== null) {
      if (c.valid_from_ms !== null && c.valid_from_ms > p.validAtMs) return false
      if (c.valid_until_ms !== null && c.valid_until_ms < p.validAtMs - p.graceMs) return false
    }
    if (p.reader !== null) {
      if (c.readers_mode === 'author' && !(p.reader.principal !== null && c.author !== null && c.author === p.reader.principal)) return false
      if (c.readers_mode === 'named' && !c.readers_keys.some(k => p.reader!.keys.includes(k))) return false
    }
    if (p.agent !== null && /^(agent|user):/i.test(c.scope as string) && !p.agent.own.some(o => within(c.scope as string, o))) return false
    if (p.suppressedHashes.some(s => s.scope === c.scope && s.hash === c.content_hash)) return false
    return true
  }

  it('servePredicate keeps every memory decideServe allows and no memory it refuses for a reason the predicate covers', () => {
    const columns = memories.map(e => serveColumns(e))
    const refusedFor = new Map<string, number>()
    const droppedFor = new Map<string, number>()
    requests.forEach((r, ri) => {
      const p = servePredicate(r)
      const pushed = REASONS.filter(reason => !p.afterQuery.includes(reason))
      const serve = compileServe(r)
      memories.forEach((e, i) => {
        const d = serve(e)
        const kept = passes(p, columns[i])
        const label = `seed ${SEED}, request ${ri}, memory ${e.id}`
        if (!kept) {
          expect(d.serve, `${label}: dropped by the predicate but allowed by the rule`).toBe(false)
          if (!d.serve) droppedFor.set(d.reason, (droppedFor.get(d.reason) ?? 0) + 1)
        } else if (!d.serve) {
          expect(pushed, `${label}: kept by the predicate but refused for ${d.reason}`).not.toContain(d.reason)
        }
        if (!d.serve) refusedFor.set(d.reason, (refusedFor.get(d.reason) ?? 0) + 1)
      })
    })
    // Each reason was really exercised, and the predicate really dropped rows for the ones it covers.
    for (const reason of REASONS) expect(refusedFor.get(reason) ?? 0, `seed ${SEED}: ${reason}`).toBeGreaterThan(0)
    for (const reason of REASONS.filter(r => r !== 'replaced' && r !== 'lost_contradiction')) {
      expect(droppedFor.get(reason) ?? 0, `seed ${SEED}: ${reason}`).toBeGreaterThan(0)
    }
  })

  it('servePredicate says which reasons are left for after the query', () => {
    const base = servePredicate(req('search'))
    expect(base.afterQuery).toEqual(['replaced', 'lost_contradiction'])
    expect(base).toMatchObject({
      status: 'active', scopes: null, excludeUnreadable: true, excludeDraft: false, validAtMs: NOW, graceMs: 0,
      reader: { principal: null, keys: [] }, agent: null, suppressedHashes: [],
    })
    // A suppression given only as a function cannot go into a query.
    expect(servePredicate(req('search', { context: { suppressed: () => false } })).afterQuery).toEqual(['suppressed', 'replaced', 'lost_contradiction'])
    expect(servePredicate(req('search', { context: { suppressedHashes: [{ scope: 'global', hash: 'h' }] } })).afterQuery).toEqual(['replaced', 'lost_contradiction'])
    // Where the table marks instead of refusing, nothing is left to apply.
    expect(servePredicate(req('search', { context: { withheld: () => false } })).afterQuery).toEqual(['scope_not_permitted', 'replaced', 'lost_contradiction'])
    expect(servePredicate(req('forensic')).afterQuery).toEqual([])
    expect(servePredicate(req('search', { options: { includeReplaced: true } })).afterQuery).toEqual([])
  })

  it('servePredicate follows the table and the request', () => {
    expect(servePredicate(req('automatic', { options: { softExpiryGraceDays: 30 } }))).toMatchObject({ excludeDraft: true, validAtMs: NOW, graceMs: 30 * DAY })
    expect(servePredicate(req('search', { options: { softExpiryGraceDays: 30, includeExpired: true } }))).toMatchObject({ excludeDraft: false, validAtMs: null, graceMs: 0 })
    expect(servePredicate(req('export'))).toMatchObject({ excludeDraft: true, validAtMs: NOW, status: 'active' })
    expect(servePredicate(req('forensic', { requester: { owner: true }, options: { includeForgotten: true } }))).toMatchObject({ status: null, validAtMs: null, excludeDraft: false })
    expect(servePredicate(req('forensic', { requester: { agent: 'agent:me' }, options: { includeForgotten: true } })).status).toBe('active')
    expect(servePredicate(req('get', { permittedScopes: [] })).scopes).toEqual([])
    const named = servePredicate(req('get', {
      permittedScopes: ['project:a'],
      requester: { principal: 'alice', roles: ['maintainer'], agent: 'agent:me', ownScopes: ['user:acme:alice'] },
      context: { sharedAgents: ['agent:shared'] },
    }))
    expect(named.scopes).toEqual(['project:a'])
    expect(named.reader).toEqual({ principal: 'alice', keys: ['p:alice', 'r:maintainer'] })
    expect(named.agent).toEqual({ own: ['agent:me', 'agent:shared', 'alice', 'user:alice', 'user:acme:alice'] })
  })
})

describe('serveColumns', () => {
  it('gives the gating values of a memory, with dates as the instants validity.ts uses', () => {
    const temporal = { learned_at: '2026-01-01', valid_from: '2026-12-01', valid_until: '2026-12-06' }
    const c = serveColumns(mem({
      commitment: 'draft', content_hash: 'h1', attribution: { asserted_by: 'user:alice' }, temporal,
      readers: { mode: 'named', principals: ['user:bob'], roles: ['maintainer'] },
    }))
    expect(c).toEqual({
      scope: 'project:a', status: 'active', commitment: 'draft', content_hash: 'h1', author: 'user:alice',
      valid_from_ms: Date.UTC(2026, 11, 1), valid_until_ms: Date.UTC(2026, 11, 7) - 1,
      readers_mode: 'named', readers_keys: ['p:user:bob', 'r:maintainer'], unreadable: false,
    })
    expect(serveColumns(mem())).toEqual({
      scope: 'project:a', status: 'active', commitment: null, content_hash: null, author: null,
      valid_from_ms: null, valid_until_ms: null, readers_mode: null, readers_keys: [], unreadable: false,
    })
    expect(serveColumns(mem({ attribution: { asserted_by: ATTRIBUTION_UNIDENTIFIED }, readers: { mode: 'author' } }))).toMatchObject({ author: null, readers_mode: 'author', readers_keys: [] })
  })

  it('its date columns agree with validity.ts on both sides of every bound', () => {
    for (const bound of BOUNDS) {
      const c = serveColumns(mem({ temporal: { learned_at: '2026-01-01', valid_from: bound, valid_until: bound } }))
      const from = c.valid_from_ms as number
      const until = c.valid_until_ms as number
      expect(c.unreadable, bound).toBe(false)
      expect(validity.isNotYetValid({ learned_at: '', valid_from: bound }, from - 1), bound).toBe(true)
      expect(validity.isNotYetValid({ learned_at: '', valid_from: bound }, from), bound).toBe(false)
      expect(validity.isExpired({ learned_at: '', valid_until: bound }, until), bound).toBe(false)
      expect(validity.isExpired({ learned_at: '', valid_until: bound }, until + 1), bound).toBe(true)
      // A whole day spans the day; an instant is one moment.
      expect(until - from, bound).toBe(/^\d{4}-\d{2}-\d{2}$/.test(bound) ? DAY - 1 : 0)
    }
  })

  it('flags a memory decideServe would call unreadable, and no other', () => {
    for (const e of generate(SEED + 1, 1500)) {
      const c = serveColumns(e)
      // Under forensic for the owner, with nothing else in the way, only an unreadable field refuses.
      const d = decideServe(e, req('forensic', { requester: { owner: true, principal: 'user:alice', roles: ['maintainer', 'guest'] }, options: { includeForgotten: true } }))
      const unreadable = !d.serve && d.reason === 'unreadable_gate_field'
      if (unreadable) expect(c.unreadable, `seed ${SEED + 1}, memory ${e.id}`).toBe(true)
      if (!c.unreadable) expect(unreadable, `seed ${SEED + 1}, memory ${e.id}`).toBe(false)
    }
    for (const over of [{ scope: 7 }, { status: 'gone' }, { commitment: 1 }, { readers: 'all' }, { content_hash: 3 }, { relations: 'x' }]) {
      expect(serveColumns(mem(over)).unreadable, JSON.stringify(over)).toBe(true)
    }
    // A date that cannot be read is no bound, not an unreadable memory (promise FDB-5).
    const noBound = serveColumns(mem({ temporal: { valid_from: 'later' } }))
    expect(noBound.unreadable).toBe(false)
    expect(noBound.valid_from_ms).toBeNull()
  })
})

describe('purity', () => {
  it('gives equal answers twice without reading the clock', () => {
    const memories = generate(SEED + 2, 400)
    const requests = requestsFor(memories, SEED + 2)
    const RealDate = Date
    class NoClock {
      constructor() { throw new Error('new Date() was called') }
      static now(): number { throw new Error('Date.now() was called') }
      static parse = RealDate.parse
      static UTC = RealDate.UTC
    }
    const first: ServeDecision[] = []
    const second: ServeDecision[] = []
    const columns: [ServeColumns, ServeColumns][] = []
    const predicates: [ServePredicate, ServePredicate][] = []
    vi.stubGlobal('Date', NoClock)
    try {
      for (const r of requests) {
        for (const e of memories) first.push(decideServe(e, r))
        for (const e of memories) second.push(decideServe(e, r))
        predicates.push([servePredicate(r), servePredicate(r)])
      }
      for (const e of memories) columns.push([serveColumns(e), serveColumns(e)])
    } finally {
      vi.unstubAllGlobals()
    }
    expect(Date).toBe(RealDate)
    expect(first.length).toBe(memories.length * requests.length)
    expect(second).toEqual(first)
    for (const [a, b] of columns) expect(b).toEqual(a)
    for (const [a, b] of predicates) expect(b).toEqual(a)
  })

  it('does not change the memory or the request it is given', () => {
    const e = mem({ commitment: 'draft', temporal: { ...EXPIRED }, relations: { superseded_by: [WINNER.id] }, readers: { mode: 'named', principals: ['user:alice'] } })
    const r = req('search', { requester: { principal: 'user:alice', roles: ['x'] }, permittedScopes: ['project:a'], context: rows(WINNER), options: { includeExpired: true, includeReplaced: true } })
    const before = JSON.stringify([e, r])
    expect(decideServe(e, r)).toEqual(marked('awaiting_review', 'replaced', 'expired'))
    expect(JSON.stringify([e, r])).toBe(before)
  })
})

describe('exports', () => {
  it('the package exports the rule', async () => {
    const core = await import('../src/index.js')
    expect(core.decideServe).toBe(decideServe)
    expect(core.compileServe).toBe(compileServe)
    expect(core.SERVE_TABLE).toBe(SERVE_TABLE)
    expect(core.servePredicate).toBe(servePredicate)
    expect(core.serveColumns).toBe(serveColumns)
  })
})
