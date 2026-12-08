/**
 * Refuse a flag the command does not understand, and a flag without its value:
 * silently skipping one can turn e.g. `--dry-run` into a real install, or drop
 * provenance flags. The dispatcher checks every command but the hooks, against
 * the `FLAGS` it exports or its row below.
 */

const LLM = '--llm-cmd= --llm-base-url= --llm-api-key= --llm-api-key-env= --model='
const RESCOPE = '--to= --keep-local --dry-run --include-private --plan --out= --apply= --undo= --limit= --yes'
const REMOTE = '--url= --token= --token-env= --scope= --scopes= --nonce= --session= --verify --no-gitignore'
const UI = '--port= --host= --allow-host= --no-open'

/** The flags of each command that exports none. `=` marks one that takes a value. */
export const COMMAND_FLAGS: Readonly<Record<string, string>> = {
  '_embedder-probe': '',
  audit: '--source= --limit= --from-json= --scope= --domain=',
  capture: '--agent= --session=',
  checkpoint: '--session= --accept-unchained',
  dashboard: UI,
  doctor: '--codex --no-handshake',
  enrich: `--plan --out= --apply= --undo= --limit= --batch-size= --yes ${LLM}`,
  folders: '--on --off --ask --remote-only --scope= --trusted --no-trusted --nonce= --session= --not-now --yes -y',
  import: '--from= --file= --store= --scope= --mapping= --dry-run',
  ingest: '--source= --scope= --domain= --visibility= --session= --llm-cmd= --extract-only',
  init: '--agy --antigravity --claude --codex --cursor --desktop --domain= --global --keep-codex-mcp --keep-opencode-plugin '
    + '--no-antigravity --no-claude --no-codex --no-cursor --no-desktop --no-embedder --no-opencode --no-prompt --opencode --packs --project --scope=',
  'init-remote': REMOTE,
  // --keys-dir is answered by the command: use PLUR_KEYS_DIR.
  keys: '--identity= --keys-dir',
  login: '--no-open --status --remove-stale --timeout=',
  manifest: '--session= --out= --anchor',
  mcp: '',
  migrate: '',
  outbox: '--flush --include-private --dismiss=',
  promote: RESCOPE,
  receipt: '--days= --session=',
  'reindex-hashes': '--apply',
  'reindex-tokens': '',
  remote: REMOTE,
  'rerank-eval': '--reranker= --sample= --seed= --force',
  rescope: RESCOPE,
  restore: '--list --yes --force --keep-forgotten --bring-back-forgotten --queue --date=',
  scopes: '--reoffer',
  'similarity-search': '--limit= --scope= --include-replaced',
  status: '',
  stores: '--url= --scope= --token= --token-env= --readonly --overwrite-scope --shared --register',
  // --reembed: doctor and older messages name it beside --full, which does the work.
  sync: '--full --reembed --join --fresh-history --remove-notes',
  tensions: `--scan --no-persist --scope= --domain= --min-confidence= --max-pairs= --batch-size= --temporal-discount --no-temporal-discount --status= --winner= ${LLM}`,
  timeline: '--limit=',
  trust: '--list --nonce=',
  ui: UI,
  untrust: '--nonce=',
  // --manifest without a file is answered by the command, with its exit code 2.
  verify: '--signatures --manifest --allow-missing --notary= --gateway= --trust-gateway-notary --all',
}

/** What a command accepts: its own export, or its row above. */
export function flagsOf(command: string, mod: { FLAGS?: unknown; FLAGS_WITH_VALUES?: unknown }): { flags: string[]; values: string[] } {
  if (Array.isArray(mod.FLAGS)) return { flags: mod.FLAGS as string[], values: (mod.FLAGS_WITH_VALUES as string[] | undefined) ?? [] }
  const row = (COMMAND_FLAGS[command] ?? '').split(' ').filter(Boolean)
  return { flags: row.map(f => f.replace('=', '')), values: row.filter(f => f.endsWith('=')).map(f => f.slice(0, -1)) }
}

/** A secret can begin with a dash. */
const SECRETS = ['--token', '--llm-api-key']

/** Global flags every command accepts, stripped before a command ever sees them. */
const GLOBAL = ['--json', '--quiet', '--fast', '--path', '--help', '--version']

/** How many single-character edits turn `a` into `b`. */
function distance(a: string, b: string): number {
  const rows = Array.from({ length: a.length + 1 }, (_, i) =>
    Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)))
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      rows[i][j] = a[i - 1] === b[j - 1]
        ? rows[i - 1][j - 1]
        : 1 + Math.min(rows[i - 1][j], rows[i][j - 1], rows[i - 1][j - 1])
    }
  }
  return rows[a.length][b.length]
}

/**
 * The known flag closest to what was typed, when one is close enough to be
 * worth suggesting (e.g. `--licence` for `--license`).
 */
function nearest(flag: string, known: string[]): string | undefined {
  let best: string | undefined
  let bestScore = Infinity
  for (const candidate of known) {
    const d = distance(flag, candidate)
    if (d < bestScore) { bestScore = d; best = candidate }
  }
  // Two edits on a short flag is already a stretch; beyond that a suggestion
  // is noise that sends people down the wrong path.
  return bestScore <= 2 ? best : undefined
}

/**
 * Check the arguments a command was given against the flags it declares.
 *
 * Returns a message to print, or undefined when everything is recognised.
 * Everything after a bare `--` is left alone: that is the conventional marker
 * for "stop interpreting, these are values".
 */
export function unknownFlagMessage(
  args: string[],
  declared: string[],
  takesValue: string[] = [],
  command?: string,
): string | undefined {
  const help = command ? `\nRun \`plur ${command} --help\` for its options.` : ''
  const known = [...declared, ...GLOBAL]
  const offenders: string[] = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--') break
    // Short flags count too. A negative number is a value, not a flag, so a
    // digit after the dash is left alone.
    if (!/^-{1,2}[A-Za-z]/.test(arg)) continue
    if (!known.includes(arg)) { offenders.push(arg); continue }

    // A flag that needs a value must have one: otherwise `--scope --type x`
    // would store the literal "--type" as the scope, and a trailing `--type`
    // would be dropped in silence.
    if (takesValue.includes(arg)) {
      const next = args[i + 1]
      if (next === undefined || (SECRETS.includes(arg) ? /^--[A-Za-z]/ : /^-{1,2}[A-Za-z]/).test(next)) {
        return `${arg} needs a value, but the next argument was ${next ?? '(nothing)'}.${help}`
      }
      i++
    }
  }
  if (!offenders.length) return undefined

  const lines = offenders.map(f => {
    const near = nearest(f, known)
    return near ? `  ${f}  — did you mean ${near}?` : `  ${f}`
  })
  const label = offenders.length === 1 ? 'flag' : 'flags'
  return `Unrecognised ${label}:\n${lines.join('\n')}\n\n`
    + `Accepted here: ${declared.join(', ') || '(none beyond the global flags)'}\n`
    + `Global: ${GLOBAL.join(', ')}${help}`
}
