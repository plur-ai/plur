#!/usr/bin/env node

import { spawn } from 'child_process'
import { existsSync } from 'fs'
import { basename, dirname, extname, join } from 'path'
import { fileURLToPath } from 'url'
import { homedir } from 'os'

import { VERSION } from './version.js'

// Also what makes the published typings a module.
export { VERSION }

const HELP = `plur-mcp v${VERSION} — persistent memory for AI agents

Usage:
  plur-mcp                           Start the MCP server (stdio transport)
  plur-mcp init                      Set up PLUR (the same as: plur init)
  plur-mcp packs install <path>      Install a knowledge pack from a local directory
  plur-mcp packs list                List installed knowledge packs
  plur-mcp packs uninstall <name>    Uninstall a knowledge pack by name
  plur-mcp desktop                   Start as the Claude Desktop extension (applies its settings first)
  plur-mcp --help                    Show this help message
  plur-mcp --version                 Show version

Environment:
  PLUR_PATH             Storage location (default: ~/.plur/)

Quick start:
  npx @plur-ai/plur init

Docs: https://plur.ai · https://github.com/plur-ai/plur
`

/**
 * `plur-mcp init` is `plur init`: the CLI beside this server, in the published
 * package and in the repository alike (`cli/` next to `mcp/`, built or from
 * source). This command has always set up Claude Code and the bundled packs,
 * so it asks for both by name.
 */
async function runInit(args: string[]): Promise<number> {
  const self = fileURLToPath(import.meta.url)
  const cli = join(dirname(self), '..', '..', 'cli', basename(dirname(self)), `index${extname(self)}`)
  if (!existsSync(cli)) {
    process.stderr.write('This copy of the PLUR server has no installer. Run: npx @plur-ai/plur init\n')
    return 1
  }
  const child = spawn(process.execPath, [...process.execArgv, cli, 'init', '--claude', '--packs', ...args], { stdio: 'inherit' })
  return new Promise(resolve => {
    child.once('error', err => { process.stderr.write(`plur init could not be started: ${err.message}\n`); resolve(1) })
    child.once('close', code => resolve(code ?? 1))
  })
}

// --- Packs subcommands ---

async function runPacks(): Promise<void> {
  const plurPath = process.env.PLUR_PATH ?? join(homedir(), '.plur')
  const { Plur, memoryRefusal } = await import('@plur-ai/core')
  // The folder decision, as for `plur packs`: only listing works everywhere.
  const refusal = process.argv[3] === 'list' ? null : memoryRefusal({ root: plurPath })
  if (refusal) {
    process.stderr.write(refusal.message + '\n')
    process.exit(1)
  }
  const { packsCommand } = await import('./packs-cli.js')
  const plur = new Plur({ path: plurPath })

  // The branch logic lives in `packs-cli.ts` so it can be tested without
  // spawning a process. This function's only job is streams and exit.
  const result = await packsCommand(process.argv.slice(3), plur)
  if (result.stdout) process.stdout.write(result.stdout)
  if (result.stderr) process.stderr.write(result.stderr)
  if (result.exitCode !== 0) process.exit(result.exitCode)
}

// --- Main execution ---

const arg = process.argv[2]

if (arg === '--help' || arg === '-h') {
  process.stdout.write(HELP)
  process.exit(0)
}

if (arg === '--version' || arg === '-v') {
  process.stdout.write(`${VERSION}\n`)
  process.exit(0)
}

if (arg === 'init') {
  // Non-zero when the MCP registration did not happen.
  process.exit(await runInit(process.argv.slice(3)))
}

if (arg === 'packs') {
  await runPacks()
  process.exit(0)
}

if (arg === 'desktop') {
  const { runDesktop } = await import('./desktop.js')
  runDesktop().catch(err => {
    console.error('Failed to start PLUR MCP server:', err)
    process.exit(1)
  })
} else if (arg === 'serve' || arg === undefined) {
  const { runStdio } = await import('./server.js')
  runStdio().catch(err => {
    console.error('Failed to start PLUR MCP server:', err)
    process.exit(1)
  })
} else {
  console.error(`Unknown command: ${arg}\nRun plur-mcp --help for usage.`)
  process.exit(1)
}
