#!/usr/bin/env node
/**
 * Runtime circular-import gate for packages/<pkg>/src using the repo's
 * TypeScript compiler API (zero external dependencies).
 *
 * Distinguishes runtime imports/re-exports from `import type` / `export type`
 * and type-only named specifiers. Runs Tarjan's SCC algorithm and exits 1
 * when the number of runtime strongly connected components exceeds `--max`
 * (default 0).
 *
 * Usage:
 *   node scripts/check-cycles.mjs [--max 0] [--json] [--edges]
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PACKAGES_DIR = path.join(REPO, 'packages')

const args = process.argv.slice(2)
const maxIdx = args.indexOf('--max')
const MAX_SCCS = maxIdx >= 0 ? Number(args[maxIdx + 1]) : 0
const JSON_OUT = args.includes('--json')
const SHOW_EDGES = args.includes('--edges')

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

function resolveImport(fromFile, spec, fileSet) {
  if (!spec || !spec.startsWith('.')) return null
  const base = path.resolve(path.dirname(fromFile), spec)
  const candidates = [
    base,
    base.replace(/\.js$/, '.ts'),
    base.replace(/\.mjs$/, '.mts'),
    base + '.ts',
    path.join(base, 'index.ts'),
  ]
  for (const c of candidates) {
    if (fileSet.has(c)) return c
  }
  return null
}

function runtimeImportsOf(file, fileSet) {
  const code = fs.readFileSync(file, 'utf8')
  const sf = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const targets = new Set()

  function addSpec(spec) {
    const resolved = resolveImport(file, spec, fileSet)
    if (resolved && resolved !== file) targets.add(resolved)
  }

  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt)) {
      const spec = stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier) ? stmt.moduleSpecifier.text : null
      const clause = stmt.importClause
      if (!clause) {
        addSpec(spec) // side-effect import
        continue
      }
      if (clause.isTypeOnly) continue
      const hasDefault = Boolean(clause.name)
      let hasRuntimeNamed = false
      if (clause.namedBindings) {
        if (ts.isNamespaceImport(clause.namedBindings)) {
          hasRuntimeNamed = true
        } else if (ts.isNamedImports(clause.namedBindings)) {
          hasRuntimeNamed = clause.namedBindings.elements.some(el => !el.isTypeOnly)
        }
      }
      if (hasDefault || hasRuntimeNamed) addSpec(spec)
    } else if (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
      if (stmt.isTypeOnly) continue
      if (!stmt.exportClause) {
        addSpec(stmt.moduleSpecifier.text) // export * from ...
      } else if (ts.isNamespaceExport(stmt.exportClause)) {
        addSpec(stmt.moduleSpecifier.text)
      } else if (ts.isNamedExports(stmt.exportClause)) {
        if (stmt.exportClause.elements.some(el => !el.isTypeOnly)) {
          addSpec(stmt.moduleSpecifier.text)
        }
      }
    }
  }

  // Also detect dynamic import('./...') calls
  function visit(node) {
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length > 0 &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      addSpec(node.arguments[0].text)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)

  return [...targets]
}

function tarjan(nodes, adj) {
  let index = 0
  const indices = new Map()
  const lowlink = new Map()
  const onStack = new Set()
  const stack = []
  const sccs = []

  function strongConnect(v) {
    indices.set(v, index)
    lowlink.set(v, index)
    index++
    stack.push(v)
    onStack.add(v)

    for (const w of adj.get(v) || []) {
      if (!indices.has(w)) {
        strongConnect(w)
        lowlink.set(v, Math.min(lowlink.get(v), lowlink.get(w)))
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v), indices.get(w)))
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const comp = []
      while (true) {
        const w = stack.pop()
        onStack.delete(w)
        comp.push(w)
        if (w === v) break
      }
      if (comp.length > 1) sccs.push(comp.sort())
    }
  }

  for (const n of nodes) {
    if (!indices.has(n)) strongConnect(n)
  }
  return sccs.sort((a, b) => b.length - a.length || a[0].localeCompare(b[0]))
}

const allFiles = []
for (const pkg of fs.readdirSync(PACKAGES_DIR)) {
  const srcDir = path.join(PACKAGES_DIR, pkg, 'src')
  if (fs.existsSync(srcDir)) walkTs(srcDir, allFiles)
}
const fileSet = new Set(allFiles)
const adj = new Map()
for (const f of allFiles) {
  adj.set(f, runtimeImportsOf(f, fileSet))
}

const rel = f => path.relative(PACKAGES_DIR, f)
const sccs = tarjan(allFiles, adj)

if (JSON_OUT) {
  const out = sccs.map(comp => {
    const set = new Set(comp)
    const edges = []
    for (const u of comp) {
      for (const v of adj.get(u) || []) {
        if (set.has(v)) edges.push([rel(u), rel(v)])
      }
    }
    return { size: comp.length, files: comp.map(rel), ...(SHOW_EDGES ? { edges } : {}) }
  })
  console.log(JSON.stringify({ runtimeSccCount: sccs.length, sccs: out }, null, 2))
} else {
  console.log(`Runtime circular SCCs: ${sccs.length} (max allowed: ${MAX_SCCS})`)
  for (let i = 0; i < sccs.length; i++) {
    const comp = sccs[i]
    console.log(`  SCC ${i + 1} (${comp.length} files): ${comp.map(rel).join(', ')}`)
    if (SHOW_EDGES) {
      const set = new Set(comp)
      for (const u of comp) {
        const internal = (adj.get(u) || []).filter(v => set.has(v))
        if (internal.length) console.log(`    ${rel(u)} -> ${internal.map(rel).join(', ')}`)
      }
    }
  }
}

if (sccs.length > MAX_SCCS) {
  console.error(`FAIL: found ${sccs.length} runtime circular SCC(s), exceeding limit ${MAX_SCCS}.`)
  process.exit(1)
}
