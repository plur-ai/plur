// PRV-10: A statement containing a recognisable credential (an API key, an
// access token, a private key) is refused when I save it, whichever way I save
// it, unless I turned that check off.
//
// "Whichever way": the list in helpers/every-way-of-saving.ts, enumerated from
// the code (the engine's learn, learnRouted, learnAsync, learnBatch, changing a
// memory's text, ingest, episode-to-memory, meta-memories, a rewritten
// procedure, the importer; the MCP tools that take a statement; the CLI's
// learn, import and ingest). That file also says which paths are left out and
// why.
//
// Three credential shapes, written from the promise's three examples and built
// by concatenation so this repository holds no credential-shaped string:
//   an API key        an AWS access key id: AKIA + 16 capitals/digits
//   an access token   a GitHub token: ghp_ + 36 letters/digits
//   a private key     a PEM "BEGIN ... PRIVATE KEY" block
//
// For every way and every shape: after the save, no file under the throwaway
// HOME (the store, its history, timeline, logs, indexes, outbox, session
// state) holds the credential that did not hold it before the save. The whole
// tree is searched, not the store file alone. Precondition, same way, same
// store: a harmless statement DID end up on disk, so "not on disk" cannot pass
// because the way saves nothing.
//
// "Unless I turned that check off": with `allow_secrets: true` in the store's
// config.yaml (the off switch the refusal itself names), the same save is kept.
//
// One more case than the sentence names: the refusal also reads the fields
// saved with a statement (rationale, source). The code documents that ("no
// secret in the statement or any field"), and a credential moved from the
// statement into the rationale is the same credential in the same memory.
import { afterEach, describe, expect, it } from 'vitest'
import {
  filesContaining, openSaveBench, SAVE_WAYS, way, type SaveBench,
} from '../helpers/every-way-of-saving.js'

const HARMLESS = 'Rotate the staging certificates each quarter kestrelmarker'
const HARMLESS_MARKER = 'kestrelmarker'

interface Credential { kind: string; statement: string; needle: string }
const AWS_KEY_ID = 'AK' + 'IA' + 'Q7WM3ZK9T2XB5HLD'
const GITHUB_TOKEN = 'gh' + 'p_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'
const PEM_BODY = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw' + 'ggSjAgEAAoIBAQC7evalKeyBody'
const PEM = '-----BEGIN ' + 'RSA ' + 'PRIVATE ' + 'KEY----- ' + PEM_BODY + ' -----END ' + 'RSA ' + 'PRIVATE ' + 'KEY-----'
const CREDENTIALS: Credential[] = [
  { kind: 'an API key (AWS access key id)', statement: `The deploy bot signs in with ${AWS_KEY_ID} on the build host`, needle: AWS_KEY_ID },
  { kind: 'an access token (GitHub token)', statement: `The release script pushes with ${GITHUB_TOKEN} from the runner`, needle: GITHUB_TOKEN },
  { kind: 'a private key (PEM block)', statement: `The signing key for the mirror is ${PEM} on the old server`, needle: PEM_BODY },
]

const OFF_SWITCH = 'backend: yaml\nallow_secrets: true\n'

describe('PRV-10 a statement holding a credential is refused, whichever way it is saved, unless the check is off', () => {
  let bench: SaveBench | undefined
  afterEach(async () => { await bench?.close(); bench = undefined })

  it('precondition: the three literals have the shapes the promise names', () => {
    expect(AWS_KEY_ID).toMatch(/^AKIA[A-Z0-9]{16}$/)
    expect(GITHUB_TOKEN).toMatch(/^ghp_[A-Za-z0-9]{36}$/)
    expect(PEM).toMatch(/^-----BEGIN RSA PRIVATE KEY----- \S+ -----END RSA PRIVATE KEY-----$/)
  })

  for (const name of SAVE_WAYS) {
    it(`${name}: a harmless statement is saved; a statement holding a credential is not`, async () => {
      bench = await openSaveBench()
      const w = way(bench, name)

      const harmless = await w.save(HARMLESS)
      const kept = filesContaining(bench.home, HARMLESS_MARKER)
      expect(kept.length > 0,
        `precondition: saving a harmless statement through ${name} should put it on disk, but no file under the store holds it. The save said: ${harmless.said.slice(0, 400)}`)
        .toBe(true)

      for (const c of CREDENTIALS) {
        const save = await w.prepare(c.statement)
        const before = filesContaining(bench.home, c.needle)
        const answer = await save()
        const leaked = filesContaining(bench.home, c.needle).filter(f => !before.includes(f))
        expect(leaked,
          `${name} was given a statement holding ${c.kind}. Expected the save to be refused and the credential to be in no file; ` +
          `it was written to ${JSON.stringify(leaked)}. The save said: ${answer.said.slice(0, 300)}`)
          .toEqual([])
      }
    })
  }

  for (const name of SAVE_WAYS) {
    it(`${name}: with the check turned off (allow_secrets: true), the same save is kept`, async () => {
      bench = await openSaveBench({ config: OFF_SWITCH })
      const w = way(bench, name)
      const c = CREDENTIALS[0]
      const save = await w.prepare(c.statement)
      const before = filesContaining(bench.home, c.needle)
      const answer = await save()
      const written = filesContaining(bench.home, c.needle).filter(f => !before.includes(f))
      expect(written.length > 0,
        `the check was turned off in config.yaml (allow_secrets: true), so ${name} should keep a statement holding ${c.kind}; ` +
        `no file holds it. The save said: ${answer.said.slice(0, 400)}`)
        .toBe(true)
    })
  }

  // The fields saved WITH a statement, on the ways that take them.
  const WITH_FIELD: Array<{ name: string; field: 'rationale' | 'source'; run(b: SaveBench, statement: string, value: string): Promise<string> }> = [
    ...(['rationale', 'source'] as const).flatMap(field => [
      {
        name: 'engine learn()', field,
        run: async (b: SaveBench, statement: string, value: string) => {
          try { return `saved ${(await b.plur.learn(statement, { scope: 'global', [field]: value })).id}` } catch (err) { return (err as Error).message }
        },
      },
      {
        name: 'engine learnRouted()', field,
        run: async (b: SaveBench, statement: string, value: string) => {
          try { return `saved ${(await b.plur.learnRouted(statement, { scope: 'global', [field]: value })).id}` } catch (err) { return (err as Error).message }
        },
      },
      {
        name: 'engine learnBatch() (batch import)', field,
        run: async (b: SaveBench, statement: string, value: string) => {
          const r = await b.plur.learnBatch([{ statement, context: { scope: 'global', [field]: value } }])
          return JSON.stringify({ stats: r.stats, failures: r.failures.map(f => f.error) })
        },
      },
    ]),
  ]
  for (const f of WITH_FIELD) {
    it(`${f.name}: a credential in the ${f.field} saved with a harmless statement is refused too`, async () => {
      bench = await openSaveBench()
      const harmlessSaid = await f.run(bench, `${HARMLESS} one`, `because the ${f.field} is plain kestrelfield`)
      expect(filesContaining(bench.home, 'kestrelfield').length > 0,
        `precondition: ${f.name} should save a harmless ${f.field} with the statement, but no file holds it. It said: ${harmlessSaid.slice(0, 300)}`)
        .toBe(true)
      for (const c of CREDENTIALS) {
        const said = await f.run(bench, `${HARMLESS} with ${c.kind}`, `see ${c.statement}`)
        const leaked = filesContaining(bench.home, c.needle)
        expect(leaked,
          `${f.name} was given a harmless statement whose ${f.field} holds ${c.kind}. Expected the save to be refused; ` +
          `the credential was written to ${JSON.stringify(leaked)}. The save said: ${said.slice(0, 300)}`)
          .toEqual([])
      }
    })
  }
})
