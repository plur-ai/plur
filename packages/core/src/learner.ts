/** Learning-extraction heuristics shared by `@plur-ai/claw` and `@plur-ai/opencode`. */

/** Minimal message shape required by `extractLearnings` (compatible with claw's `AgentMessage`). */
export interface LearnableMessage {
  role: string
  content: unknown
}

/** Extract message text and strip OpenClaw untrusted-metadata wrapper prefixes. */
function extractText(content: unknown): string {
  let text = ''
  if (typeof content === 'string') {
    text = content
  } else if (Array.isArray(content)) {
    text = content
      .filter((block: any) => block?.type === 'text' && typeof block?.text === 'string')
      .map((block: any) => block.text)
      .join('\n')
  }
  // Strip OpenClaw metadata prefix (Conversation info + Sender blocks)
  text = text.replace(/^Conversation info \(untrusted metadata\):[\s\S]*?```\n*/g, '')
  text = text.replace(/^Sender \(untrusted metadata\):[\s\S]*?```\n*/g, '')
  return text.trim()
}

export interface LearnCandidate {
  statement: string
  type: 'behavioral' | 'terminological' | 'procedural' | 'architectural'
  confidence: number // 0-1, how confident we are this is a real learning
}

/** Extract verbatim message text (without stripping metadata wrappers) for self-report parsing. */
function extractMessageText(message: LearnableMessage): string {
  const content = message.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return (content as any[])
      .filter((block: any) => block?.type === 'text' && typeof block?.text === 'string')
      .map((block: any) => block.text)
      .join('\n')
  }
  return ''
}

/** Bracketed template placeholders (e.g. from `PLUR_MEMORY_INSTRUCTIONS`) are never harvested as learnings. */
const PLACEHOLDER_BULLET_RE = /^\[.+\]$/

/**
 * Matches the per-reply memory footer (`Memory — recalled N · ...` or `Memory — none`), which is never a learning.
 * Mirrored by `_MEMORY_LINE_RE` in `packages/hermes/plur_hermes/learner.py` (tested via `memory-line-cases.json`).
 */
const ML_MARK = '[*_`]*'
/** ASCII-only case-insensitive pattern (avoids JS `/i` vs Python `IGNORECASE` folding differences). */
const ci = (word: string) => [...word].map(ch => /[a-z]/i.test(ch) ? `[${ch.toUpperCase()}${ch.toLowerCase()}]` : ch).join('')
const ML_ID = 'ENG-[A-Za-z0-9…-]*'
const ML_IDS = `${ML_ID}(?:[ \\t]*,[ \\t]*${ML_ID})*`
const ML_PART =
  `(?:${ci('recalled')}${ML_MARK}[ \\t]*(?:\\p{Nd}+|:[ \\t]*${ML_MARK}[ \\t]*(?:${ML_IDS}|${ci('none')})|${ci('none')})` +
  `|(?:${ci('used')}|${ci('written')})${ML_MARK}[ \\t]*:[ \\t]*${ML_MARK}[ \\t]*(?:${ML_IDS}|${ci('none')})` +
  `|${ci('none')}(?:[ \\t]+${ci('recalled')})?)`
export const MEMORY_LINE_RE = new RegExp(
  '^[ \\t>*_`~•-]*(?:\\p{Nd}+[.)][ \\t]*)?(?:🧠[ \\t]*)?(?:<[A-Za-z][^>]*>[ \\t]*)*' + ML_MARK +
  ci('memory') + ML_MARK + '[ \\t]*(?:[—–-]+|:)[ \\t]*' + ML_MARK +
  ML_PART + ML_MARK + `(?:[ \\t]*[·•][ \\t]*${ML_MARK}${ML_PART}${ML_MARK})*` +
  '[ \\t]*(?:</[A-Za-z]+>[ \\t]*)*[.]?[ \\t]*$',
  'u',
)

/** True when `line` is the memory line (see MEMORY_LINE_RE). */
export function isMemoryLine(line: string): boolean {
  return MEMORY_LINE_RE.test(line.replace(/^\uFEFF/, '').replace(/\r$/, ''))
}

/** Extract bullet points from a `🧠 I learned:` section (caller filters by role). */
export function extractSelfReportedLearnings(message: LearnableMessage): string[] {
  const content = extractMessageText(message)
  // Filter memory-footer lines below so a real learning after one is never lost.
  const match = content.match(/---\s*\n🧠 I learned:\s*\n([\s\S]*?)(?:\n---|\n\n[^-]|$)/)
  if (!match) return []

  return match[1]
    .split('\n')
    .filter(line => !isMemoryLine(line))
    .map(line => line.replace(/^[-•*]\s*/, '').trim())
    .filter(line => line.length >= 10 && !PLACEHOLDER_BULLET_RE.test(line)) // skip empty, trivial, or placeholder lines
}

// Patterns that indicate corrections or preferences.
// Applied per-sentence (not per-message) to handle long conversational messages.

const DECISION_PATTERNS = [
  { re: /(?:we decided|the decision is|let'?s go with|agreed to)\s+(.+)/i, type: 'architectural' as const, confidence: 0.8 },
  { re: /(?:the convention is|the rule is|the pattern is|the standard is)\s+(.+)/i, type: 'procedural' as const, confidence: 0.7 },
]

const PREFERENCE_PATTERNS = [
  { re: /(?:i prefer|i like)\s+(.+?)(?:\s+(?:for|over|instead|rather)\s+.+)?$/i, type: 'behavioral' as const, confidence: 0.6 },
  // Capture the full directive (including preceding negation and `always`/`never`) so polarity is preserved.
  { re: /((?:\b(?:\w+n['\u2019]t|(?:do|does|did|ca|wo|sha|should|could|would|must|need|is|are|was|were|has|have|had|ai)nt|cannot|do not|not)\s+)?\b(?:always|never)\b\s+.+)/i, type: 'behavioral' as const, confidence: 0.7 },
  { re: /((?:you should|you must|don't|do not)\s+.+)/i, type: 'behavioral' as const, confidence: 0.6 },
  { re: /(?:your purpose is|you are)\s+(.{15,})/i, type: 'behavioral' as const, confidence: 0.6 },
  { re: /(?:i want you to)\s+(.+)/i, type: 'behavioral' as const, confidence: 0.6 },
  { re: /(?:remember that)\s+(.+)/i, type: 'behavioral' as const, confidence: 0.7 },
]

const CORRECTION_PATTERNS = [
  { re: /(?:no[,.]|actually[,.])\s+(.+)/i, type: 'behavioral' as const, confidence: 0.7 },
  // Matches only comma-separated "X, not Y" contrasts from line start (linear-time; refusing a match is always safe).
  { re: /(^.+,\s+not\s+.+)/im, type: 'behavioral' as const, confidence: 0.8 },
]

const IDENTITY_PATTERNS = [
  { re: /(?:you are|you were)\s+((?:Data|inspired|an android|a living|not just).{10,})/i, type: 'terminological' as const, confidence: 0.7 },
  { re: /(?:your name is|call (?:you|yourself))\s+(.+)/i, type: 'terminological' as const, confidence: 0.8 },
  { re: /(?:we are building|we built|I built)\s+(.{15,})/i, type: 'architectural' as const, confidence: 0.7 },
]

// Priority order (narrowest first): PREFERENCE_PATTERNS (`never`/`always`) precedes broad CORRECTION_PATTERNS.
const ALL_PATTERN_GROUPS = [IDENTITY_PATTERNS, DECISION_PATTERNS, PREFERENCE_PATTERNS, CORRECTION_PATTERNS]

/** A longer sentence is pasted text, not a learning. */
const MAX_SENTENCE_CHARS = 2000

/** Split text into sentences bounded by MAX_SENTENCE_CHARS for per-sentence matching. */
function splitSentences(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+|\n+/)
    .map(s => s.trim())
    .filter(s => s.length >= 10 && s.length <= MAX_SENTENCE_CHARS)
}

/** Real-time gate for explicit user corrections ("no,", "actually,", "wrong", or "X, not Y"). Re-exported by `@plur-ai/claw`. */
export function isCorrection(message: LearnableMessage): boolean {
  if (message.role !== 'user') return false
  const content = extractText(message.content)

  // Check per-sentence for multi-line or long messages
  const sentences = (content.includes('\n') || content.length > 200) ? splitSentences(content) : [content]

  for (const sentence of sentences) {
    const lower = sentence.toLowerCase().trim()
    if (
      lower.startsWith('no,') ||
      lower.startsWith('no.') ||
      lower.startsWith('actually,') ||
      lower.startsWith('actually ') ||
      lower.startsWith('wrong') ||
      lower.startsWith("that's wrong") ||
      lower.startsWith("that's incorrect") ||
      /\buse\s+\w+[,.]?\s+not\s+\w+/i.test(lower) ||
      /\bit(?:'s| is)\s+\w+[,.]?\s+not\s+\w+/i.test(lower)
    ) {
      return true
    }
  }
  return false
}

/** Extract deduplicated learning candidates from user messages (caller decides whether to persist). */
export function extractLearnings(messages: LearnableMessage[]): LearnCandidate[] {
  const candidates: LearnCandidate[] = []
  const seenStatements = new Set<string>()

  for (const msg of messages) {
    if (msg.role !== 'user') continue
    const content = extractText(msg.content)
    if (content.length < 10) continue // too short

    // Split into sentences for per-sentence matching
    const sentences = splitSentences(content)

    for (const sentence of sentences) {
      // Try each pattern group; take the first match per sentence
      let matched = false
      for (const patterns of ALL_PATTERN_GROUPS) {
        if (matched) break
        for (const { re, type, confidence } of patterns) {
          const match = sentence.match(re)
          if (match && match[1]) {
            const statement = match[1].trim().replace(/[.!?]+$/, '')
            if (statement.length >= 10 && !seenStatements.has(statement.toLowerCase())) {
              seenStatements.add(statement.toLowerCase())
              candidates.push({ statement, type, confidence })
              matched = true
              break
            }
          }
        }
      }
    }
  }

  return candidates
}
