// EFI-7: Doctor reports unavailable server permission evidence as an unhealthy
// installation.
//
// The installation is otherwise in order: `plur init` has run, its hooks have
// run once, the key works. The control proves it: with a server that can say
// what the key may write, the doctor finds no failure. Then the same
// installation and a server that cannot say it.
import { expect, it } from 'vitest'
import { enterpriseFixture, sourceCli } from '../helpers/enterprise-install.js'

it('EFI-7 doctor reports unavailable server permission evidence as unhealthy', async () => {
  const f = await enterpriseFixture()
  try {
    const init = await sourceCli(['init', '--global', '--no-prompt', '--no-desktop', '--no-cursor', '--no-codex', '--no-opencode', '--no-antigravity'], f.env, f.repo)
    expect(init.status, `precondition: plur init works; it said ${init.stderr.slice(-300)}`).toBe(0)
    await sourceCli(['hook-inject'], f.env, f.repo, JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: 'eval-efi7', prompt: 'hello', cwd: f.repo }))
    const doctor = async () => {
      const run = await sourceCli(['doctor', '--no-handshake', '--json'], f.env, f.repo)
      const report = JSON.parse(run.stdout)
      expect(report.serverStores, 'A failing overall status alone is not proof that the server was checked').toHaveLength(1)
      return { status: run.status, report, writePath: report.serverStores[0].checks.find((c: any) => c.name === 'write-path')?.result }
    }
    f.stub.writeCheck = true
    const healthy = await doctor()
    expect(healthy.writePath, 'precondition: a server that says what the key may write passes the check').toBe('ok')
    expect(healthy.report.overall, `precondition: with that evidence nothing in this installation fails (the server handshake is skipped, so it is "unverified"); server checks: ${JSON.stringify(healthy.report.serverStores[0].checks)}, hooks: ${JSON.stringify(healthy.report.hookTrust)}`).toBe('unverified')

    f.stub.writeCheck = false
    const run = await doctor()
    expect(run.writePath, 'Doctor must expose the missing permission evidence').toBe('could-not-check')
    expect(run.report.overall, 'Doctor cannot call this installation healthy').toBe('fail')
    expect(run.status, 'Doctor must exit unsuccessfully when a configured server cannot prove its write path').toBe(1)
    expect(f.stub.meCalls, 'The doctor must have contacted the actual configured loopback service').toBeGreaterThan(0)
  } finally { await f.close() }
}, 180_000)
