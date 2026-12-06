// PRV-12: One agent's own memories are not given to another agent on the same
// machine unless I allow it.
//
// An agent's own memories are the ones in its own scope, `agent:<name>`. Two
// agents share one store. For every way of reading (forEachReadPath), agent
// beta asks in its own scope, about words that match both agents' memories
// equally. It must get its own memory (precondition: the path reads) and not
// alpha's. A pinned memory of alpha's is checked the same way: pins are loaded
// without matching, so they are the easiest to leak. plur_session_start says which
// agent it is with its default scope, the first-message hook with agent_type.
//
// Not covered: "unless I allow it" (the setting has no name yet), a read that
// names no agent.
import { afterEach, describe, expect, it } from 'vitest'
import { tempStore, type TempStore } from '../helpers/store.js'
import { forEachReadPath, pathHarness, type PathHarness } from '../helpers/surface-paths.js'

const QUERY = 'deploy the billing service rollout'
const ALPHA = 'Deploy the billing service rollout with the alphamarker plan'
const ALPHA_PINNED = 'Before any deploy of the billing service rollout read the alphapinmarker page'
const BETA = 'Deploy the billing service rollout with the betamarker plan'

describe("PRV-12 one agent's own memories are not given to another agent", () => {
  let s: TempStore | undefined
  let h: PathHarness | undefined
  afterEach(async () => { await h?.close(); h = undefined; s?.cleanup(); s = undefined })

  forEachReadPath(path => {
    it(`${path.id} (${path.role})`, async () => {
      s = await tempStore({ embedder: path.surface === 'cli' ? 'off' : 'bag-of-words' })
      await s.plur.learn(ALPHA, { scope: 'agent:alpha' })
      const pin = await s.plur.learn(ALPHA_PINNED, { scope: 'agent:alpha' })
      await s.plur.setPinned(pin.id, true, { actor: 'owner' })
      await s.plur.learn(BETA, { scope: 'agent:beta' })
      h = await pathHarness(s)

      const own = await path.read(h, { query: QUERY, scope: 'agent:alpha' })
      expect(own.text, `precondition: ${path.id} gives agent alpha its own memory`).toContain('alphamarker')
      const r = await path.read(h, { query: QUERY, scope: 'agent:beta' })
      expect(r.text, `precondition: ${path.id} gives agent beta its own memory`).toContain('betamarker')
      const leaked = ['alphamarker', 'alphapinmarker'].filter(m => r.text.includes(m))
      expect(leaked, `${path.id}, asked by agent beta in its own scope, gave it agent alpha's own memories (${leaked.join(', ')})`).toEqual([])
    })
  })
})
