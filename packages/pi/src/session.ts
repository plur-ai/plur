/**
 * PLUR for one session of a coding tool, in the folder that session works in.
 * Follows packages/opencode: the folder map decides whether memory is on and
 * in which scope, and an undecided folder gets PLUR's question once. The Cline
 * plugin bundles this file too.
 * @module
 */
import { resolve } from 'node:path'
import {
  allowBackgroundModelLoad, DEADLINE_MISSED, findProjectConfigPath, folderAskOnce, loadConfig, Plur, PLUR_MEMORY_INSTRUCTIONS,
  projectRemoteRefusalNotice, projectRemoteSuppressedNotice, projectRemoteWithheldNotice, readProjectConfigFromPath,
  resolveProjectRemoteFromConfig, semanticSearchNotice, sessionSettings, withDeadline, type FolderPolicy,
} from '@plur-ai/core'
import { memoriesFor, messageOf, reporter, type Open, type Opened } from '../../ai-sdk/src/shared/memory.js'
import { folderAskReminder, plurOnPath, PLUR_CLI_MISSING } from '../../opencode/src/ask.js'
import { learnFromTurn, learnFromUserText } from '../../opencode/src/learn.js'
import { folderPolicy, resolveTrustedScope } from '../../opencode/src/scope.js'

export interface SessionOptions {
  /** The tool's name, kept as the source of what is learned. */
  host: string
  folder: string
  sessionId: string
  /** How long a prompt may wait for its memories, in milliseconds. */
  deadline: number
  warn(message: string): void
}

/**
 * Nothing is ever recalled or saved in a folder that is off or undecided, and
 * a failing store never stops the agent.
 */
export class SessionMemory {
  private plur?: Plur
  private warn: (message: string) => void
  private jobs: Promise<void> = Promise.resolve()
  private question?: string
  private asked = 0
  private cliMissing = false

  constructor(private options: SessionOptions) {
    const report = reporter(options.warn)
    this.warn = message => report(message, message)
    allowBackgroundModelLoad(true)
  }

  /** For the tools: core with this folder's settings, or null unless memory is on here. */
  readonly open: Open = () => {
    const { policy, opened } = this.look()
    return policy.mode === 'on' || policy.mode === 'remote-only' ? opened : null
  }

  /** What the model gets with a user message: memories, or the question about this folder. A failure is an empty answer and a warning. */
  async promptFor(message: string): Promise<string> {
    try {
      const { policy, opened } = this.look()
      if (policy.mode === 'off') return ''
      if (policy.mode === 'ask') return this.ask(policy, opened.plur, message)
      const pending = memoriesFor(opened, message)
      pending.catch(() => {})
      const block = await withDeadline(pending, this.options.deadline)
      if (block === DEADLINE_MISSED) this.warn(`loading memories took more than ${this.options.deadline} ms; this message goes on without them`)
      return [
        // An untrusted .plur.yaml: memories load without its settings, and the question comes with them.
        policy.reason === 'untrusted-plur-yaml' && plurOnPath() ? this.ask(policy, opened.plur, message) : '',
        semanticSearchNotice(this.options.sessionId),
        PLUR_MEMORY_INSTRUCTIONS,
        block === DEADLINE_MISSED ? '' : block,
      ].filter(Boolean).join('\n\n')
    } catch (err) {
      this.warn(`loading memories failed: ${messageOf(err)}`)
      return ''
    }
  }

  /** Save corrections in what the user wrote. Runs in the background. */
  learnFromUser(text: string): void {
    this.learn(plur => learnFromUserText(plur, text))
  }

  /** Save what a finished reply reports as learned. Runs in the background. */
  learnFromReply(text: string): void {
    this.learn(plur => learnFromTurn(plur, [text]))
  }

  /** Wait for what is still being saved, then let go of the store. */
  async close(): Promise<void> {
    await this.jobs
    if (this.asked) this.plur?.endFolderNonceSession(this.options.sessionId)
    this.plur?.close()
    this.plur = undefined
  }

  /** The folder's decision and settings as they are now. */
  private look(): { policy: FolderPolicy; opened: Opened } {
    const { folder } = this.options
    const plur = (this.plur ??= new Plur({ cwd: folder, autoDiscover: false, actor: 'agent' }))
    const policy = folderPolicy(plur, folder, this.warn)
    if (policy.mode !== 'on') return { policy, opened: { plur, scope: policy.scope } }
    const path = findProjectConfigPath(folder)
    const config = readProjectConfigFromPath(path)
    const remote = resolveProjectRemoteFromConfig(plur, config, path)
    if (remote.refusedFrom) this.warn(projectRemoteRefusalNotice(remote.refusedFrom, plur.storageRoot))
    else if (remote.withheldUrl) this.warn(projectRemoteWithheldNotice(remote.withheldUrl))
    const suppressed = projectRemoteSuppressedNotice(policy, folder, plur.storageRoot)
    if (suppressed) this.warn(suppressed)
    const settings = sessionSettings(policy, resolveTrustedScope(plur, config, path, this.warn))
    return { policy, opened: { plur, ...settings, remoteProject: remote.remoteProject } }
  }

  /** PLUR's question with the first message, a reminder of its commands with the next one, then nothing. */
  private ask(policy: FolderPolicy, plur: Plur, prompt: string): string {
    const unreadable = policy.reason === 'malformed-map' || policy.reason === 'resolver-error'
    if (this.asked === 0 && !unreadable && !plurOnPath()) return this.installHint()
    if (this.asked === 0) this.question = this.newQuestion(policy, plur, prompt)
    const turn = this.asked++
    if (turn === 2) plur.endFolderNonceSession(this.options.sessionId)
    if (!this.question || turn > 1) return ''
    return turn === 0 ? this.question : folderAskReminder(this.question)
  }

  /** Said once: the question's commands need the `plur` command. */
  private installHint(): string {
    const said = this.cliMissing
    this.cliMissing = true
    return said ? '' : PLUR_CLI_MISSING
  }

  private newQuestion(policy: FolderPolicy, plur: Plur, prompt: string): string | undefined {
    const { folder, sessionId } = this.options
    return folderAskOnce({
      dir: folder, policy, sessionId, root: plur.storageRoot, plur, prompt, claim: () => true, bindSession: true, commandSession: true,
      host: { pid: process.pid, startedAt: Date.now() - process.uptime() * 1000 },
    }) ?? undefined
  }

  /** One write after the other, each only while the folder is still on. */
  private learn(work: (plur: object) => Promise<void>): void {
    const { host } = this.options
    const isOn = () => this.look().policy.mode === 'on'
    try {
      // What was said while memory was off is not saved later.
      if (!isOn()) return
    } catch (err) {
      return this.warn(`saving a memory failed: ${messageOf(err)}`)
    }
    this.jobs = this.jobs.then(async () => {
      const { opened } = this.look()
      const { auto_learn } = loadConfig(resolve(opened.plur.storageRoot, 'config.yaml'))
      await work({
        config: { auto_learn },
        learnRouted: (statement: string, context: { source: string }) => {
          const now = this.look()
          if (now.policy.mode !== 'on') throw new Error('memory was turned off here meanwhile')
          const { plur, scope, domain } = now.opened
          return plur.learnRouted(statement, { ...context, scope, domain, source: context.source.replace(/^opencode/, host) })
        },
      })
    }).catch(err => this.warn(`saving a memory failed: ${messageOf(err)}`))
  }
}
