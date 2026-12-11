#!/usr/bin/env bash
# smoke-install.sh: install the packages the way users do, from npm's point of view.
#
#   scripts/smoke-install.sh [OLD]      OLD: the published version to upgrade from (default 0.24.1)
#
# Packs this build, serves it from a throwaway registry on 127.0.0.1
# (scripts/local-registry.mjs; nothing is published) and checks:
#   1. a fresh `npm install -g @plur-ai/plur`, its size, `plur init`, `plur uninstall`;
#   2. OLD @plur-ai/cli + @plur-ai/mcp upgraded in place, before and after init;
#   3. the switch from those two to @plur-ai/plur;
#   4. the same commands through npx, pinned and not;
#   5. imports of both old packages' entry points.
# Every home, npm prefix and store is a temp folder. Run `pnpm build` first; needs network.
#
# Environment: PLUR_SMOKE_TARBALLS  use these tarballs instead of packing
#              PLUR_SMOKE_MODEL     a model cache to copy in, to check semantic search too
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OLD="${1:-0.24.1}"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/plur-install-XXXXXX")"
# The real path. On macOS the temp folder is reached through a link (/var -> /private/var).
# PLUR sees a folder by its real path, so a folder rule written here with the linked path
# (memory_on below) matched nothing there: the hook took the home for an undecided folder,
# loaded no memory and showed no notice.
WORK="$(cd "$WORK" && pwd -P)"
REGISTRY_PID=""
trap '[ -n "$REGISTRY_PID" ] && kill "$REGISTRY_PID" 2>/dev/null; rm -rf "$WORK"' EXIT

pass=0; fail=0
say() { printf '\n\033[1m%s\033[0m\n' "$*"; }
ok()  { printf '  \033[32mPASS\033[0m  %s\n' "$*"; pass=$((pass+1)); }
bad() { printf '  \033[31mFAIL\033[0m  %s\n' "$*"; fail=$((fail+1)); }
is()  { if [ "$2" = "$3" ]; then ok "$1"; else bad "$1: expected '$3', got '$2'"; fi; }

TARBALLS="${PLUR_SMOKE_TARBALLS:-$WORK/tarballs}"
if [ -z "${PLUR_SMOKE_TARBALLS:-}" ]; then
  mkdir -p "$TARBALLS"
  node "$ROOT/scripts/assemble-packages.mjs" --out "$WORK/packages" >/dev/null
  for dir in "$ROOT/packages/core" "$WORK/packages/plur" "$WORK/packages/cli" "$WORK/packages/mcp"; do
    (cd "$dir" && pnpm pack --pack-destination "$TARBALLS" >/dev/null)
  done
fi
NEW=$(tar -xzOf "$TARBALLS"/plur-ai-plur-*.tgz package/package.json | node -p 'JSON.parse(require("fs").readFileSync(0)).version')
if [ "$NEW" = "$OLD" ]; then
  echo "This build has the version it would upgrade from ($OLD). Bump it first, or stamp it: node scripts/ci-stamp-version.mjs smoke" >&2
  exit 2
fi
node "$ROOT/scripts/local-registry.mjs" "$TARBALLS" > "$WORK/registry" & REGISTRY_PID=$!
for _ in $(seq 50); do [ -s "$WORK/registry" ] && break; sleep 0.1; done

# A machine of its own: `machine <name>` makes it, `on <command>` runs there.
machine() {
  M="$WORK/$1"; mkdir -p "$M/home/.claude" "$M/home/.config/opencode" "$M/prefix/bin" "$M/tmp"; cd "$M/home"
}
on() {
  env -i HOME="$M/home" PATH="$M/prefix/bin:$(dirname "$(command -v node)"):/usr/bin:/bin" TMPDIR="$M/tmp" PLUR_NO_UPDATE_CHECK=1 \
    npm_config_prefix="$M/prefix" npm_config_cache="$WORK/npm-cache" npm_config_registry="$(cat "$WORK/registry")" \
    npm_config_update_notifier=false npm_config_fund=false npm_config_audit=false npm_config_loglevel=error "$@"
}
# The version an MCP command answers `initialize` with, when it also lists tools.
cat > "$WORK/ask.mjs" <<'JS'
import { spawn } from 'child_process'
const child = spawn(process.argv[2], process.argv.slice(3), { stdio: ['pipe', 'pipe', 'inherit'] })
const send = m => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n')
const done = line => { console.log(line); child.kill(); process.exit(0) }
setTimeout(() => done('no answer'), 180_000)
child.on('error', e => done(e.message)).on('exit', c => done(`exited ${c}`))
let buffer = '', version
child.stdout.on('data', d => {
  buffer += d
  for (let i; (i = buffer.indexOf('\n')) >= 0; buffer = buffer.slice(i + 1)) {
    const m = JSON.parse(buffer.slice(0, i))
    if (m.id === 1) { version = m.result.serverInfo.version; send({ method: 'notifications/initialized' }); send({ id: 2, method: 'tools/list' }) }
    if (m.id === 2) done(m.result.tools.some(t => t.name === 'plur_learn') ? version : 'no tools')
  }
})
send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '1' } } })
JS
ask() { on node "$WORK/ask.mjs" "$@" 2>/dev/null; }
# The command a client config registers, one word per line.
claude_entry()   { node -p 'const e = JSON.parse(require("fs").readFileSync(".claude.json")).mcpServers.plur; [e.command, ...e.args].join("\n")'; }
opencode_entry() { node -p 'JSON.parse(require("fs").readFileSync(".config/opencode/opencode.json")).mcp.plur.command.join("\n")'; }
ask_entry() { local argv=() word; while IFS= read -r word; do argv+=("$word"); done < <("$1"); ask "${argv[@]}"; }
hook() { on sh -c '"$HOME/.plur/bin/plur-hook" --version'; }

# The owner's decision that memory is on in this home; without it memory commands refuse.
memory_on() { printf 'version: 1\nfolders:\n  - path: %s\n    plur: "on"\n' "$M/home" > .plur/folders.yaml; }

say "1. Fresh: npm install -g @plur-ai/plur ($NEW)"
machine fresh
on npm install -g @plur-ai/plur >/dev/null
is "plur --version" "$(on plur --version)" "$NEW"
is "plur-mcp --version" "$(on plur-mcp --version)" "$NEW"
is "before init, recall says why it is keyword only" "$(on plur doctor --json --no-handshake 2>/dev/null | grep -c 'embedding library is not installed' || true)" 1
on plur init --no-prompt > "$M/init.log" 2>&1 || bad "plur init: $(tail -3 "$M/init.log")"
grep -q '^Embedding library: installed in' "$M/init.log" && ok "plur init installs the embedding library" || bad "embedding library: $(grep '^Embedding' "$M/init.log")"
size=$(du -sm "$M/prefix" "$M/home/.plur/embedder" | awk '{ s += $1 } END { print s }')
[ "$size" -le 300 ] && ok "package and embedding library: $size MB (limit 300)" || bad "$size MB, over the 300 MB limit"
is "the server Claude Code starts" "$(ask_entry claude_entry)" "$NEW"
is "the server opencode starts" "$(ask_entry opencode_entry)" "$NEW"
is "plur mcp" "$(ask plur mcp)" "$NEW"
is "the hook launcher" "$(hook)" "$NEW"
if [ -n "${PLUR_SMOKE_MODEL:-}" ]; then
  mkdir -p .plur/embedder/models && cp -rL "$PLUR_SMOKE_MODEL/." .plur/embedder/models/
  is "semantic search loads from ~/.plur/embedder" "$(on env PLUR_INTERNAL_PROBE=1 HF_HUB_OFFLINE=1 plur _embedder-probe 2>/dev/null | node -p 'const r = JSON.parse(require("fs").readFileSync(0)); r.modelLoaded || r.lastError')" true
fi
memory_on
on plur learn 'the smoke test was here' --scope global >/dev/null
on plur uninstall >/dev/null
is "plur uninstall leaves no hook, server or launcher" "$(grep -rlE 'plur-hook|plur-mcp|@plur-ai' .claude .claude.json .config 2>/dev/null | grep -vc plur-backup || true)$(ls .plur/bin 2>/dev/null || true)" 0
grep -q 'smoke test was here' .plur/engrams.yaml && ok "memories stay" || bad "memories are gone"

say "2. Upgrade in place: @plur-ai/cli and @plur-ai/mcp $OLD -> $NEW"
machine upgrade
on npm install -g "@plur-ai/cli@$OLD" "@plur-ai/mcp@$OLD" >/dev/null
on plur init --no-prompt >/dev/null 2>&1
is "before: the server Claude Code starts" "$(ask_entry claude_entry)" "$OLD"
on npm install -g @plur-ai/cli@latest @plur-ai/mcp@latest >/dev/null
is "plur --version" "$(on plur --version)" "$NEW"
is "plur-mcp --version" "$(on plur-mcp --version)" "$NEW"
is "without init: the server Claude Code starts" "$(ask_entry claude_entry)" "$NEW"
is "without init: the server opencode starts" "$(ask_entry opencode_entry)" "$NEW"
is "without init: the hook launcher" "$(hook)" "$NEW"
# What OLD's own `plur init` left behind decides what the upgrade finds. Up to 0.24 the
# embedding library came inside the package, so the upgraded install has none until
# `plur init` runs, and it says so once. From 0.25.0 on, `plur init` puts the library into
# ~/.plur/embedder, where the upgrade still finds it: there is nothing to say.
OLD_INIT_INSTALLS_LIBRARY=$(node -e 'const [major, minor] = process.argv[1].split(".").map(Number); console.log(major > 0 || minor >= 25 ? 1 : 0)' "$OLD")
first_message() { echo "{\"session_id\":\"$1\",\"cwd\":\"$M/home\",\"hook_event_name\":\"UserPromptSubmit\",\"prompt\":\"how do we deploy\"}" | on sh -c '"$HOME/.plur/bin/plur-hook" hook-inject' | grep -c 'npx @plur-ai/plur init' || true; }
if [ "$OLD_INIT_INSTALLS_LIBRARY" = 1 ]; then
  is "without init: the embedding library $OLD installed is still found" "$(on plur doctor --json --no-handshake 2>/dev/null | grep -c 'embedding library is not installed' || true)" 0
  is "without init: plur status has nothing to say about semantic search" "$(on plur status | grep -c 'npx @plur-ai/plur init' || true)" 0
  memory_on
  is "without init: the first conversation does not mention it" "$(first_message s1)" 0
else
  is "without init: plur status names the command for semantic search" "$(on plur status | grep -c 'npx @plur-ai/plur init' || true)" 1
  memory_on
  is "without init: the first conversation says so" "$(first_message s1)" 1
  is "and the next one does not" "$(first_message s2)" 0
fi
on plur init --no-prompt >/dev/null 2>&1 && ok "plur init" || bad "plur init"
is "after init: plur status has nothing to say" "$(on plur status | grep -c 'npx @plur-ai/plur init' || true)" 0
is "after init: the server Claude Code starts" "$(ask_entry claude_entry)" "$NEW"

say "3. Switch to @plur-ai/plur"
on sh -c 'npm rm -g @plur-ai/cli @plur-ai/mcp && npm i -g @plur-ai/plur@latest && plur init --no-prompt' >/dev/null 2>&1 && ok "the documented update command" || bad "the documented update command"
is "the server Claude Code starts" "$(ask_entry claude_entry)" "$NEW"
is "the server opencode starts" "$(ask_entry opencode_entry)" "$NEW"
is "the hook launcher" "$(hook)" "$NEW"
is "one set of hooks" "$(grep -c 'hook-session-guard' .claude/settings.json)" 1

# The update line 0.24 and older print, run by someone who has switched. npm
# refuses it, because one package owns a command, and says to use --force.
OLD_HINT='npm i -g @plur-ai/cli@latest @plur-ai/mcp@latest && plur init --no-prompt'
on sh -c "$OLD_HINT" >/dev/null 2>&1 && bad "npm let a second package take the plur command" || ok "the old update line is refused"
is "plur is still there" "$(on plur --version)" "$NEW"
on sh -c "${OLD_HINT/-g/-g --force}" >/dev/null 2>&1 && ok "the old update line with --force" || bad "the old update line with --force"
on sh -c 'npm rm -g @plur-ai/cli @plur-ai/mcp && npm i -g @plur-ai/plur@latest' >/dev/null 2>&1 || bad "the documented update after that"
is "plur after the documented update" "$(on plur --version)" "$NEW"
is "plur-mcp after the documented update" "$(on plur-mcp --version)" "$NEW"
machine switch
on npm install -g "@plur-ai/cli@$OLD" "@plur-ai/mcp@$OLD" >/dev/null
on sh -c 'npm rm -g @plur-ai/cli @plur-ai/mcp && npm i -g @plur-ai/plur@latest' >/dev/null 2>&1 || bad "the switch straight from $OLD"
is "plur after the switch straight from $OLD" "$(on plur --version)" "$NEW"

say "4. npx, no global install"
machine npx
is "a config pinned to $OLD" "$(ask npx -y "@plur-ai/mcp@$OLD")" "$OLD"
is "a config with no pin" "$(ask npx -y @plur-ai/mcp)" "$NEW"
is "a config pinned to $NEW" "$(ask npx -y "@plur-ai/mcp@$NEW")" "$NEW"
is "npx @plur-ai/plur mcp" "$(ask npx -y "@plur-ai/plur@$NEW" mcp)" "$NEW"
is "npx @plur-ai/cli" "$(on npx -y @plur-ai/cli --version)" "$NEW"
on npx -y @plur-ai/mcp init --no-prompt --no-embedder >/dev/null 2>&1 && ok "npx @plur-ai/mcp init" || bad "npx @plur-ai/mcp init"
is "the server it registers" "$(ask_entry claude_entry)" "$NEW"
is "the hook launcher" "$(hook)" "$NEW"

say "5. Imports"
machine imports
on npm init -y >/dev/null
on npm install @plur-ai/mcp @plur-ai/cli @plur-ai/core >/dev/null
is "@plur-ai/mcp/tools" "$(on node --input-type=module -e 'const m = await import("@plur-ai/mcp/tools"); console.log(m.getToolDefinitions("lean").length > 0)')" true
is "@plur-ai/cli/enterprise-api" "$(on node --input-type=module -e 'const m = await import("@plur-ai/cli/enterprise-api"); console.log(m.CLI_VERSION, typeof m.deviceSignIn, typeof m.patchCodexEntry)')" "$NEW function function"
is "one copy of core" "$(find node_modules -path '*/@plur-ai/core/package.json' | wc -l | tr -d ' ')" 1
printf "import { getToolDefinitions } from '@plur-ai/mcp/tools'\nimport * as server from '@plur-ai/mcp'\nimport { parseGlobalFlags } from '@plur-ai/cli'\nimport { CLI_VERSION } from '@plur-ai/cli/enterprise-api'\nexport const x = [getToolDefinitions('lean').length, server, parseGlobalFlags, CLI_VERSION]\n" > use.mts
on npm install typescript@5.9.3 @types/node@22 >/dev/null
types=$(on npx tsc --noEmit --strict --target es2022 --module nodenext use.mts 2>&1 | grep -E "@plur-ai/(mcp|cli|plur|gateway)|use\.mts" | head -5 || true)
is "their typings resolve without skipLibCheck (#1819)" "$types" ""

say "Result"
printf '  %d passed, %d failed\n\n' "$pass" "$fail"
[ "$fail" -eq 0 ]
