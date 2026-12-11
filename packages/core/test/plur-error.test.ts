import { describe, it, expect } from 'vitest'
import {
  PlurError,
  RemoteOnlyWriteError,
  OwnerGateError,
  InstructionWriteRefused,
  ScopeConflictError,
  WriteRefusedError,
  ExtensionRefusedError,
  ExtensionLlmError,
  ExtensionNotAllowedError,
  PersonalScopeTakenError,
  SignInHeldError,
  EngramStoreUnreadableError,
  EngramStoreShrinkError,
  ChangeJournalError,
  ChangeJournalUnsupportedError,
  ChangeNotFoundError,
  ChangeAlreadyUndoneError,
  ChangeConflictError,
  ChangeRedactedError,
  FolderMapError,
  PinDeniedError,
  ConfigUnreadableError,
  ConfigInvalidError,
  ConsolidateError,
  ConsolidateApplyDisabledError,
  ConsolidateTrialRequiredError,
  ConsolidatePlanInvalidError,
  AddRemoteStoreError,
  ForgetNeedsOwnerError,
  ReadonlyStoreError,
  RemoteHttpError,
  TokenEnvUnsetError,
  LockedMemoryError,
  SyncJoinNeededError,
  StructuredDataError,
} from '../src/index.js'
import { StoreWriteConflictError } from '../src/store-additions.js'
import {
  RemoteConfigurationError,
  RemoteRequestError,
  InsecureTransportError,
  RemoteRedirectError,
} from '../src/store/authenticated-fetch.js'
import {
  RemoteTimeoutError,
  RemoteAbortedError,
  PrivateEngramNotSentError,
  FileStoreEngramNotSentError,
  DraftNotAcceptedError,
  RemoteProtocolError,
} from '../src/store/remote-errors.js'
import { classifyRemoteFailure } from '../src/remote-failure.js'
import { PackRegistryUnreadableError } from '../src/packs/registry.js'
import { RecordStoreUnreadableError } from '../src/engrams.js'
import { HeldRecoveryUnreadableError } from '../src/sync-held.js'
import { SyncStoreUnreadableError } from '../src/sync.js'
import { LockLostError } from '../src/store/async-lock.js'

describe('PlurError hierarchy', () => {
  it('constructs PlurError directly with code, name, message, and cause', () => {
    const cause = new Error('root cause')
    const err = new PlurError('scope_conflict', 'boom', { cause })
    expect(err).toBeInstanceOf(Error)
    expect(err).toBeInstanceOf(PlurError)
    expect(err.code).toBe('scope_conflict')
    expect(err.name).toBe('PlurError')
    expect(err.message).toBe('boom')
    expect(err.cause).toBe(cause)
  })

  it('all domain error subclasses inherit from PlurError with stable codes and names', () => {
    const cases: Array<[Error, string, string]> = [
      [new RemoteOnlyWriteError('/tmp/r', 'team:a', 'user:me', 'private'), 'RemoteOnlyWriteError', 'remote-only'],
      [new StoreWriteConflictError('conflict'), 'StoreWriteConflictError', 'store_write_conflict'],
      [new OwnerGateError({ ok: false, reason: 'no-terminal', code: 'owner-terminal-required', message: 'need tty' }), 'OwnerGateError', 'owner-terminal-required'],
      [new InstructionWriteRefused('refused'), 'InstructionWriteRefused', 'PLUR_REFUSED'],
      [new ScopeConflictError('team:a', ['https://a', 'https://b']), 'ScopeConflictError', 'scope_conflict'],
      [new WriteRefusedError({ ok: false, code: 'credential', reason: 'secret detected' }), 'WriteRefusedError', 'credential'],
      [new ExtensionRefusedError('ext', 'save', 'nope'), 'ExtensionRefusedError', 'extension_refused'],
      [new ExtensionLlmError('budget', 'ext', 'over cap'), 'ExtensionLlmError', 'budget'],
      [new ExtensionNotAllowedError('ext', 'delete'), 'ExtensionNotAllowedError', 'extension_not_allowed'],
      [new PackRegistryUnreadableError('/tmp/registry.yaml', 'bad yaml'), 'PackRegistryUnreadableError', 'pack_registry_unreadable'],
      [new PersonalScopeTakenError('taken', 'user:a', [], false), 'PersonalScopeTakenError', 'personal_scope_taken'],
      [new SignInHeldError('held'), 'SignInHeldError', 'sign_in_held'],
      [new EngramStoreUnreadableError('/tmp/e.yaml', 'parse'), 'EngramStoreUnreadableError', 'engram_store_unreadable'],
      [new RecordStoreUnreadableError('/tmp/r.yaml', 'parse'), 'RecordStoreUnreadableError', 'record_store_unreadable'],
      [new EngramStoreShrinkError('/tmp/e.yaml', 10, 2), 'EngramStoreShrinkError', 'engram_store_shrink'],
      [new ChangeJournalError('cj'), 'ChangeJournalError', 'change_journal'],
      [new ChangeJournalUnsupportedError('unsupported'), 'ChangeJournalUnsupportedError', 'change_journal_unsupported'],
      [new ChangeNotFoundError('CHG-1'), 'ChangeNotFoundError', 'change_not_found'],
      [new ChangeAlreadyUndoneError('CHG-1', 'CHG-2'), 'ChangeAlreadyUndoneError', 'change_already_undone'],
      [new ChangeConflictError('CHG-1', [{ id: 'ENG-1', expected: 'present', found: 'changed' }]), 'ChangeConflictError', 'change_conflict'],
      [new ChangeRedactedError('CHG-1', ['ENG-1']), 'ChangeRedactedError', 'change_redacted'],
      [new FolderMapError('malformed', 'bad map'), 'FolderMapError', 'malformed'],
      [new PinDeniedError('ENG-1', 'pin'), 'PinDeniedError', 'pin_denied'],
      [new ConfigUnreadableError('/tmp/config.yaml', 'is bad'), 'ConfigUnreadableError', 'config_unreadable'],
      [new ConfigUnreadableError('/tmp/config.yaml', 'denied', 'EACCES'), 'ConfigUnreadableError', 'EACCES'],
      [new ConfigInvalidError('/tmp/config.yaml', [{ key: 'a', reason: 'bad', value_type: 'string', effect: 'ignored' }]), 'ConfigInvalidError', 'config_invalid'],
      [new HeldRecoveryUnreadableError('/tmp/h.json', 'bad json'), 'HeldRecoveryUnreadableError', 'held_recovery_unreadable'],
      [new ConsolidateError('c'), 'ConsolidateError', 'consolidate'],
      [new ConsolidateApplyDisabledError(), 'ConsolidateApplyDisabledError', 'consolidate_apply_disabled'],
      [new ConsolidateTrialRequiredError('P-1'), 'ConsolidateTrialRequiredError', 'consolidate_trial_required'],
      [new ConsolidatePlanInvalidError('invalid'), 'ConsolidatePlanInvalidError', 'consolidate_plan_invalid'],
      [new AddRemoteStoreError('invalid_url', 'bad url'), 'AddRemoteStoreError', 'invalid_url'],
      [new ForgetNeedsOwnerError('too many', 'would touch 20'), 'ForgetNeedsOwnerError', 'owner-needed'],
      [new SyncStoreUnreadableError('/tmp/engrams.yaml'), 'SyncStoreUnreadableError', 'sync_store_unreadable'],
      [new ReadonlyStoreError(), 'ReadonlyStoreError', 'readonly_store'],
      [new RemoteConfigurationError('bad cfg'), 'RemoteConfigurationError', 'remote_configuration'],
      [new RemoteRequestError('https://example.test'), 'RemoteRequestError', 'remote_request'],
      [new InsecureTransportError('http://example.test'), 'InsecureTransportError', 'insecure_transport'],
      [new RemoteRedirectError('https://a.test', 'https://b.test'), 'RemoteRedirectError', 'remote_redirect'],
      [new LockLostError('/tmp/engrams.yaml.lock'), 'LockLostError', 'lock_lost'],
      [new RemoteTimeoutError('https://example.test', 1000), 'RemoteTimeoutError', 'remote_timeout'],
      [new RemoteAbortedError('https://example.test'), 'RemoteAbortedError', 'remote_aborted'],
      [new PrivateEngramNotSentError('ENG-1'), 'PrivateEngramNotSentError', 'private_engram_not_sent'],
      [new FileStoreEngramNotSentError('ENG-1'), 'FileStoreEngramNotSentError', 'file_store_engram_not_sent'],
      [new DraftNotAcceptedError('ENG-1', 'https://example.test'), 'DraftNotAcceptedError', 'draft_not_accepted'],
      [new RemoteHttpError(503, 'down'), 'RemoteHttpError', 'remote_http'],
      [new RemoteHttpError(409, 'conflict', 'idempotency_conflict'), 'RemoteHttpError', 'idempotency_conflict'],
      [new RemoteProtocolError('bad payload'), 'RemoteProtocolError', 'remote_protocol'],
      [new TokenEnvUnsetError('PLUR_TOKEN', 'team:a'), 'TokenEnvUnsetError', 'token_env_unset'],
      [new LockedMemoryError('ENG-1', 'forgetting it', 'plur forget ENG-1'), 'LockedMemoryError', 'memory-locked'],
      [new SyncJoinNeededError('/tmp/store', 'https://example.test/repo.git'), 'SyncJoinNeededError', 'sync_join_needed'],
    ]

    for (const [err, expectedName, expectedCode] of cases) {
      expect(err, `${expectedName} instanceof Error`).toBeInstanceOf(Error)
      expect(err, `${expectedName} instanceof PlurError`).toBeInstanceOf(PlurError)
      expect(err.name).toBe(expectedName)
      expect((err as PlurError).code).toBe(expectedCode)
    }
  })

  it('preserves RemoteHttpError classification when server returns no error code', () => {
    const noCode = new RemoteHttpError(503, 'Service unavailable')
    expect(noCode.code).toBe('remote_http')
    expect(noCode.serverCode).toBeUndefined()
    expect(classifyRemoteFailure(noCode)).toEqual({ kind: 'unavailable', status: 503 })

    const withCode = new RemoteHttpError(409, 'Conflict', 'key_reuse')
    expect(withCode.code).toBe('key_reuse')
    expect(withCode.serverCode).toBe('key_reuse')
    expect(classifyRemoteFailure(withCode)).toEqual({ kind: 'key_conflict', status: 409, code: 'key_reuse' })
  })

  it('keeps StructuredDataError as a TypeError subclass', () => {
    const err = new StructuredDataError('bad structured_data')
    expect(err).toBeInstanceOf(TypeError)
    expect(err).toBeInstanceOf(Error)
    expect(err.name).toBe('StructuredDataError')
  })
})
