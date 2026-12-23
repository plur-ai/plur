import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, sep } from 'node:path'

const MAX_HARNESS_FILE_BYTES = 256 * 1024
const MAX_ENTRY_BODY_CHARS = 2000
const MAX_ENTRY_DESC_CHARS = 400

function readSafeHarnessFile(filepath: string, allowedRoot: string): { content: string; mtimeMs: number } | null {
  try {
    const lst = lstatSync(filepath)
    if (!lst.isFile() || lst.isSymbolicLink()) return null
    if (lst.size > MAX_HARNESS_FILE_BYTES) return null
    const realRoot = realpathSync(allowedRoot)
    const realFile = realpathSync(filepath)
    if (realFile !== realRoot && !realFile.startsWith(realRoot + sep)) return null
    return { content: readFileSync(realFile, 'utf8'), mtimeMs: lst.mtimeMs }
  } catch {
    return null
  }
}

export type AuditSource = 'claude-code' | 'hermes' | 'cursor' | 'claw' | 'all'

export interface MemoryEntry {
  source: string
  topic: string
  description: string
  body: string
  filepath: string
  ageDays: number
}

export interface AuditMatch {
  id: string
  statement: string
  strength: number
}

export type AuditClassification = 'duplicate' | 'conflict' | 'orphan' | 'durable' | 'snapshot'

export interface AuditFinding {
  entry: MemoryEntry
  classification: AuditClassification
  matchedEngrams: AuditMatch[]
  reason: string
}

export interface AuditReport {
  source: string
  scanned: number
  /** Entries left unaudited because `shouldStop` asked to stop. */
  not_scanned?: number
  findings: AuditFinding[]
  counts: Record<string, number>
  harnesses?: Record<string, number>
}

export interface AuditRecallRow {
  id: string
  statement: string
  activation?: { retrieval_strength?: number }
}

export interface AuditRecallTarget {
  recall(query: string, limit: number): Promise<AuditRecallRow[]>
}

const FRONTMATTER = /^---\s*\n([\s\S]*?)\n---/
const SNAPSHOT_PATTERN = /\b(PR #\d|v?\d+\.\d+\.\d+|\d+ tests? (?:across|passing|files)|currently (?:\d+|open|merged|closed)|status:\s*(?:open|merged|in-progress))\b/i
const NEGATION_PATTERN = /(is\s+no\s+longer|was\s+no\s+longer|has\s+been\s+(?:removed|deprecated|retired|replaced|decommissioned|repurposed|migrated|relocated|abandoned|archived)|(?:was|is|are|were)\s+replaced\s+(?:by|with)|(?:was|is)\s+(?:not\s+)?(?:running|installed|registered|loaded|reachable|available|active|enabled|present)|(?:has|have)\s+(?:moved|migrated)\s+(?:to|away\s+from)|(?:was|is)\s+(?:decommissioned|repurposed|deprecated|retired|abandoned|archived|outdated|stale)|no\s+longer\s+(?:runs|hosts|provides|works|valid|active|used)|deleted\s+(?:as\s+of|on)|retired\s+(?:as\s+of|on))/i
const STOPWORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'but', 'is', 'are', 'in', 'on', 'at', 'to', 'for', 'of',
  'with', 'by', 'as', 'be', 'this', 'that', 'they', 'them', 'their', 'from', 'will',
  'have', 'has', 'was', 'were', 'should', 'would', 'could',
])

export function parseFrontmatter(content: string): { meta: Record<string, string>; body: string } {
  const m = content.match(FRONTMATTER)
  if (!m) return { meta: {}, body: content }
  const meta: Record<string, string> = {}
  for (const line of m[1].split('\n')) {
    const idx = line.indexOf(':')
    if (idx === -1) continue
    meta[line.slice(0, idx).trim()] = line.slice(idx + 1).trim()
  }
  return { meta, body: content.slice(m[0].length).trim() }
}

export function hermesMemoriesDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.HERMES_HOME?.trim() || join(homedir(), '.hermes'), 'memories')
}

export function loadClaudeCodeMemory(rootDir?: string): MemoryEntry[] {
  const root = rootDir ?? join(homedir(), '.claude', 'projects')
  let projects: string[]
  try { projects = readdirSync(root) } catch { return [] }
  const entries: MemoryEntry[] = []
  for (const proj of projects) {
    const memDir = join(root, proj, 'memory')
    let files: string[]
    try { files = readdirSync(memDir).filter(f => f.endsWith('.md') && f !== 'MEMORY.md') } catch { continue }
    for (const f of files) {
      const fp = join(memDir, f)
      const safe = readSafeHarnessFile(fp, root)
      if (!safe) continue
      const { meta, body } = parseFrontmatter(safe.content)
      const ageDays = (Date.now() - safe.mtimeMs) / 86_400_000
      entries.push({
        source: `claude-code:${proj}`,
        topic: meta.name || f.replace(/\.md$/, ''),
        description: meta.description || '',
        body: body.slice(0, MAX_ENTRY_BODY_CHARS),
        filepath: fp,
        ageDays,
      })
    }
  }
  return entries
}

export function loadHermesMemory(env: NodeJS.ProcessEnv = process.env): MemoryEntry[] {
  const base = hermesMemoriesDir(env)
  return ['MEMORY.md', 'USER.md'].flatMap(name => {
    const filepath = join(base, name)
    const safe = readSafeHarnessFile(filepath, base)
    if (!safe) return []
    const ageDays = (Date.now() - safe.mtimeMs) / 86_400_000
    return safe.content
      .split(/\r?\n§\r?\n/)
      .map(note => note.trim())
      .filter(Boolean)
      .map(note => ({
        source: `hermes:${name}`,
        topic: '',
        description: note.split(/\s+/).join(' ').slice(0, MAX_ENTRY_DESC_CHARS),
        body: note.slice(0, MAX_ENTRY_BODY_CHARS),
        filepath,
        ageDays,
      }))
  })
}

function readCursorRuleFile(filepath: string, allowedRoot: string, label: string): MemoryEntry | null {
  const safe = readSafeHarnessFile(filepath, allowedRoot)
  if (!safe) return null
  const raw = safe.content.trim()
  if (!raw) return null
  const { meta, body } = parseFrontmatter(raw)
  const text = body.trim() || raw
  const ageDays = (Date.now() - safe.mtimeMs) / 86_400_000
  const topic = meta.name || basename(filepath).replace(/\.(mdc|md)$/, '')
  const description = meta.description || text.split(/\r?\n/)[0].replace(/^#+\s*/, '').slice(0, MAX_ENTRY_DESC_CHARS)
  return {
    source: `cursor:${label}`,
    topic,
    description,
    body: text.slice(0, MAX_ENTRY_BODY_CHARS),
    filepath,
    ageDays,
  }
}

function isSafeDirInside(dir: string, root: string): boolean {
  try {
    const st = lstatSync(dir)
    if (!st.isDirectory() || st.isSymbolicLink()) return false
    const realRoot = realpathSync(root)
    const realDir = realpathSync(dir)
    return realDir === realRoot || realDir.startsWith(realRoot + sep)
  } catch {
    return false
  }
}

export function loadCursorMemory(cwd: string = process.cwd(), env: NodeJS.ProcessEnv = process.env): MemoryEntry[] {
  const entries: MemoryEntry[] = []
  const explicitRulesDir = env.CURSOR_RULES_DIR?.trim()
  const rulesDir = explicitRulesDir || join(cwd, '.cursor', 'rules')
  const allowedRoot = explicitRulesDir || cwd
  try {
    if (!explicitRulesDir && (!isSafeDirInside(join(cwd, '.cursor'), cwd) || !isSafeDirInside(rulesDir, cwd))) {
      // Symlinked .cursor or .cursor/rules escaping cwd is ignored.
    } else {
      const files = readdirSync(rulesDir).filter(f => f.endsWith('.mdc') || f.endsWith('.md')).sort()
      for (const f of files) {
        const entry = readCursorRuleFile(join(rulesDir, f), allowedRoot, f)
        if (entry) entries.push(entry)
      }
    }
  } catch { /* no rules directory */ }
  const legacy = readCursorRuleFile(join(cwd, '.cursorrules'), cwd, '.cursorrules')
  if (legacy) entries.push(legacy)
  return entries
}

export function loadClawMemory(): MemoryEntry[] {
  return []
}

export function loadAllHarnessMemories(opts: { cwd?: string; claudeRoot?: string; env?: NodeJS.ProcessEnv } = {}): {
  entries: MemoryEntry[]
  harnesses: Record<string, number>
} {
  const claude = loadClaudeCodeMemory(opts.claudeRoot)
  const hermes = loadHermesMemory(opts.env)
  const cursor = loadCursorMemory(opts.cwd, opts.env)
  return {
    entries: [...claude, ...hermes, ...cursor],
    harnesses: { 'claude-code': claude.length, hermes: hermes.length, cursor: cursor.length },
  }
}

export function extractEntities(s: string): Set<string> {
  const out = new Set<string>()
  const re = /\b(?:[A-Z][a-zA-Z0-9]+(?:[-_/.][A-Za-z0-9]+)*|[a-z0-9]+(?:_[a-z0-9]+)+|ENG-\d{4}-\d{2}-?\d{2}-\d+|\d+\.\d+\.\d+\.\d+|[a-z0-9-]+\.(?:org|com|local|io|ai|md|py|ts|js|json|yaml))\b/g
  let m: RegExpExecArray | null
  while ((m = re.exec(s)) !== null) {
    if (m[0].length >= 4) out.add(m[0])
  }
  return out
}

function sharedEntityNames(a: string, b: string): string[] {
  const ea = extractEntities(a)
  const eb = extractEntities(b)
  const shared: string[] = []
  for (const e of ea) if (eb.has(e)) shared.push(e)
  return shared
}

function detectEntityConflict(engram: string, entities: readonly string[]): { entity: string; phrase: string } | null {
  for (const e of entities) {
    const idx = engram.indexOf(e)
    if (idx === -1) continue
    const start = Math.max(0, idx - 60)
    const end = Math.min(engram.length, idx + e.length + 60)
    const m = engram.slice(start, end).match(NEGATION_PATTERN)
    if (m) return { entity: e, phrase: m[0] }
  }
  return null
}

function sharedKeyTerms(a: string, b: string): number {
  const tokens = (s: string) => new Set(s.toLowerCase().split(/\W+/).filter(t => t.length > 3 && !STOPWORDS.has(t)))
  const ta = tokens(a)
  const tb = tokens(b)
  let count = 0
  for (const t of ta) if (tb.has(t)) count++
  return count
}

export function classifyAuditEntry(entry: MemoryEntry, recallResults: readonly AuditRecallRow[]): AuditFinding {
  const matched: AuditMatch[] = recallResults.slice(0, 3).map(e => ({
    id: e.id,
    statement: e.statement,
    strength: e.activation?.retrieval_strength ?? 0,
  }))
  const top = matched[0]
  const topStrength = top?.strength ?? 0
  const memText = `${entry.description} ${entry.body}`

  if (SNAPSHOT_PATTERN.test(entry.body)) {
    return {
      entry,
      classification: 'snapshot',
      matchedEngrams: matched,
      reason: 'Contains volatile snapshot facts (PR/version/test count) — verify or move to dynamic source',
    }
  }
  if (top && topStrength > 0.7) {
    const conflict = detectEntityConflict(top.statement, sharedEntityNames(memText, top.statement))
    if (conflict) {
      return {
        entry,
        classification: 'conflict',
        matchedEngrams: matched,
        reason: `Engram negates shared entity "${conflict.entity}" via "${conflict.phrase}" (strength ${topStrength.toFixed(2)})`,
      }
    }
  }
  if (top && topStrength > 0.75) {
    const sharedTokens = sharedKeyTerms(memText, top.statement)
    if (sharedTokens >= 4) {
      return {
        entry,
        classification: 'duplicate',
        matchedEngrams: matched,
        reason: `Strong overlap with engram (strength ${topStrength.toFixed(2)}, ${sharedTokens} shared key terms, no contradiction)`,
      }
    }
  }
  if (entry.ageDays > 60 && matched.length === 0) {
    return {
      entry,
      classification: 'orphan',
      matchedEngrams: [],
      reason: `${entry.ageDays.toFixed(0)} days old, no engram coverage — verify still relevant`,
    }
  }
  return {
    entry,
    classification: 'durable',
    matchedEngrams: matched,
    reason: matched.length > 0
      ? `Engram coverage exists (top strength ${topStrength.toFixed(2)}, no contradiction or duplication signal)`
      : 'No engram match — likely unique to auto-memory',
  }
}

export async function auditEntries(
  target: AuditRecallTarget,
  source: string,
  entries: readonly MemoryEntry[],
  options: { limit?: number; harnesses?: Record<string, number>; shouldStop?: () => boolean } = {},
): Promise<AuditReport> {
  const limit = options.limit ?? 5
  const findings: AuditFinding[] = []
  for (const entry of entries) {
    if (options.shouldStop?.()) break
    const query = `${entry.topic} ${entry.description}`.trim().slice(0, 200)
    const recall = await target.recall(query || entry.body.slice(0, 200), limit)
    findings.push(classifyAuditEntry(entry, recall))
  }
  const counts: Record<string, number> = {}
  for (const f of findings) counts[f.classification] = (counts[f.classification] ?? 0) + 1
  return {
    source,
    scanned: findings.length,
    ...(findings.length < entries.length ? { not_scanned: entries.length - findings.length } : {}),
    findings,
    counts,
    ...(options.harnesses ? { harnesses: options.harnesses } : {}),
  }
}
