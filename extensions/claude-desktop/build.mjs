#!/usr/bin/env node
// Builds the Claude Desktop extension (an MCP Bundle, .mcpb) from the built
// @plur-ai/mcp in this workspace.
//
//   node extensions/claude-desktop/build.mjs [--out DIR] [--no-pack]
//
// Run `pnpm build` first. The bundle layout, under DIR/bundle:
//   manifest.json, icon.png, README.md, LICENSE
//   server/index.js              imports @plur-ai/mcp (its CLI; `desktop` starts the server)
//   server/node_modules/...      @plur-ai/mcp, @plur-ai/core and their production
//                                dependencies, copied from the pnpm store
// Optional dependencies (the embedding model runtime, SQLite and Postgres
// drivers) are left out: they are native, per platform, and PLUR runs without
// them (keyword search, YAML store). Then `mcpb pack` (the official packer, a
// pinned devDependency) validates the manifest and writes DIR/plur-<version>.mcpb.
import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { dirname, join, resolve, sep } from 'path'
import { execFileSync } from 'child_process'
import { fileURLToPath } from 'url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = realpathSync(resolve(HERE, '..', '..'))
const args = process.argv.slice(2)
const out = resolve(args.includes('--out') ? args[args.indexOf('--out') + 1] : join(HERE, 'dist'))
const pack = !args.includes('--no-pack')

const readJson = p => JSON.parse(readFileSync(p, 'utf8'))
const fail = msg => { console.error(`build.mjs: ${msg}`); process.exit(1) }

const manifest = readJson(join(HERE, 'manifest.json'))
const mcpDir = join(REPO, 'packages', 'mcp')
const mcpPkg = readJson(join(mcpDir, 'package.json'))
if (manifest.version !== mcpPkg.version) {
  fail(`manifest.json is at ${manifest.version} but @plur-ai/mcp is at ${mcpPkg.version}; scripts/release.sh bumps both.`)
}
if (!existsSync(join(mcpDir, 'dist', 'index.js'))) fail('packages/mcp/dist is missing; run `pnpm build` first.')

const bundle = join(out, 'bundle')
rmSync(bundle, { recursive: true, force: true })
mkdirSync(join(bundle, 'server', 'node_modules'), { recursive: true })
for (const f of ['manifest.json', 'icon.png', 'README.md']) cpSync(join(HERE, f), join(bundle, f))
cpSync(join(REPO, 'LICENSE'), join(bundle, 'LICENSE'))
writeFileSync(join(bundle, 'server', 'package.json'), JSON.stringify({ name: 'plur-claude-desktop', private: true, type: 'module' }, null, 2) + '\n')
writeFileSync(join(bundle, 'server', 'index.js'), "// Claude Desktop starts this file; @plur-ai/mcp's CLI reads the command (desktop) from argv.\nimport '@plur-ai/mcp'\n")

/** The directory `name` resolves to from `fromDir`, as Node looks it up (nearest node_modules upward). */
function locate(name, fromDir) {
  for (let d = fromDir; ; d = dirname(d)) {
    const c = join(d, 'node_modules', name)
    if (existsSync(join(c, 'package.json'))) return realpathSync(c)
    if (dirname(d) === d) return null
  }
}

const workspaceVersions = { '@plur-ai/core': readJson(join(REPO, 'packages', 'core', 'package.json')).version, '@plur-ai/mcp': mcpPkg.version }
/** name -> version placed at server/node_modules/<name>. */
const top = new Map()
let copied = 0

/** Copy package `realDir` to `dest`: a workspace package as published (its `files`), anything else whole. */
function copyPackage(realDir, dest, pkg) {
  if (realDir.startsWith(join(REPO, 'packages') + sep)) {
    mkdirSync(dest, { recursive: true })
    for (const f of pkg.files ?? []) if (existsSync(join(realDir, f))) cpSync(join(realDir, f), join(dest, f), { recursive: true })
    const published = { ...pkg }
    for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
      if (!published[field]) continue
      published[field] = Object.fromEntries(Object.entries(published[field]).map(([n, v]) => [n, String(v).startsWith('workspace:') ? workspaceVersions[n] ?? v : v]))
    }
    delete published.devDependencies
    delete published.scripts
    writeFileSync(join(dest, 'package.json'), JSON.stringify(published, null, 2) + '\n')
  } else {
    cpSync(realDir, dest, { recursive: true, dereference: true, filter: src => !src.slice(realDir.length).split(sep).includes('node_modules') })
  }
  copied++
}

/** Install the production dependencies of the package at `realDir` (installed at `installDir`). */
function installDeps(realDir, installDir, pkg) {
  const peers = Object.keys(pkg.peerDependencies ?? {}).filter(n => !pkg.peerDependenciesMeta?.[n]?.optional)
  for (const name of [...Object.keys(pkg.dependencies ?? {}), ...peers]) {
    const depDir = locate(name, realDir)
    if (!depDir) {
      if (peers.includes(name)) continue
      fail(`${pkg.name} depends on ${name}, which is not installed; run \`pnpm install\`.`)
    }
    const depPkg = readJson(join(depDir, 'package.json'))
    const placed = top.get(name)
    if (placed === depPkg.version) continue
    // Same rule as npm's hoisting: one copy at the top, a second version
    // nested under the package that needs it.
    let dest
    if (placed === undefined) {
      top.set(name, depPkg.version)
      dest = join(bundle, 'server', 'node_modules', name)
    } else {
      dest = join(installDir, 'node_modules', name)
      if (existsSync(dest)) continue
    }
    copyPackage(depDir, dest, depPkg)
    installDeps(depDir, dest, depPkg)
  }
}

const mcpDest = join(bundle, 'server', 'node_modules', '@plur-ai', 'mcp')
top.set('@plur-ai/mcp', mcpPkg.version)
copyPackage(realpathSync(mcpDir), mcpDest, mcpPkg)
installDeps(realpathSync(mcpDir), mcpDest, mcpPkg)
console.log(`bundle: ${bundle} (${copied} packages)`)

if (pack) {
  const file = join(out, `plur-${manifest.version}.mcpb`)
  rmSync(file, { force: true })
  const cli = join(REPO, 'packages', 'mcp', 'node_modules', '@anthropic-ai', 'mcpb', 'dist', 'cli', 'cli.js')
  if (!existsSync(cli)) fail('@anthropic-ai/mcpb is not installed; run `pnpm install`.')
  execFileSync(process.execPath, [cli, 'pack', bundle, file], { stdio: 'inherit' })
  if (!existsSync(file)) fail(`mcpb pack wrote no ${file}`)
  console.log(`packed: ${file}`)
}
