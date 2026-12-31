/**
 * Re-audit of #1521 (owner, 2026-10-01): the remote-only guarantee is checked
 * against EVERY public Plur method, not a hand-picked list.
 *
 * A store is seeded with personal content — a primary row, a pinned row, a
 * row in a local secondary file store, a timeline episode — and a remote-only
 * folder is bound. Every method on Plur.prototype is called. Then:
 *   - no return value (or error message) carries a personal statement;
 *   - no permanent (non-queued) row was created or modified in any local
 *     store, and the timeline is unchanged.
 *
 * A method added later fails this test until it is given arguments here.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, realpathSync, existsSync, readdirSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import yaml from 'js-yaml'
import { Plur, RemoteOnlyWriteError, YamlPrimaryStore } from '../src/index.js'
import { StubServer } from './helpers/stub-server.js'
import { backgroundPushesSettled } from './helpers/background-pushes.js'
import { storeRows } from './queued-rows.js'

const TOKEN = 'every-method-token'
const TEAM = 'group:acme/client'
const MARKERS = ['PERSONALZEBRA', 'PERSONALPIN', 'PERSONALSECOND', 'PERSONALEPISODE', 'PERSONALREMOTE']

let server: StubServer
let baseUrl: string
let base: string, home: string, root: string, work: string, secondary: string
let prevHome: string | undefined

beforeAll(async () => {
  server = new StubServer(TOKEN)
  baseUrl = (await server.start()).url
  base = realpathSync(mkdtempSync(join(tmpdir(), 'plur-ro-every-')))
  home = join(base, 'home'); root = join(home, '.plur'); work = join(home, 'client')
  secondary = join(root, 'mine.yaml')
  mkdirSync(root, { recursive: true }); mkdirSync(work, { recursive: true })
  prevHome = process.env.HOME; process.env.HOME = home
})
afterAll(async () => {
  await backgroundPushesSettled(root).catch(() => {})
  process.env.HOME = prevHome
  await server.stop()
  rmSync(base, { recursive: true, force: true })
})

function primaryRows(): any[] {
  const f = join(root, 'engrams.yaml')
  if (!existsSync(f)) return []
  return ((yaml.load(readFileSync(f, 'utf8')) as { engrams?: any[] } | null)?.engrams) ?? []
}
const permanent = () => primaryRows().filter(r => !r.structured_data?._outbox)
const read = (f: string) => (existsSync(f) ? readFileSync(f, 'utf8') : '')
/** The history log as PLUR writes it: <root>/history/YYYY-MM.jsonl, in month order. */
const historyText = () => {
  const d = join(root, 'history')
  return existsSync(d) ? readdirSync(d).sort().map(f => read(join(d, f))).join('') : ''
}

describe('every public Plur method in a remote-only folder', () => {
  it('returns no personal statement and creates or changes no permanent row', async () => {
    writeFileSync(join(root, 'config.yaml'), yaml.dump({
      index: false, embeddings: { enabled: false },
      stores: [{ url: baseUrl, token: TOKEN, scope: TEAM, shared: true, readonly: false }],
    }))
    // --- personal content, written outside the folder ---
    const outside = new Plur({ path: root })
    const personal = await outside.learn('always see my dentist PERSONALZEBRA on Tuesday', { domain: 'personal.health' })
    const pinned = await outside.learn('always PERSONALPIN rule for me')
    await outside.setPinned(pinned.id, true)
    await outside.inject('dentist PERSONALZEBRA')
    await outside.inject('dentist PERSONALZEBRA again')
    const episode = outside.capture('my session about PERSONALEPISODE')
    const personalRow = primaryRows().find(r => r.id === personal.id)
    writeFileSync(secondary, yaml.dump({ engrams: [{ ...personalRow, id: 'ENG-2026-10-01-050', scope: 'project:mine', statement: 'second store PERSONALSECOND fact' }] }))
    writeFileSync(join(root, 'config.yaml'), yaml.dump({
      index: false, embeddings: { enabled: false },
      stores: [
        { url: baseUrl, token: TOKEN, scope: TEAM, shared: true, readonly: false },
        { path: secondary, scope: 'project:mine' },
        // A personal url store on the same host as the team store.
        { url: baseUrl, token: TOKEN, scope: 'user:me', readonly: false },
      ],
    }))
    const rec = await outside.recordTensions([{ id_a: personal.id, id_b: pinned.id, statement_a: personalRow.statement, statement_b: 'always PERSONALPIN rule for me', confidence: 0.9, reason: 'x' }])
    const tensionId = rec.records[0].id
    // A pack that contradicts a personal memory (installPack reports conflicts,
    // quoting the existing statement).
    const pack = join(base, 'pack-src')
    mkdirSync(pack, { recursive: true })
    writeFileSync(join(pack, 'SKILL.md'), '---\nname: conflictpack\nversion: "1.0"\n---\n')
    writeFileSync(join(pack, 'engrams.yaml'), yaml.dump({ engrams: [{ ...personalRow, id: 'ENG-2026-0101-001', scope: 'global', visibility: 'public', domain: 'personal.health', statement: 'never see the dentist on Tuesday mornings' }] }))
    // A history event and a stale content hash on the personal row.
    const stale = primaryRows()
    stale.find(r => r.id === personal.id).content_hash = 'deadbeef'
    writeFileSync(join(root, 'engrams.yaml'), yaml.dump({ engrams: stale }))

    writeFileSync(join(root, 'folders.yaml'), yaml.dump({ version: 1, folders: [{ path: work, plur: 'remote-only', scope: TEAM }] }))
    const beforePermanent = JSON.stringify(permanent())
    const beforeSecondary = read(secondary)
    const beforeEpisodes = read(join(root, 'episodes.yaml'))
    const beforeTensions = read(join(root, 'tensions.yaml'))
    const beforeHistory = historyText()
    // The log the check below reads is the real one: the setup above wrote to it.
    expect(beforeHistory.length).toBeGreaterThan(0)

    // The stub's /me authorises the team scope and the personal one, so
    // verifyRemoteStore must SUCCEED (no tolerated error).
    server.setMe({ scopes: [TEAM, 'user:me'] })
    server.seedEngram({ id: 'ENG-2026-10-02-099', scope: 'user:me', status: 'active', data: { statement: 'my remote PERSONALREMOTE note' } })
    // A store passed in at construction: its identity must survive binding.
    const outsideStore = new YamlPrimaryStore(join(root, 'engrams.yaml'))
    const plur = new Plur({ path: root, store: outsideStore })
    plur.bindFolder(work)
    expect(plur.remoteOnlyFolder()?.scope).toBe(TEAM)
    const llm = async () => '[]'
    const pid = personal.id
    const row = { ...personalRow, statement: 'rewritten in the client folder' }

    // Every member of Plur.prototype, with the arguments it is called with.
    // `null` = deliberately not called here, with the reason.
    const CALLS: Record<string, unknown[] | null> = {
      close: null, // called last, below
      extensionProblems: [], countExtensionSlots: ['router'], purgeExtensionSlots: ['router'],
      bindFolder: null, bindFolderPolicy: null, bindFolderUnresolved: null, // change the binding under test
      forFolder: [work], forFolderPolicy: [work, { mode: 'remote-only', scope: TEAM, remoteAllowed: true, source: 'map' }],
      // Session memory manifest (#1657): ids and hashes only, history metadata only.
      recordRecall: [{ session_id: 'ro-session', ids: [pid], query: 'dentist' }], sessionManifest: ['ro-session'], receiptsConfig: [], injectionBudget: [],
      verifyManifest: [{ schema: 'plur/session-manifest/v1', session_id: 'ro-session', actor: 'unidentified', window: { from: null, to: null }, engrams: [{ id: pid, role: 'recalled', record_hash: '0'.repeat(64), content_hash: null }], created_at: '2026-10-27T00:00:00.000Z' }],
      backendSelection: [], provenanceFor: [pid], writeProvenance: [pid], identity: [], setIdentity: ['someone'],
      getScopeMetadata: [TEAM], listScopeMetadata: [], previewAutoRoute: [{ statement: 'x' }], suggestScope: [{ statement: 'x' }],
      getScopeRoutingConfig: [], wouldDeduplicate: [personalRow.statement], dedupScopeFor: [personalRow.statement],
      learn: ['team fact one'], nearDuplicates: ['dentist PERSONALZEBRA'], learnRouted: ['team fact two'],
      deliveryOf: [personalRow], readIdFor: [personalRow], learnAsync: ['team fact three'],
      learnBatch: [[{ statement: 'team batch fact' }]],
      recall: ['dentist PERSONALZEBRA'], recallSemantic: ['dentist PERSONALZEBRA'],
      recallHybrid: ['dentist PERSONALZEBRA'], recallHybridWithMeta: ['dentist PERSONALZEBRA'],
      rerankerSelfEval: [], rerankerEvalStatus: [], embedderStatus: [], resetEmbedder: [],
      rerankerStatus: [], resetReranker: [], similaritySearch: ['dentist PERSONALZEBRA'],
      getById: [pid], rowForChange: [pid], forgottenAmong: [[pid]], tensionsForDisplay: [[]], getByIds: [[pid, pinned.id, 'ENG-PMI-2026-10-01-050']], list: [], ready: [],
      remoteHealthStatePath: [], outboxIdMapPath: [], outboxClaimsDir: [], remoteStoreStatus: [], noteRemoteHostReachable: [baseUrl],
      remoteEndpointTokenConflicts: [], inject: ['dentist PERSONALZEBRA'], injectHybrid: ['dentist PERSONALZEBRA'],
      feedback: [pid, 'positive'], saveMetaEngrams: [[{ ...personalRow, id: 'META-2026-1001-001' }]],
      updateEngram: [row], updateEngramAsync: [row], setPinned: [pid, true], setPinnedAsync: [pid, true],
      listPinned: [], hardTierCap: [], pinnedQuota: [], repairContentHashes: [{ apply: true }],
      forget: [pid], rescope: [pid, 'local'], compact: [], reindex: [], reindexAsync: [], lastIndexError: [], waitForIndex: [], closeIndex: [],
      capture: ['client session'], timeline: [], ingest: ['Always run the team integration checks before merging.'],
      previewPack: [pack], installPack: [pack], updatePack: ['pack-src', { scope: TEAM }], uninstallPack: ['pack-src'], migratePackProjections: [],
      exportPack: [[], join(base, 'export-out'), { name: 'x', version: '1.0', license: 'MIT' }], listPacks: [],
      migratePackIntegrity: [{ dryRun: true }], getStorageRoot: [], sync: [], syncStatus: [], outboxCount: [], listOutbox: [],
      outboxSummary: [], flushOutbox: [{ force: true }], episodeToEngram: [episode.id], getEngramHistory: [pid], associationHistory: [],
      reportFailure: [pid, 'it failed'], status: [], receipt: [], listTensions: [], suppressedTensionPairKeys: [],
      recordTensions: [[{ id_a: pid, id_b: pinned.id, statement_a: 'a', statement_b: 'b', confidence: 0.9, reason: 'x' }]],
      confirmTension: [tensionId], dismissTension: [tensionId], resolveTension: [tensionId, pid], hasUnresolvedTension: [pid],
      getTensionsConfig: [], purgeTensions: [], ignoredDuplicateStores: [], removeDuplicatePrimaryStores: [], configIssues: [], configStatus: [],
      reloadConfigIfChanged: [], persistStores: null, mergeStoresForWriteback: null, persistDismissedScopes: null, // config writers, no engram store access
      registerEnterpriseServer: null, // config writer (development, #1631 B5): registers a server entry in config.yaml
      addStore: [join(base, 'nope.yaml'), 'project:nope'], addRemoteStore: [{ url: 'http://127.0.0.1:9', scope: 'group:nope/x' }],
      verifyRemoteStore: [{ url: baseUrl, token: TOKEN, scope: TEAM }], autoDiscoveryEnabled: [], isDirectoryTrusted: [work],
      trustDirectory: [join(base, 'elsewhere')], untrustDirectory: [join(base, 'elsewhere')], listTrustedDirectories: [],
      coveringTrustedAncestor: [work], resolveFolderPolicy: [work], remoteOnlyFolder: [], listFolders: [],
      folderScopeLock: [], scopeLockProblem: ['global'], teamScopeProblem: ['group:nobody/here'],
      gitScopeSources: [], folderDefaultScope: [work],
      serverSessionLines: [work], checkServerStores: [{ timeoutMs: 100 }],
      listUploadCandidates: [[TEAM]], uploadLocal: [[pid]],
      setFolder: [join(base, 'elsewhere'), { mode: 'off' }], removeFolder: [join(base, 'elsewhere')],
      issueFolderNonce: ['s1', join(base, 'elsewhere'), { mode: 'on' }], endFolderNonceSession: ['s1'],
      autoDiscoverStores: [work], listStores: [], listStoresAsync: [], warmRemoteCaches: [], getWritableRemoteScopes: [],
      remoteEndpointTokenGroups: [], discoverRemoteScopes: [], remoteTokenExpiries: [], checkRemoteHealth: [],
      registerDiscoveredScopes: [], offerableScopes: [], registerScope: ['group:nope/y'], dismissScope: ['group:nope/z'],
      reofferScopes: [], getDismissedScopes: [], persistScopeMetadata: [[]], setSessionScope: [null], adjustSessionScope: [null],
      getSessionScope: [], clearSessionScope: [], trackedSessionScopes: [],
      // Added on development after #1521 (merge of #1521 onto development):
      recallWithMeta: ['dentist PERSONALZEBRA'], outboxClaimsProblem: [], outboxFileProblem: [], queuedElsewhere: [], quarantinedEngrams: [], scopesMissingCovers: [[]], pendingRemoval: [pid], dismissRemoval: null, /* the owner's CLI step; throws when no removal waits */ skippedProjectStores: [work], pendingProjectStores: [work],
      refreshServerScopes: [], heldServerClaims: [], acceptServerClaims: [[]], notNowFolder: [join(base, 'elsewhere'), { nonce: 'not-a-nonce' }],
      // Shared change journal (overhaul W0): beginChange only builds a handle; the rest touch the personal store.
      beginChange: ['test.kind'], undoChange: ['CHG-none'], listChanges: [], getChange: ['CHG-none'], redactChangeJournal: [[pid]],
      // Retrieval and injection overhaul (W1/W5): reads config only.
      injectionSettings: [],
      // Store consolidation (overhaul W6): plan, apply and health read/write the personal store.
      consolidatePlan: [], consolidateApply: [{ kind: 'plur.consolidate.plan', version: 1, plan_id: 'P-1', created_at: '2026-11-10T00:00:00.000Z', updated_at: '2026-11-10T00:00:00.000Z', mode: 'full', threshold: 0.85, seed: '2026-11-10', seed_source: 'date', stats: { rows: 0, eligible: 0, excluded: {}, without_vector: 0, candidate_pairs: 0, clusters_found: 0, mixed_polarity: 0, protected: 0 }, clusters: [], progress: { decided: 0, pending: 0, complete: true, model_calls: 0, model_errors: 0 } }], storeHealth: [], reinforcementOf: [{}],
      // Rescope plans (W7) and enrichment (W10) read and rewrite personal rows.
      planRescope: [], applyRescopePlan: [{ version: 1, kind: 'plur.rescope-plan', created_at: '2026-11-10', considered: 0, items: [], unmapped: { count: 0, ids: [] } }],
      planEnrichment: [{ llm: async () => '[]', model: 'm' }],
      applyEnrichmentPlan: [{ version: 1, kind: 'plur.enrich-plan', created_at: '2026-11-10', enricher: { model: 'm', version: 'v' }, items: [], skipped: { already_enriched: 0, unlabelled: 0 } }],
      // Agent pinning and the pinned set (overhaul D2, D3, W3): requests and the
      // fit report read what the folder may see; approve/reject/audit/apply act
      // on the personal store and are refused.
      setDefaultActor: [undefined], pinPolicyFor: [], pendingPinRequests: [], pinFitReport: [],
      setPinPriority: [pid, 60], approvePinRequest: [pid], rejectPinRequest: [pid], auditPins: [llm],
      applyPinAudit: [{ kind: 'plur.pins.audit', version: 1, created_at: '2026-11-10T00:00:00.000Z', items: [], unanswered: [] }],
      // The write gate (0.25.0): judges a write, reads config only, stores nothing.
      admitWrite: [{ operation: 'learn', statement: 'x' }],
      // Extensions: none is installed here; the lookup reads what recall reads.
      mayRead: [{ id: 'x', scope: 'global', status: 'active' }], forgetMatching: ['PERSONALZEBRA'], suppressions: [], liftSuppression: ['SUP-none'],
      learnUserFacts: [[{ role: 'user', content: 'x' }], { llm: async () => '[]', session_id: 's' }],
      withoutWithheld: [[]], findForChange: ['dentist PERSONALZEBRA'], extensionsOf: [{}], extensionsSettled: [],
      runExtensionJobs: [], callExtension: ['none', 'none'], describeExtensions: [], endExtensionSession: [{ summary: 'x' }], heldDrafts: [], releaseHeldDraft: [personal, { ownerConfirmed: true }], extensionChecks: [], extensionReceiptSections: [],
    }
    const names = Object.getOwnPropertyNames(Plur.prototype).filter(n => n !== 'constructor' && !n.startsWith('_'))
    const getters = names.filter(n => Object.getOwnPropertyDescriptor(Plur.prototype, n)!.get)
    const methods = names.filter(n => !getters.includes(n))
    expect(methods.filter(n => !(n in CALLS)), 'methods with no entry in CALLS').toEqual([])

    // A method may only fail with the remote-only refusal, or with one of these
    // errors, each for the reason given. Anything else (including a timeout)
    // fails the test: an error is not evidence that nothing leaked.
    const EXPECTED_ERRORS: Record<string, RegExp> = {
      rerankerSelfEval: /reranker|PLUR_RERANKER|off/i, // the reranker is off in this fixture
      addRemoteStore: /fetch|connect|ECONNREFUSED|reach|token|failed/i, // points at a closed port on purpose
      registerScope: /not|unknown|authori|scope/i, // the stub /me does not grant that scope
      reportFailure: /not found/i, // the personal row it names is invisible here — the point of the test
      callExtension: /not running here/, // no extension is installed in this fixture
      liftSuppression: /No active suppression/,
      notNowFolder: /nonce/i, // no such nonce was issued: refused before anything is written
    }
    // These must be REFUSED in the folder (with the arguments above: a personal
    // id, a local scope, or a personal-store operation). Every other method
    // must not be refused: a wrong refusal is a failure too.
    const MUST_REFUSE = new Set([
      "listUploadCandidates", "uploadLocal", 'releaseHeldDraft',
      'capture', 'episodeToEngram', 'saveMetaEngrams', 'exportPack', 'recordTensions', 'confirmTension',
      'dismissTension', 'resolveTension', 'purgeTensions', 'compact', 'reindex', 'reindexAsync', 'sync',
      'feedback', 'setPinned', 'setPinnedAsync', 'updateEngram', 'updateEngramAsync', 'forget', 'rescope',
      // A provenance record can carry the statement, kept on this machine (gate review of #1663).
      'writeProvenance',
      // It runs the embedder and reranker models over the corpus (Codex round 5 on #1663).
      'rerankerSelfEval',
      // The change journal holds personal rows in full (overhaul W0).
      'undoChange', 'listChanges', 'getChange', 'redactChangeJournal',
      // Consolidation reads and rewrites personal rows in full (overhaul W6).
      'consolidatePlan', 'consolidateApply', 'storeHealth',
      // Rescope plans and enrichment read personal rows (W7, W10); enrichment sends them to a model.
      'planRescope', 'applyRescopePlan', 'planEnrichment', 'applyEnrichmentPlan',
      // Pin requests, the pin audit and its apply act on the personal store (overhaul D2, W3).
      'approvePinRequest', 'rejectPinRequest', 'auditPins', 'applyPinAudit',
      // Extension slots sit on personal rows.
      'countExtensionSlots', 'purgeExtensionSlots',
      // Reads and retires personal rows.
      'forgetMatching',
      // Mutating local ~/.plur/packs/ and projected-engrams.yaml is refused in remote-only folders.
      'installPack', 'updatePack', 'uninstallPack', 'migratePackProjections',
    ])
    const unexpected: string[] = []
    const leaks: string[] = []
    const check = (name: string, value: unknown) => {
      let text = ''
      try { text = JSON.stringify(value) ?? String(value) } catch { text = String(value) }
      for (const m of MARKERS) if (text.includes(m)) leaks.push(`${name} → ${m}`)
    }
    for (const name of methods) {
      const args = CALLS[name]
      if (!args) continue
      let out: unknown
      try {
        out = await Promise.race([
          (plur as any)[name](...args),
          new Promise(r => setTimeout(() => r('(timed out)'), 20_000)),
        ])
        if (MUST_REFUSE.has(name)) unexpected.push(`${name}: should have been refused, but succeeded`)
      } catch (err) {
        out = (err as Error)?.message ?? String(err)
        if (err instanceof RemoteOnlyWriteError) {
          if (!MUST_REFUSE.has(name)) unexpected.push(`${name}: refused, but it should work in the folder: ${String(out).slice(0, 120)}`)
        } else if (!(EXPECTED_ERRORS[name]?.test(String(out)))) {
          unexpected.push(`${name}: ${String(out).slice(0, 200)}`)
        }
      }
      if (out === '(timed out)') unexpected.push(`${name}: timed out`)
      check(name, out)
    }
    for (const g of getters) {
      const v = (plur as any)[g]
      if (g === 'primaryStore') {
        // The public handle is the store as passed in, by identity, and is not
        // guarded (owner decision 2026-10-02, re-audit 3 R3-1). PLUR's own
        // paths go through the guarded internal access, checked here instead.
        expect(v).toBe(outsideStore)
        check('internal store.load', await (plur as any)._primaryStore.load())
        check('internal store.loadCached', await (plur as any)._primaryStore.loadCached())
      } else check(g, v)
    }
    await backgroundPushesSettled(root).catch(() => {})
    expect(leaks).toEqual([])
    // The personal url store on the team's host was not touched.
    const remote = server.getEngram('ENG-2026-10-02-099')!
    expect(remote.status).toBe('active')
    expect((remote.data as any).pinned).not.toBe(true)
    expect(unexpected, 'methods that failed for a reason other than the remote-only refusal').toEqual([])
    // Queued rows are real queued saves: active, in the team scope, marked for this folder.
    for (const r of primaryRows().filter(x => x.structured_data?._outbox)) {
      expect(r.status, r.id).toBe('active')
      expect(r.scope, r.id).toBe(TEAM)
      expect(r.structured_data._outbox.remote_only, r.id).toBe(true)
      expect(r.structured_data._outbox.remote_only_folder, r.id).toBe(work)
    }
    // The history log gained no personal text.
    const addedHistory = historyText().slice(beforeHistory.length)
    for (const m of MARKERS) expect(addedHistory.includes(m), `the history log gained ${m}`).toBe(false)
    expect(JSON.stringify(permanent())).toBe(beforePermanent)
    expect(read(secondary)).toBe(beforeSecondary)
    expect(read(join(root, 'episodes.yaml'))).toBe(beforeEpisodes)
    expect(read(join(root, 'tensions.yaml'))).toBe(beforeTensions)
    plur.close()
  }, 600_000)
})

describe('a queued remote-only save, acted on from outside the folder', () => {
  it('stays a well-formed queued save after every mutator, unless it is deleted', async () => {
    rmSync(root, { recursive: true, force: true }); mkdirSync(root, { recursive: true })
    writeFileSync(join(root, 'config.yaml'), yaml.dump({
      index: false, embeddings: { enabled: false },
      stores: [
        { url: baseUrl, token: TOKEN, scope: TEAM, shared: true, readonly: false, sensitivity: { forbid: ['infra'] } },
        { url: baseUrl, token: TOKEN, scope: 'group:acme/other', shared: true, readonly: false },
        { url: baseUrl, token: TOKEN, scope: 'user:me', readonly: false },
        { url: baseUrl, token: TOKEN, scope: 'global', readonly: false },
      ],
    }))
    writeFileSync(join(root, 'folders.yaml'), yaml.dump({ version: 1, folders: [{ path: work, plur: 'remote-only', scope: TEAM }] }))
    const bound = new Plur({ path: root }); bound.bindFolder(work)
    server.reset()
    server.appendErrorResponse = { status: 503, body: 'down' }
    const q = await bound.learnRouted('to release the client app run the release script', { type: 'procedural' })
    await backgroundPushesSettled(root)
    const outside = new Plur({ path: root })
    const personal = await outside.learn('a personal winner', { scope: 'global' })
    const row = () => storeRows(root).find(r => r.id === q.id)
    const tries: Array<[string, () => Promise<unknown>]> = [
      ['update to global', () => outside.updateEngram({ ...row(), scope: 'global' })],
      ['update to local', () => outside.updateEngram({ ...row(), scope: 'local' })],
      ['update to user:me', () => outside.updateEngram({ ...row(), scope: 'user:me' })],
      ['retarget to another team', () => outside.updateEngram({ ...row(), scope: 'group:acme/other' })],
      ['retire by update', () => outside.updateEngram({ ...row(), status: 'retired' })],
      ['strip the queue entry', () => outside.updateEngram({ ...row(), structured_data: {} })],
      ['rescope local', () => outside.rescope(q.id, 'local')],
      ['procedure evolution', () => outside.reportFailure(q.id, 'failed', async () => 'ssh to 139.59.155.82 then run the release script')],
      ['tension resolve', async () => {
        const rec = await outside.recordTensions([{ id_a: personal.id, id_b: q.id, statement_a: 'a', statement_b: 'b', confidence: 0.9, reason: 'x' }])
        return outside.resolveTension(rec.records[0].id, personal.id)
      }],
      ['pin', () => outside.setPinned(q.id, true)],
      ['feedback', () => outside.feedback(q.id, 'negative')],
    ]
    for (const [label, fn] of tries) {
      await fn().catch(() => {})
      const r = row()
      expect(r, `${label}: the row disappeared without a forget or delivery`).toBeDefined()
      expect(r.status, label).toBe('active')
      expect(r.scope, label).toBe(TEAM)
      expect(r.structured_data?._outbox?.remote_only, label).toBe(true)
      expect(r.structured_data?._outbox?.target_scope, label).toBe(TEAM)
    }
    await outside.forget(q.id, 'done', { store: 'primary', force: true }).catch(() => {})
    expect(row(), 'forget deletes it outright').toBeUndefined()
  }, 120_000)
})
