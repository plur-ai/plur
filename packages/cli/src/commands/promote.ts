import { createPlur, type GlobalFlags } from '../plur.js'
import { shouldOutputJson, outputJson, outputInfo, exit } from '../output.js'
export { FLAG_SPEC, FLAGS, FLAGS_WITH_VALUES } from './rescope.js'

export async function run(args: string[], flags: GlobalFlags): Promise<void> {
  // `plur promote <id> --to <scope>` is a scope MOVE, not candidate activation —
  // delegate to the rescope command so both spellings work. Without `--to`,
  // promote activates a candidate engram.
  if (args.includes('--to')) {
    const { run: rescopeRun } = await import('./rescope.js')
    await rescopeRun(args, flags)
    return
  }

  const plur = createPlur(flags)

  const id = args[0]
  if (!id) {
    exit(1, 'Usage: plur promote <engram-id>              (activate a candidate)\n' +
            '       plur promote <engram-id> --to <scope>  (move to another scope — alias of plur rescope)')
  }

  const engram = await plur.rowForChange(id)
  if (!engram) {
    exit(1, `Engram not found: ${id}`)
  }

  if (engram.status === 'active') {
    if (shouldOutputJson(flags)) {
      outputJson({ success: true, id, status: 'already_active' })
    } else {
      outputInfo(`Engram ${id} is already active`, flags)
    }
    return
  }

  if (engram.status === 'retired') {
    exit(1, `Cannot promote retired engram: ${id}`)
  }

  engram.status = 'active'
  engram.activation.retrieval_strength = 0.7
  engram.activation.storage_strength = 1.0
  engram.activation.last_accessed = new Date().toISOString().split('T')[0]
  // updateEngram reports whether a row was actually written; only report
  // "promoted" when it was.
  const written = await plur.updateEngram(engram)
  if (!written) {
    exit(1, `Not persisted: ${id} — the engram may have been removed, or its store is read-only`)
  }

  if (shouldOutputJson(flags)) {
    outputJson({ success: true, id, ...(plur.mayRead(engram) ? { statement: engram.statement } : {}), status: 'promoted' })
  } else {
    outputInfo(`Promoted engram: ${id}`, flags)
  }
}
