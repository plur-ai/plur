/**
 * The owner check (#1932, #1432): one function decides whether a command that
 * only the owner may run takes effect. It passes at an interactive terminal
 * (stdin AND stdout, with no agent-harness variable set) or with a valid
 * single-use nonce the folder question issued for exactly this folder and
 * answer. It is friction, not a security boundary; these tests pin what the
 * friction is.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  AGENT_ENV_MARKERS, agentEnvironmentMarker, checkOwnerTerminal, confirmOwner, FOLDER_NONCE_TTL_MS, issueFolderNonce,
  OwnerGateError, requireOwnerTerminal,
} from '../src/index.js'

const TERMINAL = { stdinIsTTY: true, stdoutIsTTY: true, env: {} as NodeJS.ProcessEnv }
const NO_TERMINAL = { stdinIsTTY: false, stdoutIsTTY: false, env: {} as NodeJS.ProcessEnv }

/** Every file under `dir` with its bytes, so "nothing changed on disk" is a comparison. */
function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (d: string, rel: string) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name)
      const r = rel ? `${rel}/${name}` : name
      if (statSync(p).isDirectory()) { out[`${r}/`] = ''; walk(p, r) } else out[r] = readFileSync(p, 'utf8')
    }
  }
  walk(dir, '')
  return out
}

describe('the owner check: terminal', () => {
  it('passes when stdin and stdout are both a terminal and no agent variable is set', () => {
    const r = checkOwnerTerminal({ what: 'Pin ENG-1', io: TERMINAL })
    expect(r).toMatchObject({ ok: true, via: 'terminal' })
  })

  it.each([
    ['only stdin is a terminal', { stdinIsTTY: true, stdoutIsTTY: false }, /stdout is not a terminal/],
    ['only stdout is a terminal (stdin is a pipe)', { stdinIsTTY: false, stdoutIsTTY: true }, /stdin is not a terminal/],
    ['neither is a terminal', { stdinIsTTY: false, stdoutIsTTY: false }, /neither stdin nor stdout is a terminal/],
  ])('refuses when %s', (_name, tty, why) => {
    const r = checkOwnerTerminal({ what: 'Pin ENG-1', io: { ...tty, env: {} } })
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.reason).toBe('no-terminal')
    expect(r.code).toBe('owner-terminal-required')
    expect(r.message).toMatch(why)
  })

  it.each([...AGENT_ENV_MARKERS])('refuses a terminal inside an agent session: %s is set', (marker) => {
    const r = checkOwnerTerminal({ what: 'Pin ENG-1', io: { ...TERMINAL, env: { [marker]: '1' } } })
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.reason).toBe('agent-session')
    expect(r.marker).toBe(marker)
    expect(r.message).toContain(marker)
  })

  it('PLUR_ACTOR=owner does not lift the agent-session refusal: an agent can set it too', () => {
    const r = checkOwnerTerminal({ what: 'Pin ENG-1', io: { ...TERMINAL, env: { CLAUDECODE: '1', PLUR_ACTOR: 'owner' } } })
    expect(r).toMatchObject({ ok: false, reason: 'agent-session' })
  })

  it('an empty or "0" agent variable does not count', () => {
    expect(agentEnvironmentMarker({ CLAUDECODE: '' })).toBeNull()
    expect(agentEnvironmentMarker({ CLAUDECODE: '0' })).toBeNull()
    expect(checkOwnerTerminal({ what: 'x', io: { ...TERMINAL, env: { CLAUDECODE: '0' } } }).ok).toBe(true)
  })

  it('the refusal is one message: what was refused, why, and how the owner does it', () => {
    const r = checkOwnerTerminal({
      what: 'Pin ENG-1', because: 'pinning.agents is "request"', byHand: 'Run plur pin ENG-1 yourself in a terminal.', io: NO_TERMINAL,
    })
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.message).toBe(
      'Pin ENG-1 is refused: pinning.agents is "request", so it needs the owner at an interactive terminal ' +
      '(stdin and stdout), and neither stdin nor stdout is a terminal. Run plur pin ENG-1 yourself in a terminal.')
  })

  it('requireOwnerTerminal throws the same refusal', () => {
    let thrown: unknown
    try { requireOwnerTerminal({ what: 'Pin ENG-1', io: NO_TERMINAL }) } catch (err) { thrown = err }
    expect(thrown).toBeInstanceOf(OwnerGateError)
    expect((thrown as OwnerGateError).code).toBe('owner-terminal-required')
    expect((thrown as OwnerGateError).reason).toBe('no-terminal')
    expect(requireOwnerTerminal({ what: 'Pin ENG-1', io: TERMINAL })).toMatchObject({ via: 'terminal' })
  })
})

describe('the owner check: nonce', () => {
  let root: string
  let folder: string
  let other: string
  beforeEach(() => {
    const base = mkdtempSync(join(tmpdir(), 'plur-owner-gate-'))
    root = join(base, 'plur')
    folder = join(base, 'work')
    other = join(base, 'elsewhere')
    for (const d of [root, folder, other]) mkdirSync(d)
  })
  afterEach(() => rmSync(join(root, '..'), { recursive: true, force: true }))

  const ask = (extra: Record<string, unknown> = {}) => ({
    what: 'plur folders set', root, folder, answer: { mode: 'on' as const }, io: NO_TERMINAL, ...extra,
  })

  it('without a nonce and without a terminal it is refused, and the message names the nonce', () => {
    const r = checkOwnerTerminal(ask())
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.code).toBe('nonce-required')
    expect(r.message).toMatch(/interactive terminal/)
    expect(r.message).toMatch(/--nonce/)
  })

  it('a valid nonce passes without a terminal, also inside an agent session', () => {
    const nonce = issueFolderNonce(root, 's1', folder, { mode: 'on' })
    const r = checkOwnerTerminal(ask({ nonce, io: { ...NO_TERMINAL, env: { CLAUDECODE: '1' } } }))
    expect(r).toMatchObject({ ok: true, via: 'nonce' })
  })

  it('a nonce is single-use: once consumed it is refused', () => {
    const nonce = issueFolderNonce(root, 's1', folder, { mode: 'on' })
    const first = requireOwnerTerminal(ask({ nonce }))
    expect(first.via).toBe('nonce')
    if (first.via === 'nonce') first.consume()
    const again = checkOwnerTerminal(ask({ nonce }))
    expect(again).toMatchObject({ ok: false, reason: 'nonce', code: 'nonce-unknown' })
  })

  it('an expired nonce is refused', () => {
    const issued = Date.now() - FOLDER_NONCE_TTL_MS - 1000
    const nonce = issueFolderNonce(root, 's1', folder, { mode: 'on' }, issued)
    expect(checkOwnerTerminal(ask({ nonce }))).toMatchObject({ ok: false, reason: 'nonce', code: 'nonce-expired' })
  })

  it('a nonce for another folder is refused, and stays usable for its own folder', () => {
    const nonce = issueFolderNonce(root, 's1', other, { mode: 'on' })
    const before = tree(root)
    expect(checkOwnerTerminal(ask({ nonce }))).toMatchObject({ ok: false, reason: 'nonce', code: 'nonce-folder' })
    expect(tree(root)).toEqual(before)
    expect(checkOwnerTerminal(ask({ nonce, folder: other }))).toMatchObject({ ok: true, via: 'nonce' })
  })

  it('a nonce for another answer is refused', () => {
    const nonce = issueFolderNonce(root, 's1', folder, { mode: 'on' })
    const before = tree(root)
    for (const answer of [{ mode: 'off' as const }, { trusted: true }, { scope: 'group:example/eng' }, { remove: true as const }]) {
      expect(checkOwnerTerminal(ask({ nonce, answer })), JSON.stringify(answer)).toMatchObject({ ok: false, reason: 'nonce', code: 'nonce-answer' })
    }
    expect(tree(root)).toEqual(before)
  })

  it('a nonce from another session is refused', () => {
    const bound = issueFolderNonce(root, 's1', folder, { mode: 'on' }, undefined, { bindSession: true })
    // A session-bound nonce redeemed with no session, or from another one.
    expect(checkOwnerTerminal(ask({ nonce: bound }))).toMatchObject({ ok: false, reason: 'nonce', code: 'nonce-session' })
    expect(checkOwnerTerminal(ask({ nonce: bound, session: 's2' }))).toMatchObject({ ok: false, reason: 'nonce', code: 'nonce-session' })
    // An unbound nonce redeemed by a command that names another session.
    const unbound = issueFolderNonce(root, 's1', folder, { mode: 'off' })
    expect(checkOwnerTerminal(ask({ nonce: unbound, answer: { mode: 'off' }, session: 's2' }))).toMatchObject({ ok: false, code: 'nonce-session' })
    expect(checkOwnerTerminal(ask({ nonce: bound, session: 's1' }))).toMatchObject({ ok: true, via: 'nonce' })
  })

  it('a nonce that was never issued is refused, also at a terminal: a given nonce must be valid', () => {
    expect(checkOwnerTerminal(ask({ nonce: 'feedfacefeedfacefeedfacefeedface', io: TERMINAL }))).toMatchObject({ ok: false, code: 'nonce-unknown' })
  })

  it('a nonce where the command has no folder and answer to bind it to authorises nothing', () => {
    const nonce = issueFolderNonce(root, 's1', folder, { mode: 'on' })
    const r = checkOwnerTerminal({ what: 'Pin ENG-1', nonce, root, io: NO_TERMINAL })
    expect(r).toMatchObject({ ok: false, reason: 'nonce', code: 'nonce-unknown' })
  })

  it('a refused check on a PLUR home that does not exist creates nothing', () => {
    const missing = join(root, '..', 'no-such-home')
    expect(checkOwnerTerminal(ask({ root: missing, nonce: 'feedfacefeedfacefeedfacefeedface' })).ok).toBe(false)
    expect(() => statSync(missing)).toThrow()
  })
})

describe('confirmOwner: the typed yes', () => {
  it('asks only at a terminal, and only "yes" confirms', async () => {
    const asked: string[] = []
    const io = (answer: string) => ({ ...TERMINAL, ask: async (q: string) => { asked.push(q); return answer } })
    expect(await confirmOwner({ what: 'Pin ENG-1', question: 'Pin ENG-1? Type yes to continue: ', io: io('yes') })).toMatchObject({ confirmed: true })
    expect(await confirmOwner({ what: 'Pin ENG-1', question: 'Pin ENG-1? Type yes to continue: ', io: io(' YES ') })).toMatchObject({ confirmed: true })
    expect(await confirmOwner({ what: 'Pin ENG-1', question: 'q', io: io('y') })).toMatchObject({ confirmed: false, reason: 'declined' })
    expect(await confirmOwner({ what: 'Pin ENG-1', question: 'q', io: io('') })).toMatchObject({ confirmed: false, reason: 'declined' })
    expect(asked).toHaveLength(4)
  })

  it('without a terminal, or inside an agent session, nothing is asked', async () => {
    let asked = 0
    const ask = async () => { asked++; return 'yes' }
    const piped = await confirmOwner({ what: 'Pin ENG-1', question: 'q', io: { ...NO_TERMINAL, ask } })
    expect(piped).toMatchObject({ confirmed: false, reason: 'refused' })
    const agent = await confirmOwner({ what: 'Pin ENG-1', question: 'q', io: { ...TERMINAL, env: { CODEX_SANDBOX: 'seatbelt' }, ask } })
    expect(agent).toMatchObject({ confirmed: false, reason: 'refused' })
    if (!agent.confirmed && agent.reason === 'refused') expect(agent.refusal.reason).toBe('agent-session')
    expect(asked).toBe(0)
  })
})
