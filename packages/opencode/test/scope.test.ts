import { describe, it, expect, vi } from 'vitest'
import { folderPolicy, resolveTrustedScope } from '../src/scope.js'

describe('resolveTrustedScope (pure function)', () => {
  const warn = () => {}

  it('returns {} when the project config has neither scope nor domain', () => {
    const plur = { isDirectoryTrusted: () => { throw new Error('must not be called') } }
    expect(resolveTrustedScope(plur, {}, '/repo/.plur.yaml', warn)).toEqual({})
  })

  it('returns {} and warns when configPath is trusted but null (defensive — should not happen in practice)', () => {
    const messages: string[] = []
    const plur = { isDirectoryTrusted: () => true }
    const result = resolveTrustedScope(plur, { scope: 'global' }, null, (m) => messages.push(m))
    expect(result).toEqual({})
    expect(messages.length).toBe(1)
  })

  it('adopts scope/domain when the config file\'s directory is trusted', () => {
    const plur = { isDirectoryTrusted: vi.fn().mockReturnValue(true) }
    const result = resolveTrustedScope(plur, { scope: 'group:acme/eng', domain: 'acme.eng' }, '/repo/.plur.yaml', warn)
    expect(result).toEqual({ scope: 'group:acme/eng', domain: 'acme.eng' })
    expect(plur.isDirectoryTrusted).toHaveBeenCalledWith('/repo')
  })

  it('drops scope/domain and warns (naming the file, scope, and trust command) when untrusted', () => {
    const messages: string[] = []
    const plur = { isDirectoryTrusted: () => false }
    const result = resolveTrustedScope(plur, { scope: 'group:acme/eng' }, '/repo/.plur.yaml', (m) => messages.push(m))
    expect(result).toEqual({})
    expect(messages[0]).toContain('/repo/.plur.yaml')
    expect(messages[0]).toContain('group:acme/eng')
    expect(messages[0]).toContain('plur trust /repo')
  })
})

describe('folderPolicy', () => {
  it('a resolver that throws fails safe to ask with a notice and binds unresolved', () => {
    const messages: string[] = []
    const bindFolderUnresolved = vi.fn()
    const decision = folderPolicy({
      resolveFolderPolicy: () => { throw new Error('boom') },
      bindFolderPolicy: vi.fn(),
      bindFolderUnresolved,
    }, '/repo', (m) => messages.push(m))
    expect(decision).toEqual({ mode: 'ask', remoteAllowed: false, source: 'default', reason: 'resolver-error' })
    expect(messages).toHaveLength(1)
    expect(messages[0]).toContain('boom')
    expect(messages[0]).toContain('memory is off here')
    expect(bindFolderUnresolved).toHaveBeenCalledWith('/repo', 'boom')
  })
})
