// LRN-11: Facts about me taken from a conversation are saved only when I turned
// that on, and each names the conversation it came from.
//
// The same conversation, with a stand-in model that always finds two facts, with
// the setting absent, set to false, and set to true (`user_facts` in
// config.yaml). Through the engine call an app makes and `plur ingest --session`.
// Off means no file of the store holds a fact.
import { chmodSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { filesContaining } from '../helpers/every-way-of-saving.js'
import { pathHarness, type PathHarness } from '../helpers/surface-paths.js'
import { tempStore, type TempStore } from '../helpers/store.js'

const FACTS = ['The user commutes 40 minutes by ospreymarker train', 'The user is learning heronmarker Dutch']
const TURNS = [{ role: 'user', content: 'My train takes 40 minutes, and my Dutch lesson is tonight.' }, { role: 'assistant', content: 'Good luck!' }]
const CONVERSATION = 'conversation-7431'

describe('LRN-11 facts about me are saved only when I turned that on, and name their conversation', () => {
  let s: TempStore | undefined
  let h: PathHarness | undefined
  afterEach(async () => { await h?.close(); h = undefined; s?.cleanup(); s = undefined })

  const WAYS: Record<string, () => Promise<string>> = {
    'learnUserFacts()': async () => {
      const plur = s!.plur as unknown as { learnUserFacts?: (turns: unknown, o: unknown) => Promise<unknown> }
      if (!plur.learnUserFacts) return 'this PLUR has no learnUserFacts()'
      return JSON.stringify(await plur.learnUserFacts(TURNS, { llm: async () => JSON.stringify(FACTS), session_id: CONVERSATION }))
    },
    'plur ingest --session': async () => {
      const model = join(h!.workdir, 'model.sh')
      writeFileSync(model, `#!/bin/sh\ncat > /dev/null\nprintf '%s' '${JSON.stringify(FACTS)}'\n`)
      chmodSync(model, 0o755)
      const r = await h!.cli(['ingest', '--session', CONVERSATION, '--llm-cmd', model], { input: TURNS.map(t => `${t.role}: ${t.content}`).join('\n') })
      return `exit ${r.status}: ${r.stdout}${r.stderr}`
    },
  }
  for (const [name, save] of Object.entries(WAYS)) {
    it(name, async () => {
      for (const setting of ['', 'user_facts: false\n', 'user_facts: true\n']) {
        s = await tempStore({ config: `backend: yaml\n${setting}` })
        h = await pathHarness(s)
        const said = await save()
        const kept = filesContaining(s.dir, 'ospreymarker')
        if (setting !== 'user_facts: true\n') {
          expect(kept, `${name} saved facts about me from a conversation, and I had not turned that on (config: "${setting.trim() || 'nothing set'}"); kept in ${kept.join(', ')}`).toEqual([])
        } else {
          const rows = (await s.plur.list()).filter(e => /ospreymarker|heronmarker/.test(e.statement))
          expect(rows.length, `precondition: with it turned on, ${name} saves both facts; it said ${said.slice(0, 300)}`).toBe(2)
          for (const e of rows) expect(JSON.stringify({ source: e.source, session: (e as any).session_id, anchors: e.knowledge_anchors }), `a fact about me does not name the conversation it came from: ${JSON.stringify(e).slice(0, 400)}`).toContain(CONVERSATION)
        }
        await h.close(); h = undefined; s.cleanup(); s = undefined
      }
    }, 120_000)
  }
})
