import { embeddingSearch } from '../embeddings.js'
import { searchEngrams } from '../fts.js'
import { rrfMergeEngrams } from '../hybrid-search.js'
import type { Plur } from '../index.js'
import { settleBy } from '../remote-recall.js'
import type { Engram } from '../schemas/engram.js'
import type { LlmFunction, RecallOptions } from '../types.js'
import { asksForAdvice, extractUserFacts, USER_FACT_TAG, type ConversationTurn } from '../user-facts.js'

/** How many facts about the user one search adds to its candidates. */
const FACTS_PER_SEARCH = 10

export interface UserFactsMethods {
  /**
   * Save the durable facts about the user that `llm` finds in a conversation,
   * each linked to `session_id`. Does nothing, and asks no model, unless the
   * owner set `user_facts: true`. Scope `global` unless one is given.
   */
  learnUserFacts(turns: readonly ConversationTurn[], options: { llm: LlmFunction; session_id: string; scope?: string }): Promise<Engram[]>

  /** A question that asks for advice rarely shares words with what the user once said about themselves, so those facts are searched apart and fused in. */
  /** @internal */ _withUserFacts(query: string, found: Engram[], options: RecallOptions | undefined, limit: number, deadlineAt: number): Promise<Engram[]>
}

export const userFactsMethods: UserFactsMethods & ThisType<Plur> = {
  async learnUserFacts(turns: readonly ConversationTurn[], options: { llm: LlmFunction; session_id: string; scope?: string }): Promise<Engram[]> {
    this._assertWritable()
    this.reloadConfigIfChanged()
    if (this.config.user_facts !== true) return []
    const session = options.session_id.trim()
    if (!session) throw new TypeError('plur.learnUserFacts: session_id is required, so that each fact names the conversation it came from')
    const saved: Engram[] = []
    for (const fact of await extractUserFacts(turns, options.llm)) {
      saved.push(await this.learn(fact, {
        scope: options.scope ?? 'global', source: `session:${session}`, session_id: session, tags: [USER_FACT_TAG], claim_class: 'inferred',
      }))
    }
    return saved
  },

  async _withUserFacts(query: string, found: Engram[], options: RecallOptions | undefined, limit: number, deadlineAt: number): Promise<Engram[]> {
    if (!(options?.user_facts ?? this.config.user_facts === true) || this._remoteOnly || !asksForAdvice(query)) return found
    const search = async (): Promise<Engram[]> => {
      const facts = (await this._filterEngrams({ ...options, domain: undefined })).filter(e => e.tags?.includes(USER_FACT_TAG))
      const near = await embeddingSearch(facts, query, FACTS_PER_SEARCH, this.paths.root)
      const ranked = near.length > 0 ? near : searchEngrams(facts, query, FACTS_PER_SEARCH)
      // Without a meaning model nothing may match; then the newest facts stand in.
      return ranked.length > 0 ? ranked : facts.slice(-FACTS_PER_SEARCH).reverse()
    }
    const facts = await settleBy(search(), deadlineAt)
    return facts.done && facts.value?.length ? rrfMergeEngrams([found, facts.value]).slice(0, limit) : found
  },
}
