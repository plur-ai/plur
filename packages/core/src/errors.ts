/**
 * Base error class and stable error-code union for PLUR domain errors.
 *
 * Subclasses preserve their existing class names, `instanceof` checks, `.name`,
 * `.message`, and custom properties while sharing `instanceof PlurError` and a
 * stable machine-readable `.code`.
 */
export type PlurErrorCode =
  | 'remote-only'
  | 'folder_map_changed'
  | 'store_write_conflict'
  | 'owner_gate'
  | 'PLUR_REFUSED'
  | 'scope_conflict'
  | 'write_refused'
  | 'extension_refused'
  | 'extension_llm'
  | 'extension_not_allowed'
  | 'pack_registry_unreadable'
  | 'personal_scope_taken'
  | 'sign_in_held'
  | 'engram_store_unreadable'
  | 'record_store_unreadable'
  | 'engram_store_shrink'
  | 'change_journal'
  | 'change_journal_unsupported'
  | 'change_not_found'
  | 'change_already_undone'
  | 'change_conflict'
  | 'change_redacted'
  | 'folder_map'
  | 'pin_denied'
  | 'config_unreadable'
  | 'config_invalid'
  | 'held_recovery_unreadable'
  | 'consolidate'
  | 'consolidate_apply_disabled'
  | 'consolidate_trial_required'
  | 'consolidate_plan_invalid'
  | 'add_remote_store'
  | 'owner-needed'
  | 'sync_store_unreadable'
  | 'readonly_store'
  | 'remote_configuration'
  | 'remote_request'
  | 'insecure_transport'
  | 'remote_redirect'
  | 'lock_lost'
  | 'remote_timeout'
  | 'remote_aborted'
  | 'private_engram_not_sent'
  | 'file_store_engram_not_sent'
  | 'draft_not_accepted'
  | 'remote_http'
  | 'remote_protocol'
  | 'token_env_unset'
  | 'memory-locked'
  | 'sync_join_needed'
  | 'fixed_folder_binding'
  | 'strict_learn_incomplete'
  | (string & {})

export class PlurError extends Error {
  readonly code: PlurErrorCode

  constructor(code: PlurErrorCode, message: string, options?: ErrorOptions) {
    super(message, options)
    this.code = code
    this.name = new.target.name
  }
}
