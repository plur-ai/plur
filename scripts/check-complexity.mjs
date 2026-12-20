#!/usr/bin/env node
/**
 * Complexity & large-file ratchet gate for packages/<pkg>/src using the repo's
 * TypeScript compiler API (zero external dependencies).
 *
 * Measures:
 *   - Files exceeding `--max-file-loc` (default 1000)
 *   - Functions exceeding `--max-fn-lines` (default 50) or `--max-mccabe` (default 10)
 *   - Peak McCabe across the codebase
 *
 * Enforces non-regression against ratchet ceilings:
 *   --max-large-files <N>  (default 2; tighten to 0 in Gate 2)
 *   --max-peak-mccabe <N>  (default 109; tighten in Gate 2)
 *   --max-violations  <N>  (default 733; tighten monotonically)
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PACKAGES_DIR = path.join(REPO, 'packages')

const args = process.argv.slice(2)
function numArg(flag, fallback) {
  const i = args.indexOf(flag)
  return i >= 0 ? Number(args[i + 1]) : fallback
}

const MAX_FILE_LOC = numArg('--max-file-loc', 1000)
const MAX_FN_LINES = numArg('--max-fn-lines', 50)
const MAX_MCCABE = numArg('--max-mccabe', 10)
const MAX_LARGE_FILES = numArg('--max-large-files', 2)
const MAX_PEAK_MCCABE = numArg('--max-peak-mccabe', 109)
const MAX_VIOLATIONS = numArg('--max-violations', 758)
const JSON_OUT = args.includes('--json')

function walkTs(dir, out = []) {
  if (!fs.existsSync(dir)) return out
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue
      walkTs(full, out)
    } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
      out.push(full)
    }
  }
  return out
}

function isFnLike(n) {
  return (
    ts.isFunctionDeclaration(n) ||
    ts.isMethodDeclaration(n) ||
    ts.isArrowFunction(n) ||
    ts.isFunctionExpression(n) ||
    ts.isConstructorDeclaration(n) ||
    ts.isGetAccessorDeclaration(n) ||
    ts.isSetAccessorDeclaration(n)
  )
}

function fnName(n) {
  if (n.name && ts.isIdentifier(n.name)) return n.name.text
  if (n.name && ts.isStringLiteral(n.name)) return n.name.text
  if (ts.isConstructorDeclaration(n)) return 'constructor'
  if (n.parent && ts.isVariableDeclaration(n.parent) && ts.isIdentifier(n.parent.name)) {
    return n.parent.name.text
  }
  if (n.parent && ts.isPropertyAssignment(n.parent) && ts.isIdentifier(n.parent.name)) {
    return n.parent.name.text
  }
  return '<anon>'
}

function mccabeOf(fnNode) {
  let cc = 1
  function walk(node) {
    if (node !== fnNode && isFnLike(node)) return
    switch (node.kind) {
      case ts.SyntaxKind.IfStatement:
      case ts.SyntaxKind.ForStatement:
      case ts.SyntaxKind.ForInStatement:
      case ts.SyntaxKind.ForOfStatement:
      case ts.SyntaxKind.WhileStatement:
      case ts.SyntaxKind.DoStatement:
      case ts.SyntaxKind.CatchClause:
      case ts.SyntaxKind.ConditionalExpression:
        cc++
        break
      case ts.SyntaxKind.CaseClause:
        cc++
        break
      case ts.SyntaxKind.BinaryExpression: {
        const op = node.operatorToken.kind
        if (
          op === ts.SyntaxKind.AmpersandAmpersandToken ||
          op === ts.SyntaxKind.BarBarToken ||
          op === ts.SyntaxKind.QuestionQuestionToken
        ) {
          cc++
        }
        break
      }
    }
    ts.forEachChild(node, walk)
  }
  if (fnNode.body) walk(fnNode.body)
  return cc
}

const files = []
for (const pkg of fs.readdirSync(PACKAGES_DIR)) {
  const srcDir = path.join(PACKAGES_DIR, pkg, 'src')
  if (fs.existsSync(srcDir)) walkTs(srcDir, files)
}

const largeFiles = []
const violations = []
let peakMccabe = 0
let peakFn = null

for (const file of files) {
  const text = fs.readFileSync(file, 'utf8')
  const lines = text.split('\n')
  const rel = path.relative(PACKAGES_DIR, file)
  if (lines.length > MAX_FILE_LOC) {
    largeFiles.push({ file: rel, loc: lines.length })
  }
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  function visit(node) {
    if (isFnLike(node) && node.body) {
      const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
      const end = sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1
      const span = end - start + 1
      const cc = mccabeOf(node)
      if (cc > peakMccabe) {
        peakMccabe = cc
        peakFn = `${rel}:${fnName(node)}:${start}`
      }
      if (span > MAX_FN_LINES || cc > MAX_MCCABE) {
        violations.push({ file: rel, name: fnName(node), line: start, lines: span, mccabe: cc })
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
}

largeFiles.sort((a, b) => b.loc - a.loc)
violations.sort((a, b) => b.mccabe - a.mccabe || b.lines - a.lines)

if (JSON_OUT) {
  console.log(
    JSON.stringify(
      {
        largeFilesCount: largeFiles.length,
        largeFiles,
        violationsCount: violations.length,
        peakMccabe,
        peakFn,
        topHotspots: violations.slice(0, 15),
      },
      null,
      2,
    ),
  )
} else {
  console.log(
    `Complexity ratchet: largeFiles=${largeFiles.length} (<= ${MAX_LARGE_FILES}), ` +
      `violations=${violations.length} (<= ${MAX_VIOLATIONS}), ` +
      `peakMccabe=${peakMccabe} (<= ${MAX_PEAK_MCCABE}, at ${peakFn})`,
  )
}

const errs = []
if (largeFiles.length > MAX_LARGE_FILES) {
  errs.push(`large files (>${MAX_FILE_LOC} LOC): ${largeFiles.length} > ${MAX_LARGE_FILES}`)
}
if (violations.length > MAX_VIOLATIONS) {
  errs.push(`complexity violations: ${violations.length} > ${MAX_VIOLATIONS}`)
}
if (peakMccabe > MAX_PEAK_MCCABE) {
  errs.push(`peak McCabe: ${peakMccabe} > ${MAX_PEAK_MCCABE} (${peakFn})`)
}
if (errs.length) {
  console.error('FAIL:', errs.join('; '))
  process.exit(1)
}
