import { join } from 'node:path'
import {
  commandFolderPolicy, extractSelfReportedLearnings, loadConfig, memoryRefusal, Plur, PLUR_MEMORY_INSTRUCTIONS, workspaceFolderScope,
} from '@plur-ai/core'
import { learn, memoriesFor, messageOf, reporter, type Open, type Opened } from './memory.js'

export interface MemoryOptions {
  /** Where memories are read from and saved to. Personal memories are read as well. */
  scope?: string
  /** PLUR storage directory. Default: `PLUR_PATH`, then `~/.plur`. */
  plurPath?: string
}

export interface LoadOptions extends MemoryOptions {
  /** Token budget for the memories. Default: `injection_budget` in config.yaml. */
  budget?: number
  /** Ask the model to report what it learned, and save it, marked as inferred. Off by default. */
  capture?: boolean
}

const autoLearn = (plur: Plur) => loadConfig(join(plur.storageRoot, 'config.yaml')).auto_learn !== false

/**
 * PLUR in an app a developer writes: the developer sets the scope, the folder
 * the app runs in decides whether memory is on. Where it is not on, nothing is
 * ever recalled or saved, and a failing store never stops the agent.
 */
export class AppMemory {
  private plur?: Plur
  private report: (about: string, message: string) => void

  constructor(private host: string, private options: LoadOptions) {
    this.report = reporter(message => console.warn(`[plur-${host}] ${message}`))
  }

  readonly open: Open = () => {
    // No store discovery: creating an adapter should not change config.yaml.
    const plur = (this.plur ??= new Plur({ path: this.options.plurPath, autoDiscover: false, actor: 'agent', configExtensions: true }))
    // Core's rule for a process started in a folder, asked as an agent: the
    // owner being at the terminal does not decide for a model.
    const refusal = memoryRefusal({ root: plur.storageRoot, env: { ...process.env, PLUR_ACTOR: 'agent' } })
    if (refusal) {
      this.report('folder', refusal.code === 'folder-undecided'
        ? `PLUR memory is off in ${JSON.stringify(refusal.folder)}: there is no decision for this folder yet. To turn it on, run in a terminal: ${
          refusal.commands?.join(' and ') ?? 'plur folders set <folder> --on'}`
        : refusal.message)
      return null
    }
    const policyOf = (dir: string) => plur.resolveFolderPolicy(dir, { readOnly: true })
    const { dir, policy } = commandFolderPolicy(policyOf)
    plur.bindFolderPolicy(dir, policy)
    const session = `plur:${this.host}-folder`
    plur.setSessionScope(workspaceFolderScope([dir], policyOf), { session })
    return { plur, scope: this.options.scope, session }
  }

  /** What to add to the system prompt for a user message; '' where memory is off or PLUR fails. */
  promptFor(message: string): Promise<string> {
    return this.use('loading memories', '', async opened => [
      ...(this.options.capture && autoLearn(opened.plur) ? [PLUR_MEMORY_INSTRUCTIONS] : []),
      await memoriesFor(opened, message, this.options.budget),
    ].filter(Boolean).join('\n\n'))
  }

  /** With `capture`, save what a reply reports as learned. */
  async capture(reply: string): Promise<void> {
    const statements = this.options.capture ? extractSelfReportedLearnings({ role: 'assistant', content: reply }) : []
    if (!statements.length) return
    await this.use('capture', undefined, async opened => {
      if (!autoLearn(opened.plur)) return
      for (const statement of statements) {
        await learn(opened, statement, {
          source: `${this.host}:capture`,
          rationale: "Reported by the agent's model as learned",
          claim_class: 'inferred',
        })
      }
    })
  }

  private async use<T>(what: string, otherwise: T, work: (opened: Opened) => Promise<T>): Promise<T> {
    try {
      const opened = this.open()
      return opened ? await work(opened) : otherwise
    } catch (err) {
      this.report(what, `PLUR ${what} failed: ${messageOf(err)}`)
      return otherwise
    }
  }
}
