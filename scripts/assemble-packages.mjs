#!/usr/bin/env node
/**
 * Builds the three npm packages users install, from the built workspace:
 *
 *   node scripts/assemble-packages.mjs [--out DIR]     (default packages/plur/dist)
 *
 *   DIR/plur   @plur-ai/plur: packages/cli and packages/mcp side by side, as in
 *              the repository (cli/dist, mcp/dist, mcp/packs), so each finds the
 *              other and its own files the same way here and there.
 *   DIR/cli    @plur-ai/cli   for one release: depends on @plur-ai/plur at this
 *   DIR/mcp    @plur-ai/mcp   exact version and forwards its commands and exports.
 *
 * Run `pnpm build` first. The source folders stay what they are: workspace
 * packages that are not published themselves any more.
 */
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { dirname, join, resolve } from 'path'
import { fileURLToPath } from 'url'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const out = resolve(args.includes('--out') ? args[args.indexOf('--out') + 1] : join(REPO, 'packages', 'plur', 'dist'))
const fail = msg => { console.error(`assemble-packages: ${msg}`); process.exit(1) }
const source = (...p) => join(REPO, 'packages', ...p)
const readJson = p => JSON.parse(readFileSync(p, 'utf8'))
const put = (path, text) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text) }
const putJson = (path, value) => put(path, JSON.stringify(value, null, 2) + '\n')

const pkg = Object.fromEntries(['core', 'cli', 'mcp', 'plur'].map(n => [n, readJson(source(n, 'package.json'))]))
const { version } = pkg.plur
for (const n of ['core', 'cli', 'mcp']) if (pkg[n].version !== version) fail(`packages/${n} is at ${pkg[n].version}, packages/plur at ${version}; scripts/release.sh bumps them together.`)

/** The runtime dependencies of both halves, `workspace:` written out. */
function dependencies() {
  const all = {}
  for (const n of ['cli', 'mcp']) {
    for (const [name, range] of Object.entries(pkg[n].dependencies)) {
      const spec = range.startsWith('workspace:') ? version : range
      if (all[name] !== undefined && all[name] !== spec) fail(`cli and mcp want different ${name}: ${all[name]} and ${spec}`)
      all[name] = spec
    }
  }
  return Object.fromEntries(Object.entries(all).sort(([a], [b]) => (a < b ? -1 : 1)))
}

rmSync(out, { recursive: true, force: true })

const plur = join(out, 'plur')
for (const n of ['cli', 'mcp']) {
  if (!existsSync(source(n, 'dist', 'index.js'))) fail(`packages/${n}/dist is missing; run \`pnpm build\` first.`)
  for (const f of pkg[n].files) cpSync(source(n, f), join(plur, n, f), { recursive: true })
  // Read by `plur init` (which server is this?) and by Node (these are ES modules).
  putJson(join(plur, n, 'package.json'), { name: pkg[n].name, version, private: true, type: 'module' })
}
const { private: _unpublished, ...manifest } = pkg.plur
putJson(join(plur, 'package.json'), { ...manifest, dependencies: dependencies() })
cpSync(source('plur', 'README.md'), join(plur, 'README.md'))
for (const bin of Object.values(manifest.bin)) chmodSync(join(plur, bin), 0o755)

/** `subpath` of the old package → the export of @plur-ai/plur it now is. */
const FORWARDS = {
  cli: { '.': 'cli', './enterprise-api': 'enterprise-api' },
  mcp: { '.': 'mcp', './tools': 'tools' },
}
for (const [n, forwards] of Object.entries(FORWARDS)) {
  const { name, mcpName, bin, main, exports, engines, license, homepage, repository, keywords } = pkg[n]
  if (JSON.stringify(Object.keys(exports)) !== JSON.stringify(Object.keys(forwards))) fail(`packages/${n} exports changed; update FORWARDS`)
  const commands = Object.keys(bin).join(', ')
  for (const [subpath, target] of Object.entries(forwards)) {
    const line = `export * from '@plur-ai/plur/${target}'\n`
    put(join(out, n, exports[subpath].import), (subpath === '.' ? '#!/usr/bin/env node\n' : '') + line)
    put(join(out, n, exports[subpath].types), line)
  }
  chmodSync(join(out, n, main), 0o755)
  putJson(join(out, n, 'package.json'), {
    name, ...(mcpName ? { mcpName } : {}), version, type: 'module', bin, main, files: ['dist'], license,
    description: `Now part of @plur-ai/plur. This package runs it, so existing installs keep working (${commands}).`,
    keywords, homepage, repository, engines, exports, dependencies: { '@plur-ai/plur': version },
  })
  put(join(out, n, 'README.md'), `# ${name}\n\nThis is now part of [\`@plur-ai/plur\`](https://www.npmjs.com/package/@plur-ai/plur), which has both \`plur\` and \`plur-mcp\`.\n` +
    `In 0.25 this package depends on it and forwards to it, so existing installs, pinned client configs and imports keep working.\n\n` +
    'To switch:\n\n```\nnpm uninstall -g @plur-ai/cli @plur-ai/mcp\nnpm install -g @plur-ai/plur\nplur init\n```\n')
}
for (const n of ['plur', 'cli', 'mcp']) cpSync(join(REPO, 'LICENSE'), join(out, n, 'LICENSE'))
console.log(`assembled @plur-ai/plur, @plur-ai/cli and @plur-ai/mcp ${version} in ${out}`)
