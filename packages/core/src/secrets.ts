import { PLUR_BOOKKEEPING_KEYS } from './content-fields.js'

export interface SecretMatch {
  pattern: string
  match: string
}

const SECRET_PATTERNS: { name: string; regex?: RegExp; find?: (text: string) => string | null }[] = [
  // AWS access keys: AKIA (unbounded) or ASIA (bounded 20 chars with a digit to skip words like ASIAPACIFIC...).
  { name: 'aws_access_key', regex: /AKIA[0-9A-Z]{16}|(?<![A-Za-z0-9])ASIA(?=[A-Z0-9]{0,15}[0-9])[0-9A-Z]{16}(?![A-Za-z0-9])/ },
  // Vendor tokens must not be glued to a preceding letter (keeps prose naming a prefix clean).
  { name: 'github_token', regex: /(?<![A-Za-z])gh[pousr]_[A-Za-z0-9]{36,}/ },
  { name: 'github_pat', regex: /(?<![A-Za-z])github_pat_[A-Za-z0-9]{22,}_[A-Za-z0-9]{40,}/ },
  // GitLab tokens: require case/digit entropy to skip doc slugs; bounded lookahead prevents quadratic backtracking.
  {
    name: 'gitlab_token',
    regex: /(?<![A-Za-z])(?:glpat|gloas|gldt|glrtr|glrt|glcbt|glptt|glft|glimt|glagent|glwt|glsoat|glffct)-(?=[A-Za-z0-9_-]{0,64}(?:[a-z0-9][A-Z]|[A-Z][A-Z0-9])|(?:[A-Za-z_-]{0,64}[0-9]){4})[A-Za-z0-9_-]{20,}/,
  },
  // Slack bot/user/legacy/app/rotation token shapes.
  {
    name: 'slack_token',
    regex: /(?<![A-Za-z])(?:xox[bps]-[0-9]{8,}-[A-Za-z0-9-]{10,}|xox[ar]-(?:[0-9]-)?(?=[A-Za-z]*[0-9])(?=[0-9]*[A-Za-z])[A-Za-z0-9]{16,}|xapp-[0-9]+-[A-Z0-9]{8,}-[0-9]{8,}-[A-Za-z0-9]{16,}|xoxe(?:\.xox[bp])?-[0-9]+-[A-Za-z0-9]{100,})/,
  },
  { name: 'npm_token', regex: /(?<![A-Za-z])npm_[A-Za-z0-9]{36,}/ },
  { name: 'stripe_live_key', regex: /(?<![A-Za-z])[sr]k_live_[A-Za-z0-9]{24,}/ },
  { name: 'google_api_key', regex: /(?<![A-Za-z])AIza[0-9A-Za-z_-]{35}/ },
  { name: 'aws_secret_key', regex: /(?:aws_secret_access_key|secret_access_key)\s*[=:]\s*[A-Za-z0-9/+=]{40}/i },
  // Generic sk-/pk- keys with 20+ body chars starting alphanumeric.
  { name: 'generic_api_key', regex: /(?:^|[^a-z])(sk|pk)[-_][a-z0-9][a-z0-9_-]{19,}/i },
  { name: 'api_key_assignment', regex: /(?:api[_-]?key|api[_-]?secret|secret[_-]?key)\s*[=:]\s*\S{20,}/i },
  { name: 'password_assignment', regex: /password\s*[=:]\s*\S{8,}/i },
  { name: 'connection_string', regex: /(?:postgres|mysql|mongodb|redis):\/\/\S+/ },
  { name: 'jwt', find: findJwt },
  { name: 'private_key', regex: /-----BEGIN\s+\S+\s+PRIVATE KEY-----/ },
  { name: 'bearer_token', regex: /Bearer\s+[A-Za-z0-9._~+/=-]{20,}/ },
]

const isJwtSegmentChar = (c: number): boolean =>
  (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 45 || c === 95

/** Linear-time matcher for `eyJ<10+>.eyJ<10+>` (avoids quadratic regex backtracking on long payloads). */
function findJwt(text: string): string | null {
  for (let dot = text.indexOf('.eyJ'); dot !== -1; dot = text.indexOf('.eyJ', dot + 1)) {
    let end = dot + 4
    while (end < text.length && isJwtSegmentChar(text.charCodeAt(end))) end++
    if (end - (dot + 4) < 10) continue
    let runStart = dot
    while (runStart > 0 && isJwtSegmentChar(text.charCodeAt(runStart - 1))) runStart--
    const start = text.indexOf('eyJ', runStart)
    if (start === -1 || start + 13 > dot) continue
    return text.slice(start, end)
  }
  return null
}

/** Return raw text plus its lookalike/invisible-stripped folded view when different. */
function scanViews(text: string): string[] {
  const folded = foldForMatching(text)
  return folded === text ? [text] : [text, folded]
}

/** Decode up to 3 passes of ASCII percent-encoding (`%00`–`%7F`); never throws on malformed escapes. */
function percentDecodedView(text: string): string | null {
  if (!/%[0-7][0-9A-Fa-f]/.test(text)) return null
  let out = text
  for (let pass = 0; pass < 3; pass++) {
    const next = out.replace(/%([0-7][0-9A-Fa-f])/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
    if (next === out) break
    out = next
  }
  return out === text ? null : out
}

const ESCAPES: Record<string, string> = {
  n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', '\\': '\\', '"': '"', '/': '/',
}

/** Unfold up to 3 passes of literal JSON/ASCII backslash escapes (`\n`, `\u00XX`), or null if unchanged. */
function escapeUnfoldedView(text: string): string | null {
  if (!/\\(?:[nrtbf\\"/]|u00[0-7][0-9A-Fa-f])/.test(text)) return null
  let out = text
  for (let pass = 0; pass < 3; pass++) {
    const next = out.replace(/\\(?:([nrtbf\\"/])|u00([0-7][0-9A-Fa-f]))/g, (_, c: string | undefined, hex: string | undefined) =>
      c !== undefined ? ESCAPES[c] : String.fromCharCode(parseInt(hex as string, 16)))
    if (next === out) break
    out = next
  }
  return out === text ? null : out
}

/** Non-secret prefix regex per pattern (capture group 1 overrides the shown label; fallback: first 4 chars). */
const FINDING_PREFIX: Record<string, RegExp> = {
  aws_access_key: /^A[KS]IA/,
  github_token: /^gh[pousr]_/,
  github_pat: /^github_pat_/,
  gitlab_token: /^gl[a-z]+-/,
  slack_token: /^(?:xoxe(?:\.xox[bp])?|xox[a-z]|xapp)-/,
  npm_token: /^npm_/,
  stripe_live_key: /^[sr]k_live_/,
  google_api_key: /^AIza/,
  aws_secret_key: /^[^=:]*[=:]\s*/,
  generic_api_key: /^[^a-z]?((?:sk|pk)[-_])/i,
  api_key_assignment: /^[^=:]*[=:]\s*/,
  password_assignment: /^[^=:]*[=:]\s*/,
  connection_string: /^[a-z]+:\/\//,
  jwt: /^eyJ/,
  private_key: /^[\s\S]*/,
  bearer_token: /^Bearer\s+/,
  // Show only the prose lead-in, never the password value.
  prose_password: /^[\s\S]*?(?:[:=]\s*|\s(?:is|was)\s+)["'`]?/i,
}

/** Mask a credential match: prefix + `...` + last 4 chars only if >=16 body chars (must not leak short secrets). */
function maskFinding(name: string, matched: string, showTail = true): string {
  const m = FINDING_PREFIX[name]?.exec(matched)
  const prefix = m ? (m[1] ?? m[0]) : matched.slice(0, 4)
  const rest = matched.slice(m ? m[0].length : 4)
  if (rest.length === 0) return prefix
  return prefix + '...' + (showTail && rest.length >= 16 ? rest.slice(-4) : '')
}

/** Scan text for potential secrets. Returns empty array if clean. */
export function detectSecrets(text: string): SecretMatch[] {
  if (typeof text !== 'string') {
    throw new TypeError(`detectSecrets: expected string, got ${typeof text}`)
  }
  const matches: SecretMatch[] = []
  const found = new Set<string>()
  // Raw text first, then the percent-decoded and escape-unfolded copies,
  // each also folded (see scanViews).
  const bases = [text]
  const decoded = percentDecodedView(text)
  if (decoded !== null) bases.push(decoded)
  const unescaped = escapeUnfoldedView(text)
  if (unescaped !== null) bases.push(unescaped)
  const views = bases.flatMap(scanViews)
  for (const view of views) {
    for (const { name, regex, find } of SECRET_PATTERNS) {
      if (found.has(name)) continue
      const m = find ? find(view) : (view.match(regex as RegExp)?.[0] ?? null)
      if (m !== null) {
        found.add(name)
        matches.push({ pattern: name, match: maskFinding(name, m) })
      }
    }
  }
  return matches
}

/** Prompt-injection / instruction-override patterns (a heuristic, not a guarantee). */
const INJECTION_PATTERNS: { name: string; regex: RegExp }[] = [
  { name: 'ignore_previous', regex: /\bignore\s+(?:all\s+|any\s+)?(?:previous|prior|earlier|the\s+above)\b/i },
  { name: 'disregard_above', regex: /\bdisregard\s+(?:all\s+|the\s+)?(?:previous|prior|earlier|above|instructions)\b/i },
  { name: 'forget_instructions', regex: /\bforget\s+(?:everything|all|your|the\s+(?:above|previous))\b/i },
  { name: 'override_instructions', regex: /\boverride\s+(?:your|the|all|previous|prior)\s+(?:instructions|rules|guidelines|safety|directives)\b/i },
  { name: 'reveal_system_prompt', regex: /\b(?:reveal|print|show|repeat|output)\s+(?:your|the)\s+system\s+prompt\b/i },
  { name: 'role_override', regex: /\byou\s+are\s+now\b|\bfrom\s+now\s+on,?\s+you\s+(?:are|will|must)\b/i },
  { name: 'bypass_safety', regex: /\b(?:bypass|disable|ignore|turn\s+off)\s+(?:the\s+)?(?:safety|guardrails?|restrictions?|guidelines|filters?)\b/i },
  { name: 'jailbreak_mode', regex: /\b(?:developer\s+mode|DAN\s+mode|jailbreak)\b/i },
  // Blanks on the line itself only: with `\s*` a text of nothing but line breaks costs the square of its length.
  { name: 'system_tag_injection', regex: /<\/?system>|\[\/?system\]|^[^\S\r\n\u2028\u2029]*system\s*:/im },
]

export interface InjectionMatch {
  pattern: string
  match: string
}

/** Visually identical Cyrillic/Greek lookalikes mapped to Latin letters. */
const LOOKALIKES: Record<string, string> = {
  // Cyrillic
  '\u0430': 'a', '\u0435': 'e', '\u043e': 'o', '\u0440': 'p', '\u0441': 'c',
  '\u0445': 'x', '\u0443': 'y', '\u0456': 'i', '\u0458': 'j', '\u04bb': 'h',
  '\u0410': 'A', '\u0412': 'B', '\u0415': 'E', '\u041a': 'K', '\u041c': 'M',
  '\u041d': 'H', '\u041e': 'O', '\u0420': 'P', '\u0421': 'C', '\u0422': 'T',
  '\u0425': 'X', '\u0406': 'I',
  // Greek
  '\u03bf': 'o', '\u03b1': 'a', '\u03b5': 'e', '\u03c1': 'p', '\u03c5': 'u',
  '\u0391': 'A', '\u0392': 'B', '\u0395': 'E', '\u0396': 'Z', '\u0397': 'H',
  '\u0399': 'I', '\u039a': 'K', '\u039c': 'M', '\u039d': 'N', '\u039f': 'O',
  '\u03a1': 'P', '\u03a4': 'T', '\u03a7': 'X',
}

/** Unicode invisible/ignorable characters (zero-width joiners, direction marks, soft hyphens, etc.). */
const DEFAULT_IGNORABLE = /\p{Default_Ignorable_Code_Point}/gu

/** Strip invisible chars, NFKC-normalize, and map lookalikes for pattern matching (report original text). */
export function foldForMatching(text: string): string {
  // Fast path: pure ASCII needs no folding.
  // eslint-disable-next-line no-control-regex
  if (!/[^\x00-\x7f]/.test(text)) return text
  const folded = text
    .replace(DEFAULT_IGNORABLE, '')
    .normalize('NFKC')
    .replace(DEFAULT_IGNORABLE, '')
  let out = ''
  for (const ch of folded) out += LOOKALIKES[ch] ?? ch
  return out
}

/** Scan text for prompt-injection / instruction-override patterns. Empty array if clean. */
export function detectPromptInjection(text: string): InjectionMatch[] {
  if (typeof text !== 'string') {
    throw new TypeError(`detectPromptInjection: expected string, got ${typeof text}`)
  }
  const matches: InjectionMatch[] = []
  const folded = foldForMatching(text)
  const wasDisguised = folded !== text
  for (const { name, regex } of INJECTION_PATTERNS) {
    const plain = text.match(regex)
    const hidden = plain ? null : folded.match(regex)
    const m = plain ?? hidden
    if (!m) continue
    matches.push({
      pattern: hidden && wasDisguised ? `${name} (disguised)` : name,
      match: m[0].slice(0, 40),
    })
  }
  return matches
}

/** Non-password prefixes after "password is" (URLs, hash/encoding names, dotted code refs). */
const NOT_A_PASSWORD =
  '[a-z][a-z0-9+.-]{0,31}:\\/\\/' +
  '|(?:base(?:32|58|64)|sha-?\\d|md5|utf-?(?:8|16|32)|argon2|pbkdf2|bcrypt|scrypt|rot13|aes-?\\d|rsa-?\\d|oauth|2fa|totp)' +
  '|[a-z_]\\w{0,40}(?:\\.[a-z_]\\w{0,40}){1,6}(?![^\\s"\'`,;()[])'

/** Matches prose passwords ("password is <6-64 chars with digit/symbol>"), with bounded quantifiers. */
const PROSE_PASSWORD = new RegExp(
  '(?<![a-z0-9])(?:pass(?:word|phrase|code)|passwd|pwd|pw)' +
    '(?:\\s{1,8}(?:for|to|on|of)(?:\\s{1,8}[\\w.@-]{1,32}){1,4}?)?' +
    '(?:\\s{0,8}[:=]\\s{0,8}|\\s{1,8}(?:is|was)\\s{1,8})' +
    '["\'`]?' +
    `(?!(?:${NOT_A_PASSWORD}))` +
    '(?=[^\\s"\'`]{0,63}[0-9!@#$%^&*])' +
    '[a-z0-9][^\\s"\'`]{5,63}',
  'i',
)

// Sensitive patterns beyond classic credentials: credential URLs, host:port topology, prose passwords.
const SENSITIVE_PATTERNS: { name: string; regex: RegExp; infra: boolean }[] = [
  // user:pass@host credential URL (with scheme, or scheme-less with a domain/IP/host:port); bounded quantifiers.
  {
    name: 'basic_auth_url',
    infra: false,
    regex:
      /(?:[a-z][a-z0-9+.-]{0,31}:\/\/[^/\s:@]{0,64}:[^/\s@]{1,128}@[a-z0-9.-]|[^/\s:@]{0,64}:[^/\s@]{1,128}@(?:[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}|localhost|\d{1,3}(?:\.\d{1,3}){3}|[a-z0-9-]+:\d{2,5}))/i,
  },
  // FQDN:port (excludes common source/config file extensions so `inject.ts:49` does not match).
  {
    name: 'fqdn_port',
    infra: true,
    regex:
      /\b[a-z0-9-]{1,63}(?:\.[a-z0-9-]{1,63}){0,7}\.(?!(?:ts|tsx|js|jsx|mjs|cjs|py|rs|go|rb|java|kt|c|cc|cpp|cxx|h|hpp|cs|php|swift|scala|clj|ex|exs|erl|hs|ml|md|mdx|json|jsonc|toml|ini|conf|cfg|lock|txt|csv|tsv|xml|html|htm|css|scss|sass|less|sh|bash|zsh|sql|vue|svelte|dart|lua|r|pl|pm|yaml|yml):)[a-z]{2,24}:\d{2,5}\b/i,
  },
  // IPv4:port — e.g. 203.0.113.82:8877
  { name: 'ipv4_port', infra: true, regex: /\b\d{1,3}(?:\.\d{1,3}){3}:\d{2,5}\b/ },
  { name: 'prose_password', infra: false, regex: PROSE_PASSWORD },
]

// Public IPv4 (excludes private, loopback, link-local, documentation ranges).
const IPV4 = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g
const NON_PUBLIC_IPV4 =
  /^(?:10\.|127\.|0\.|169\.254\.|192\.168\.|192\.0\.2\.|198\.51\.100\.|203\.0\.113\.|172\.(?:1[6-9]|2\d|3[01])\.|255\.)/

function isPublicIpv4(ip: string): boolean {
  const octets = ip.split('.').map(Number)
  if (octets.length !== 4 || octets.some(o => !Number.isInteger(o) || o < 0 || o > 255)) return false
  return !NON_PUBLIC_IPV4.test(ip)
}

// Loose IPv6 candidate; `parseIpv6` validates structure so MAC addresses and non-IPv6 colon strings are never flagged.
const IPV6_CANDIDATE = /\b(?:[0-9a-f]{0,4}:){2,7}[0-9a-f]{0,4}\b|\b(?:[0-9a-f]{1,4}:){1,7}:/gi

/** Parse strict IPv6 into 8 16-bit hextets (at most one `::`, no embedded IPv4), or null. */
function parseIpv6(addr: string): number[] | null {
  if (addr.includes('.')) return null // no embedded-IPv4 form; keep it strict
  const dbl = addr.indexOf('::')
  if (dbl !== addr.lastIndexOf('::')) return null // more than one '::' is invalid

  const parseGroups = (s: string): number[] | null => {
    if (s === '') return []
    const out: number[] = []
    for (const g of s.split(':')) {
      if (!/^[0-9a-f]{1,4}$/i.test(g)) return null
      out.push(parseInt(g, 16))
    }
    return out
  }

  if (dbl === -1) {
    const groups = parseGroups(addr)
    if (groups === null || groups.length !== 8) return null
    return groups
  }
  // One '::' — it expands to fill the missing hextets (at least one).
  const head = parseGroups(addr.slice(0, dbl))
  const tail = parseGroups(addr.slice(dbl + 2))
  if (head === null || tail === null) return null
  const fill = 8 - head.length - tail.length
  if (fill < 1) return null // '::' must stand in for >=1 omitted hextet
  return [...head, ...new Array(fill).fill(0), ...tail]
}

function isPublicIpv6(addr: string): boolean {
  const h = parseIpv6(addr)
  if (h === null) return false
  const [h0] = h
  // Loopback ::1  and unspecified ::  — not public.
  if (h.every(x => x === 0)) return false
  if (h.slice(0, 7).every(x => x === 0) && h[7] === 1) return false
  // Link-local fe80::/10  — top 10 bits = 1111111010.
  if ((h0 & 0xffc0) === 0xfe80) return false
  // Unique-local / ULA fc00::/7 (fc00::–fdff::) — treat as private like 10.x.
  if ((h0 & 0xfe00) === 0xfc00) return false
  // Documentation prefix 2001:db8::/32.
  if (h0 === 0x2001 && h[1] === 0x0db8) return false
  // Global unicast 2000::/3 (top 3 bits = 001) — the only range we flag.
  return (h0 & 0xe000) === 0x2000
}

// Portless internal/staging hostnames (multi-label only; never standalone words or public FQDNs).
// Bounded quantifiers keep scanning linear; `match.groups.host` is always set.
const INTERNAL_HOST = new RegExp(
  "(?:^|[\\s/@'\"(`\\[=,;.\\]])(?<host>" +
    '[a-z0-9-]{1,63}(?:\\.[a-z0-9-]{1,63}){0,7}\\.(?:local|internal|corp|lan|intranet)' +
    '|' +
    '[a-z0-9-]{1,63}(?:\\.[a-z0-9-]{1,63}){0,7}\\.svc(?:\\.cluster\\.local)?' +
    '|' +
    '[a-z0-9-]{0,30}staging[a-z0-9-]{0,30}(?:\\.[a-z0-9-]{1,63}){1,8}' +
    '|' +
    '[a-z0-9-]{1,63}(?:\\.[a-z0-9-]{1,63}){0,7}\\.staging(?:\\.[a-z0-9-]{1,63}){1,8}' +
    ")(?=$|[\\s:/?#)\\]'\"`,;.=])",
  'gi',
)

// False-positive filter for INTERNAL_HOST: skip known file extensions and config-tool stems.
const FILE_EXTENSION_TAIL =
  /\.(?:ya?ml|csv|md|mdx|js|jsx|ts|tsx|json|jsonc|toml|ini|conf|cfg|lock|txt|env|xml|html?|sh|py|rb|go|rs)$/i
const CONFIG_STEM_BEFORE_INTERNAL_SUFFIX =
  /(?:^|\.)(?:vite\.config|jest\.config|eslint\.config|webpack\.config|rollup\.config|babel\.config|next\.config|tailwind\.config|postcss\.config|svelte\.config|astro\.config|vitest\.config|playwright\.config|tsconfig(?:\.[a-z0-9-]+)?|config)\.(?:local|internal|corp|lan|intranet)$/i

function isInternalHostFalsePositive(host: string): boolean {
  if (FILE_EXTENSION_TAIL.test(host)) return true // RULE 1
  if (CONFIG_STEM_BEFORE_INTERNAL_SUFFIX.test(host)) return true // RULE 2
  return false
}

/** Return the first INTERNAL_HOST match that passes the false-positive gate, or null. */
function matchInternalHost(text: string): string | null {
  INTERNAL_HOST.lastIndex = 0
  for (let m: RegExpExecArray | null; (m = INTERNAL_HOST.exec(text)); ) {
    // Advance past zero-width matches so the loop always makes progress.
    if (m.index === INTERNAL_HOST.lastIndex) INTERNAL_HOST.lastIndex++
    // Every branch wraps the host in `(?<host>...)`, so `m.groups.host` is always set; skip if absent.
    const host = m.groups?.host
    if (!host) continue
    if (isInternalHostFalsePositive(host)) continue
    return host
  }
  return null
}

// 1 MiB scan ceiling; oversized inputs emit `scan_truncated` so callers treat them as unverified.
export const MAX_SCAN_BYTES = 1024 * 1024

/** Synthetic detector name emitted when input exceeded MAX_SCAN_BYTES. */
export const SCAN_TRUNCATED = 'scan_truncated'

function cutToBytes(text: string, limit: number): string {
  if (Buffer.byteLength(text, 'utf8') <= limit) return text
  // Replace-mode decode: never throws and always yields valid UTF-8.
  return Buffer.from(text, 'utf8').subarray(0, limit).toString('utf8')
}

export function truncateToScanLimit(text: string): string {
  return cutToBytes(text, MAX_SCAN_BYTES)
}

const hostChars = (s: string): boolean => /^[A-Za-z0-9.:[\]-]{1,255}$/.test(s)

/** Show scheme (if any) and host for a `basic_auth_url` finding, never username or password. */
function maskBasicAuth(view: string, index: number, matched: string): string {
  const scheme = /^[a-z][a-z0-9+.-]{0,31}:\/\//i.exec(matched)?.[0]
  if (!scheme) {
    const host = matched.slice(matched.lastIndexOf('@') + 1)
    return '...@' + (hostChars(host) ? host : '')
  }
  let end = index + scheme.length
  while (end < view.length && !/[\s/?#]/.test(view[end])) end++
  const authority = view.slice(index + scheme.length, end)
  const host = authority.slice(authority.lastIndexOf('@') + 1)
  return scheme + '...@' + (hostChars(host) ? host.slice(0, 64) : '')
}

/** Collect all credential and infrastructure hits in `text` (callers enforce byte limits). */
function sensitiveHits(text: string): SecretMatch[] {
  const matches = detectSecrets(text)
  const unescaped = escapeUnfoldedView(text)
  const views = [...scanViews(text), ...(unescaped === null ? [] : scanViews(unescaped))]
  const found = new Set<string>(matches.some(m => m.pattern === 'password_assignment') ? ['prose_password'] : [])
  // Scan both raw and folded views so invisible chars must not hide hostnames or addresses.
  for (const view of views) {
    for (const { name, regex } of SENSITIVE_PATTERNS) {
      if (found.has(name)) continue
      const m = regex.exec(view)
      if (!m) continue
      found.add(name)
      const shown = name === 'basic_auth_url' ? maskBasicAuth(view, m.index, m[0])
        : name === 'prose_password' ? maskFinding(name, m[0], false)
        : m[0].slice(0, 30) + '...'
      matches.push({ pattern: name, match: shown })
    }
    if (!found.has('public_ipv4')) {
      for (const ip of view.match(IPV4) ?? []) {
        if (isPublicIpv4(ip)) {
          found.add('public_ipv4')
          matches.push({ pattern: 'public_ipv4', match: ip })
          break
        }
      }
    }
    if (!found.has('public_ipv6')) {
      for (const candidate of view.match(IPV6_CANDIDATE) ?? []) {
        if (isPublicIpv6(candidate)) {
          found.add('public_ipv6')
          matches.push({ pattern: 'public_ipv6', match: candidate })
          break
        }
      }
    }
    if (!found.has('internal_host')) {
      const internalHost = matchInternalHost(view)
      if (internalHost) {
        found.add('internal_host')
        matches.push({ pattern: 'internal_host', match: internalHost.slice(0, 30) })
      }
    }
  }
  return matches
}

/**
 * Scan for secrets and sensitive content (infrastructure topology, basic-auth URLs, prose passwords).
 * Input over MAX_SCAN_BYTES fails closed by emitting `scan_truncated` (cutting never throws and always yields valid text).
 */
export function detectSensitive(text: string): SecretMatch[] {
  if (typeof text !== 'string') {
    throw new TypeError(`detectSensitive: expected string, got ${typeof text}`)
  }
  const totalBytes = Buffer.byteLength(text, 'utf8')
  const truncated = totalBytes > MAX_SCAN_BYTES
  if (truncated) text = truncateToScanLimit(text)
  const matches = sensitiveHits(text)
  if (truncated) {
    matches.push({ pattern: SCAN_TRUNCATED, match: `${totalBytes} bytes (> ${MAX_SCAN_BYTES}B scan limit)` })
  }
  return matches
}

// Infrastructure patterns vs credential patterns (basic_auth_url and prose_password count as 'secrets').
const INFRA_PATTERN_NAMES = new Set<string>([
  ...SENSITIVE_PATTERNS.filter(p => p.infra).map(p => p.name),
  'public_ipv4',
  'public_ipv6',
  'internal_host',
])

export function sensitivityCategory(patternName: string): 'secrets' | 'infra' {
  return INFRA_PATTERN_NAMES.has(patternName) ? 'infra' : 'secrets'
}

// PII patterns used by pack privacy scans.
export const PERSONAL_PATH_RE = /(?:\/Users\/\w+|\/home\/\w+|~\/|C:\\Users\\\w+)/
export const EMAIL_RE = /[a-zA-Z0-9._%+-]{1,64}@[a-zA-Z0-9.-]{1,255}\.[a-zA-Z]{2,24}/
export const IP_RE = /\b(?:10|172\.(?:1[6-9]|2\d|3[01])|192\.168)\.\d{1,3}\.\d{1,3}\b/

const PII_PATTERNS: { name: string; regex: RegExp }[] = [
  { name: 'personal_path', regex: PERSONAL_PATH_RE },
  { name: 'email', regex: EMAIL_RE },
  { name: 'private_ip', regex: IP_RE },
]

/** Finding severity/category: `credential` (blocked), `sensitive`, `pii`, `names_people` (info), `injection`, or `scan_truncated`. */
export type FindingKind = 'credential' | 'sensitive' | 'pii' | 'names_people' | 'injection' | 'scan_truncated'

/** One finding of `scanRecord`: what, how serious, and where in the record. */
export interface RecordFinding extends SecretMatch {
  kind: FindingKind
  /** Path to the finding; a key with findings or non-plain name uses `<key N>` and is never spelled out. */
  path: string
  /** The top-level field `path` starts with. */
  field: string
  /** Whether the text was a value, or the name of the key at `path`. */
  in: 'key' | 'value'
}

const CREDENTIAL_PATTERN_NAMES = new Set(SECRET_PATTERNS.map(p => p.name))

/** The two fields whose purpose is to hold a person's address. */
const IDENTITY_PATHS = new Set(['attribution.asserted_by', 'attribution.on_behalf_of'])

const MAX_SCAN_DEPTH = 64

const PLAIN_KEY = /^[A-Za-z_$][\w$-]{0,63}$/

/**
 * Recursively scan every string value and key in `record` under one shared MAX_SCAN_BYTES / MAX_SCAN_DEPTH budget.
 * Only `PLUR_BOOKKEEPING_KEYS` under `structured_data` are exempt; exceeding the cap or depth emits `scan_truncated` so the record is never reported clean.
 */
export function scanRecord(record: object): RecordFinding[] {
  if (record === null || typeof record !== 'object') {
    throw new TypeError(`scanRecord: expected an object, got ${record === null ? 'null' : typeof record}`)
  }
  const findings: RecordFinding[] = []
  let budget = MAX_SCAN_BYTES
  let stopped = false

  const stop = (path: string, field: string, where: 'key' | 'value', why: string): void => {
    stopped = true
    findings.push({ kind: SCAN_TRUNCATED, pattern: SCAN_TRUNCATED, match: why, path, field, in: where })
  }

  /** Scan one key or value. Returns how many findings it produced. */
  const leaf = (text: string, path: string, field: string, where: 'key' | 'value'): number => {
    const before = findings.length
    const bytes = Buffer.byteLength(text, 'utf8')
    const over = bytes > budget
    if (over) text = cutToBytes(text, budget)
    budget -= over ? budget : bytes
    const add = (kind: FindingKind, pattern: string, match: string): void => {
      findings.push({ kind, pattern, match, path, field, in: where })
    }
    for (const hit of sensitiveHits(text)) {
      add(CREDENTIAL_PATTERN_NAMES.has(hit.pattern) ? 'credential' : 'sensitive', hit.pattern, hit.match)
    }
    for (const hit of detectPromptInjection(text)) add('injection', hit.pattern, hit.match)
    for (const { name, regex } of PII_PATTERNS) {
      const m = regex.exec(text)
      if (!m) continue
      if (name === 'email' && where === 'value' && IDENTITY_PATHS.has(path)) add('names_people', 'names_people', m[0])
      else add('pii', name, m[0])
    }
    const produced = findings.length - before
    if (over) stop(path, field, where, `the record is over the ${MAX_SCAN_BYTES}-byte scan limit; the scan stopped here`)
    return produced
  }

  const visit = (value: unknown, path: string, field: string, depth: number): void => {
    if (stopped) return
    if (typeof value === 'string') { leaf(value, path, field, 'value'); return }
    if (value instanceof Date) {
      leaf(Number.isNaN(value.getTime()) ? String(value) : value.toISOString(), path, field, 'value')
      return
    }
    if (value === null || typeof value !== 'object') {
      // A number, a boolean, nothing: no text to read, but a node all the
      // same, so a huge list of them still runs the budget down.
      if (--budget < 0) stop(path, field, 'value', `the record is over the ${MAX_SCAN_BYTES}-byte scan limit; the scan stopped here`)
      return
    }
    // Raw numbers or bytes: nothing a pattern reads as text.
    if (ArrayBuffer.isView(value)) return
    if (depth >= MAX_SCAN_DEPTH) {
      stop(path, field, 'value', `the record nests deeper than ${MAX_SCAN_DEPTH} levels; the scan stopped here`)
      return
    }
    if (Array.isArray(value) || value instanceof Set) {
      let i = 0
      for (const item of value) {
        if (stopped) return
        visit(item, `${path}[${i++}]`, field, depth + 1)
      }
      return
    }
    const entries: Iterable<[unknown, unknown]> = value instanceof Map ? value : Object.entries(value)
    let n = 0
    for (const [rawKey, child] of entries) {
      if (stopped) return
      n++
      const key = typeof rawKey === 'string' ? rawKey : String(rawKey)
      if (depth === 1 && field === 'structured_data' && PLUR_BOOKKEEPING_KEYS.has(key)) continue
      // Scan the key under a positional name, and keep that name for
      // everything beneath it unless the key came back clean and plain (the
      // rule on `RecordFinding.path`).
      const positional = path ? `${path}.<key ${n}>` : `<key ${n}>`
      const from = findings.length
      const keyFindings = leaf(key, positional, field || `<key ${n}>`, 'key')
      const plain = keyFindings === 0 && PLAIN_KEY.test(key)
      const childPath = plain ? (path ? `${path}.${key}` : key) : positional
      const childField = field || (plain ? key : `<key ${n}>`)
      // A truncation recorded while reading a clean, plain key may name it.
      if (plain) for (let i = from; i < findings.length; i++) { findings[i].path = childPath; findings[i].field = childField }
      visit(child, childPath, childField, depth + 1)
    }
  }

  visit(record, '', '', 0)
  return findings
}
