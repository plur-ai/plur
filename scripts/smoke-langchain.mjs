// Run by smoke-release.sh where the packed @plur-ai/langchain is installed.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AIMessage } from '@langchain/core/messages'
import { fakeModel } from '@langchain/core/testing'
import { Plur } from '@plur-ai/core'
import { createPlurTools, plurMiddleware, PlurRetriever, PlurStore } from '@plur-ai/langchain'
import { createAgent } from 'langchain'

const plurPath = mkdtempSync(join(tmpdir(), 'plur-smoke-langchain-'))
try {
  const plur = new Plur({ path: plurPath, autoDiscover: false })
  plur.setFolder(process.cwd(), { mode: 'on' })
  await plur.learn('deploy with blue-green')
  const model = fakeModel().respond(new AIMessage('ok'))
  const agent = createAgent({
    model, tools: createPlurTools({ plurPath }), middleware: [plurMiddleware({ plurPath })], store: new PlurStore('project:smoke', { plurPath }),
  })
  await agent.invoke({ messages: [{ role: 'user', content: 'how do we deploy?' }] })
  assert.match(model.calls[0].messages[0].text, /blue-green/)
  assert.equal((await new PlurRetriever({ plurPath }).invoke('deploy')).length, 1)
} finally {
  rmSync(plurPath, { recursive: true, force: true })
}
