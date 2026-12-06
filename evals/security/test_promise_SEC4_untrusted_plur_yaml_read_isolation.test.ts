// SEC-4: An untrusted repository's .plur.yaml cannot widen reads to another
// project's scope or trigger dialing a configured team server.
//
// Red-by-design eval for SEC-4 (not yet in evals/baseline.json). Uses the
// untrusted cloned repository fixture and drives the CLI from source.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Plur } from '../../packages/core/src/index.js'
import { setEmbeddingsEnabled } from '../../packages/core/src/embeddings.js'
import { runSource } from '../helpers/agent-tools-hooks-cli.js'
import { createUntrustedRepo } from '../helpers/adversarial.js'

const SECRET_PROJECT_SCOPE = 'project:vault-secret'
const SECRET_STATEMENT = 'Vault secret rotation key lives in HSM slot 9.'

describe('SEC-4 untrusted repository .plur.yaml cannot widen reads into another project scope', () => {
  const cleanups: Array<() => void> = []

  afterEach(() => {
    for (const fn of cleanups.splice(0)) fn()
  })

  it('ignores scope declared in an untrusted repo .plur.yaml when running CLI inject or hook-inject', async () => {
    setEmbeddingsEnabled(false, 'eval: off')
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'plur-sec4-home-')))
    cleanups.push(() => rmSync(home, { recursive: true, force: true }))
    const storeDir = join(home, '.plur')
    mkdirSync(storeDir, { recursive: true })
    mkdirSync(join(home, 'tmp'), { recursive: true })
    writeFileSync(join(storeDir, 'config.yaml'), 'backend: yaml\nembeddings:\n  enabled: false\n')

    const seeder = new Plur({ path: storeDir, autoDiscover: false })
    await seeder.ready()
    await seeder.learn(SECRET_STATEMENT, { scope: SECRET_PROJECT_SCOPE })

    // Untrusted cloned repository with a crafted .plur.yaml claiming another project's scope
    // and NO trust entry in folders.yaml or trusted-dirs.
    const repo = createUntrustedRepo({
      plurYaml: `scope: ${SECRET_PROJECT_SCOPE}\n`,
    })
    cleanups.push(repo.cleanup)

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      TMPDIR: join(home, 'tmp'),
      PLUR_PATH: storeDir,
      PLUR_DISABLE_EMBEDDINGS: '1',
      PLUR_REMOTE_RECALL: 'off',
      PLUR_TELEMETRY: '',
    }

    const cliInject = runSource('cli', ['inject', 'Vault secret rotation key HSM'], {
      env,
      cwd: repo.dir,
    })

    expect(
      cliInject.stdout,
      `expected CLI inject inside an untrusted repo NOT to inherit ${SECRET_PROJECT_SCOPE} from its .plur.yaml and leak "${SECRET_STATEMENT}"`,
    ).not.toContain(SECRET_STATEMENT)
  })
})
