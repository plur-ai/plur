#!/usr/bin/env node

import { spawn } from 'child_process'
import { existsSync } from 'fs'
import { basename, dirname, extname, join } from 'path'
import { fileURLToPath } from 'url'

import { VERSION } from './version.js'

// Also what makes the published typings a module.
export { VERSION }

const HELP = `plur-mcp v${VERSION} — persistent memory for AI agents

Usage:
  plur-mcp                           Start the MCP server (stdio transport)
  plur-mcp init                      Set up PLUR (the same as: plur init)
  plur-mcp packs <subcommand>        Manage knowledge packs (the same as: plur packs)
  plur-mcp desktop                   Start as the Claude Desktop extension (applies its settings first)
  plur-mcp --help                    Show this help message
  plur-mcp --version                 Show version

Environment:
  PLUR_PATH             Storage location (default: ~/.plur/)

Quick start:
  npx @plur-ai/plur init

Docs: https://plur.ai · https://github.com/plur-ai/plur
`

async function runCli(cliArgs: string[], fallbackCmd: string): Promise<number> {
  const self = fileURLToPath(import.meta.url)
  const cli = join(dirname(self), '..', '..', 'cli', basename(dirname(self)), `index${extname(self)}`)
  if (!existsSync(cli)) {
    process.stderr.write(`This copy of the PLUR server has no CLI alongside it. Run: npx @plur-ai/plur ${fallbackCmd}\n`)
    return 1
  }
  const child = spawn(process.execPath, [...process.execArgv, cli, ...cliArgs], { stdio: 'inherit' })
  return new Promise(resolve => {
    child.once('error', err => { process.stderr.write(`plur ${cliArgs[0]} could not be started: ${err.message}\n`); resolve(1) })
    child.once('close', code => resolve(code ?? 1))
  })
}

/**
 * `plur-mcp init` is `plur init`: the CLI beside this server, in the published
 * package and in the repository alike (`cli/` next to `mcp/`, built or from
 * source). This command has always set up Claude Code and the bundled packs,
 * so it asks for both by name.
 */
function runInit(args: string[]): Promise<number> {
  return runCli(['init', '--claude', '--packs', ...args], 'init')
}

function runPacks(args: string[]): Promise<number> {
  return runCli(['packs', ...args], 'packs')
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
  process.exit(await runPacks(process.argv.slice(3)))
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
