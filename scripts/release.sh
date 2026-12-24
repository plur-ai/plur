#!/bin/bash
# PLUR Release Script
# Usage: ./scripts/release.sh <version> [--claw <claw-version>] [--dsh <dsh-version>] [--opencode <opencode-version>] [--dry-run] [--skip-tweet] [--preview-tweet] [--trust-ci] [--no-website]
#        ./scripts/release.sh <version> --tweet-only
#
# Modes:
#   default          Full release (bump, build, test, commit, tag, push,
#                    canary npm staging + owner passkey approval + smoke
#                    test + promote, PyPI publish,
#                    GH release, website deploy, tweet) for core/mcp/cli and
#                    the adapters (claw, dsh, opencode), all at <version>.
#   --claw <ver>     Publish @plur-ai/claw at <ver> instead of <version>.
#   --dsh <ver>      Publish @plur-ai/dsh at <ver> instead of <version>.
#   --opencode <ver> Publish @plur-ai/opencode at <ver> instead of <version>.
#                    Every package keeps one version (owner decision, 0.24.0);
#                    these overrides are for an exceptional release only.
#   --dry-run        Every check up to and including step 3.8 (PyPI tools,
#                    bump, build, test, tweet preview, free versions, website),
#                    print the `npm stage publish` command for every package
#                    (stages nothing), then stop before commit.
#                    Files ARE mutated (versions bumped) — revert with git.
#   --preview-tweet  Print the tweet that would be posted for <version>, exit.
#                    No file mutations, no network. Use to iterate CHANGELOG
#                    copy until the tweet fits 280 chars.
#   --tweet-only     POSTS PUBLICLY to X: the release tweet and reply for
#                    <version>, then exits. Publishes no packages and touches
#                    no files — for re-posting after a deleted or reworded
#                    announcement, where re-running the release is impossible
#                    because its versions are already published (step 3.7
#                    would correctly refuse). Requires the v<version> tag on
#                    origin, and must be the only flag. Iterate the copy with
#                    --preview-tweet first; this mode is not for that. When
#                    run from a terminal it asks y/N before posting; without
#                    a terminal on stdin it posts without asking.
#   --skip-tweet     Full release but don't post to X.
#   --trust-ci       Replace the LOCAL test suite (step 3) with a verification
#                    that HEAD equals origin/main and that the four required CI
#                    contexts are green on that exact commit. Same safety
#                    purpose, different evidence: use when the release machine
#                    is too contended for the timing-sensitive suites to pass
#                    honestly (four aborts on 2026-08-18, every failure a flake
#                    passing in isolation). The tree still differs from the
#                    verified commit by the version bumps this script just
#                    made — the packaged-artifact smoke test downstream is what
#                    covers those, as it does on every release. In every
#                    mode, the Windows real-editor checks (windows-editors,
#                    #1605) must be green on HEAD, which must be origin/main.
#   --no-website     Skip website pre-flight (Step 3.8) and deploy (Step 8).
#                    Normally a missing website checkout, a stale version in
#                    it, or (without a deploy key) a live site behind <version>
#                    is a hard abort. This flag makes the skip explicit. The
#                    pending deploy is named again before the tweet and in the
#                    final summary; complete it manually.
#
# Tweet validation: tweet text is generated from CHANGELOG and validated
# (length ≤ 270) BEFORE step 4 (git). A too-long tweet would fail at the X
# API call AFTER npm + PyPI + GH release have already published — partial-
# publish exposure. Validating early catches it before any irreversible
# action.
#
# Step order:
#   0.5 Plugin core-range check: every plugin's @plur-ai/core requirement must
#       include <version> (#1831; scripts/check-plugin-core-range.mjs)
#   0.6 PyPI preflight: `build`, twine >= 6.1 and the upload token are present
#   1.  Version bumps (core packages, then claw, dsh, opencode)
#   2.  Build all packages
#   3.  Run tests
#   3.4 Validate X credentials (read-only probe; abort if dead)
#   3.5 Validate tweet length (abort if > 270 chars)
#   3.6 Manifest gate: abort if a user-facing PR merged since the last tag is
#       undeclared in the CHANGELOG (issue #544; see RELEASING.md)
#   3.7 Pre-flight: every target version must be publishable (not already taken)
#   3.8 Website version pre-flight: index.html softwareVersion must == $VERSION,
#       and without a deploy key the live site must already serve $VERSION
#   3.9 Packaged-artefact smoke: pack tarballs, install clean, drive the public API
#   3.92 Install smoke: fresh, upgrade and npx installs against a local registry
#   4.  Commit + tag + push
#   5a. Stage npm to @next (canary): pack, `npm stage publish`, wait for
#       validation, then PAUSE for the owner's passkey approval (#1904)
#   5b. Smoke test (npx by exact version; retries on npm-propagation ETARGET)
#   5c. Promote @next → @latest
#   6.  Publish PyPI (hermes)
#   7.  GitHub release
#   8.  Website deploy (rsync when there is a deploy key) + live version check
#   9.  Post tweet
#
#   --preview-tweet and --tweet-only exit before step 0. --tweet-only runs only
#   its own gates (released tag on origin, tweet and reply within budget) and
#   step 9's poster, and never reaches step 1.
#
# Environment overrides:
#   WEBSITE_DIR     Path to website repo (default: ../website relative to plur)
#   DEPLOY_KEY      Path to SSH deploy key (default: ~/Data/.datacore/env/credentials/deploy_key)
#   DEPLOY_TARGET   rsync target (default: deploy@209.38.243.88:/var/www/sites/plur.ai/)
#
# Requirements:
#   - npm authenticated as plur9 with the stage-only publish token
#     (`creds get npm-publish-plur9 --consumer plur-release`); the owner's
#     passkey approves each staged package at Step 5a (#1904)
#   - On Linux, a `sed -i ''` shim first on PATH (see RELEASING.md)
#   - PYPI_TOKEN_PLUR_HERMES from `creds get pypi-tokens --consumer plur-release`,
#     fetched with the system Python first on PATH (a virtualenv makes it
#     print an empty value; see RELEASING.md)
#   - X API credentials (PLUR_X_*), updated in
#     .datacore/secrets/spaces/5-plur.env then `creds sync`.
#     .datacore/env/.env is GENERATED — editing it there is lost.
#   - python3 with `build` and twine >= 6.1 (a virtualenv first on PATH is fine
#     once the token is fetched); checked at Step 0.6
#   - gh CLI authenticated
#   - pnpm installed
#   - rsync + ssh available (for website deploy)
#   - curl (for live-version verification)

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO_ROOT"

# --- Parse args ---
VERSION=""
DRY_RUN=false
TRUST_CI=false
SKIP_TWEET=false
PREVIEW_TWEET=false
TWEET_ONLY=false
NO_WEBSITE=false
CLAW_VERSION=""
DSH_VERSION=""
OPENCODE_VERSION=""

while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY_RUN=true; shift ;;
    --skip-tweet) SKIP_TWEET=true; shift ;;
    --trust-ci) TRUST_CI=true; shift ;;
    --preview-tweet) PREVIEW_TWEET=true; shift ;;
    --tweet-only) TWEET_ONLY=true; shift ;;
    --no-website) NO_WEBSITE=true; shift ;;
    --claw)
      shift
      CLAW_VERSION="${1:-}"
      # Bug class (0.20.0 audit, B1): consuming the next argv slot
      # unconditionally means `--claw --dry-run` silently swallows --dry-run
      # as the "version" and DRY_RUN stays false — a real release runs when
      # the operator asked for a dry run. Reject an empty value or one that
      # looks like another flag, at parse time, before it can propagate.
      if [ -z "$CLAW_VERSION" ] || [[ "$CLAW_VERSION" == --* ]]; then
        echo "FAIL: --claw requires a version argument (e.g. --claw 0.5.0), got '${CLAW_VERSION:-<nothing>}'" >&2
        exit 1
      fi
      shift
      ;;
    --dsh)
      shift
      DSH_VERSION="${1:-}"
      if [ -z "$DSH_VERSION" ] || [[ "$DSH_VERSION" == --* ]]; then
        echo "FAIL: --dsh requires a version argument (e.g. --dsh 0.1.0-rc.7), got '${DSH_VERSION:-<nothing>}'" >&2
        exit 1
      fi
      shift
      ;;
    --opencode)
      shift
      OPENCODE_VERSION="${1:-}"
      if [ -z "$OPENCODE_VERSION" ] || [[ "$OPENCODE_VERSION" == --* ]]; then
        echo "FAIL: --opencode requires a version argument (e.g. --opencode 0.2.0), got '${OPENCODE_VERSION:-<nothing>}'" >&2
        exit 1
      fi
      shift
      ;;
    --*)
      # Fatal, not a warning: a misspelled safety flag (`--dryrun` for
      # `--dry-run`, `--skip-tweets` for `--skip-tweet`) must not let the run
      # carry on without it. With --tweet-only that would post publicly; on a
      # release it would publish when a rehearsal was asked for.
      echo "FAIL: unknown flag: $1 — nothing was run." >&2
      echo "      Known flags: --dry-run --skip-tweet --preview-tweet --tweet-only --trust-ci --no-website --claw <ver> --dsh <ver> --opencode <ver>" >&2
      exit 1
      ;;
    *)
      # Fatal for the same reason as an unknown flag: `0.20.0 dry-run` (dashes
      # lost) ran a full release when a rehearsal was asked for (#1255).
      if [ -n "$VERSION" ]; then
        echo "FAIL: unexpected argument '$1' after version '$VERSION' — nothing was run." >&2
        echo "      Flags start with two dashes, e.g. --dry-run." >&2
        exit 1
      fi
      VERSION="$1"
      shift
      ;;
  esac
done

if [ -z "$VERSION" ] || [[ "$VERSION" == --* ]]; then
  echo "Usage: ./scripts/release.sh <version> [--dry-run] [--skip-tweet] [--preview-tweet] [--tweet-only] [--trust-ci] [--no-website] [--claw <ver>] [--dsh <ver>] [--opencode <ver>]"
  echo "Example: ./scripts/release.sh 0.9.4"
  exit 1
fi

# --tweet-only posts publicly, and its block runs before anything reads the
# other flags — so a combined flag would be silently ignored while the post
# still happens. `--tweet-only --skip-tweet` would post despite saying "do not
# post"; `--tweet-only --dry-run` would post despite asking for a rehearsal.
# Refuse every combination at parse time rather than guess which one was meant.
if [ "$TWEET_ONLY" = true ]; then
  CONFLICTS=""
  [ "$DRY_RUN" = true ] && CONFLICTS="$CONFLICTS --dry-run"
  [ "$SKIP_TWEET" = true ] && CONFLICTS="$CONFLICTS --skip-tweet"
  [ "$PREVIEW_TWEET" = true ] && CONFLICTS="$CONFLICTS --preview-tweet"
  [ "$TRUST_CI" = true ] && CONFLICTS="$CONFLICTS --trust-ci"
  [ "$NO_WEBSITE" = true ] && CONFLICTS="$CONFLICTS --no-website"
  [ -n "$CLAW_VERSION" ] && CONFLICTS="$CONFLICTS --claw"
  [ -n "$DSH_VERSION" ] && CONFLICTS="$CONFLICTS --dsh"
  [ -n "$OPENCODE_VERSION" ] && CONFLICTS="$CONFLICTS --opencode"
  if [ -n "$CONFLICTS" ]; then
    echo "FAIL: --tweet-only posts to X and must be used alone; also got:$CONFLICTS" >&2
    echo "      To see the copy without posting: ./scripts/release.sh $VERSION --preview-tweet" >&2
    exit 1
  fi
fi

# Version SHAPE gate (0.19.1 adversarial audit, finding 3): this string is
# sed-written into version constants and interpolated into a `/bin/sh -lc`
# config command. The parity tests check equality, not shape — a malformed
# value would pass them and land verbatim in user configs.
#
# Applied to VERSION and to every adapter version override (--claw, --dsh,
# --opencode) that was actually provided: the 0.20.0 audit (B1) found the
# parse loop for those three flags would swallow a following flag (e.g.
# `--opencode --dry-run`) as the version string. The parse-time guard above
# now rejects an empty or flag-shaped value outright, but a value that is
# non-empty and doesn't start with `--` (garbage like "latest" or a
# not-quite-semver typo) would still slip through without this shape check —
# it is what gets sed-written into version.ts/package.json and interpolated
# downstream, same as VERSION.
validate_version_shape() {
  local label="$1" ver="$2"
  if ! [[ "$ver" =~ ^[0-9]+\.[0-9]+\.[0-9]+([.-][0-9A-Za-z.]+)?$ ]]; then
    echo "FAIL: '$ver' is not a release-shaped version for $label (expected e.g. 0.19.1)"
    exit 1
  fi
}
validate_version_shape "VERSION" "$VERSION"

# Version parity (owner decision, 0.24.0): every PLUR package ships at the
# release version, so the adapters ride along with every release. A flag still
# overrides one adapter's version. Set here, after the --tweet-only conflict
# check above, which must see only the flags that were actually passed.
CLAW_VERSION="${CLAW_VERSION:-$VERSION}"
DSH_VERSION="${DSH_VERSION:-$VERSION}"
OPENCODE_VERSION="${OPENCODE_VERSION:-$VERSION}"

[ -n "$CLAW_VERSION" ] && validate_version_shape "--claw" "$CLAW_VERSION"
[ -n "$DSH_VERSION" ] && validate_version_shape "--dsh" "$DSH_VERSION"
[ -n "$OPENCODE_VERSION" ] && validate_version_shape "--opencode" "$OPENCODE_VERSION"

# Load env
ENV_FILE="$HOME/Data/.datacore/env/.env"
if [ -f "$ENV_FILE" ]; then
  set -a; source "$ENV_FILE"; set +a
fi

# Tweet length budget: X allows 280 chars. We cap at 270 to leave headroom
# for emoji-counted-as-2 quirks and trailing-newline accounting differences
# between bash and the X API tokenizer. If the tweet is over 270, we abort
# with a helpful diagnostic before any irreversible action.
TWEET_MAX=270

# Length in Unicode code points, the same on every machine. Bash ${#var}
# depends on the locale: the 0.20.0 tweet counted 246 under UTF-8 and 257 under
# C (bytes). Counting the UTF-8 bytes that START a character (every byte except
# the 0x80-0xBF continuation bytes) gives code points without depending on
# which locales are installed. X's own weighting (emoji as 2, URLs as 23) is
# not modelled; the 10-char headroom under 280 covers the difference.
char_count() {
  printf '%s' "$1" | LC_ALL=C tr -d '\200-\277' | LC_ALL=C wc -c | tr -d ' '
}

# The CHANGELOG section of version $1, without its heading. The version is
# compared as a whole word: a prefix match gave 0.9.1 the 0.9.11 section (#1543).
changelog_section() {
  awk -v v="$1" '$1 == "##" && $2 == v {p=1; next} /^## [0-9]/{if(p)exit} p' CHANGELOG.md
}

# The softwareVersion in the page on stdin; empty when there is none.
page_version() {
  grep -Eo '"softwareVersion":[[:space:]]*"[0-9.]+"' | grep -Eo '[0-9]+\.[0-9]+\.[0-9]+' | head -1 || true
}
live_site_version() {
  { curl -s --max-time 10 https://plur.ai/ || true; } | page_version
}

# --- Tweet generation (deterministic; called from multiple places) ---
# Reads CHANGELOG.md for $VERSION, sets globals: TWEET, REPLY, TWEET_LEN, REPLY_LEN.
# Returns 0 on success, 1 if CHANGELOG section is empty.
generate_tweet() {
  local section features headline
  section=$(changelog_section "$VERSION")
  if [ -z "$section" ]; then
    return 1
  fi
  features=$(echo "$section" | grep "^- " | head -4 | sed 's/^- /✅ /')
  # Headline: the first non-bullet, non-heading PARAGRAPH of the section.
  # Joined across lines rather than taking only the first physical line: a
  # hard-wrapped summary used to be truncated at the wrap point, which for
  # 0.16.0 produced the fragment "one engine, two" — and that fragment would
  # have been posted to X verbatim, since the length gate only checks the
  # total. Reading the whole paragraph makes an over-long summary fail the
  # gate (visible, fixable) instead of shipping as a cut-off sentence.
  headline=$(echo "$section" | awk 'NF && !/^- / && !/^###/ {buf = buf (buf ? " " : "") $0; next} buf {print buf; buf = ""; exit} END {if (buf) print buf}')
  [ -z "$headline" ] && headline="Update:"

  TWEET="🚀 New release: PLUR $VERSION

$headline

$features

Tell your agent to update.
github.com/plur-ai/plur/releases/tag/v$VERSION"

  # One line per harness this repo actually integrates with. Windsurf is not
  # listed: it has no integration here (generic MCP only), and naming it beside
  # harnesses that ship hooks implies a parity that does not exist. Codex and
  # Antigravity ship hooks through @plur-ai/cli. OpenCode shares the npm line.
  # The line ends with `plur init` because the global install alone does not
  # move every editor config: an entry that launches npx records an exact
  # @plur-ai/mcp version (never @latest, #1069), and only `plur init` moves
  # that pin to the new version; it also advances an older pinned
  # @plur-ai/opencode plugin entry (#1591, #1602, #1832).
  REPLY="Manual update:

Claude Code / Cursor / OpenCode / Codex / Antigravity:
npm rm -g @plur-ai/cli @plur-ai/mcp && npm i -g @plur-ai/plur@latest && plur init

OpenClaw:
openclaw plugins install @plur-ai/claw

Hermes:
pip install --upgrade plur-hermes"

  TWEET_LEN=$(char_count "$TWEET")
  REPLY_LEN=$(char_count "$REPLY")
  return 0
}

# The reply is posted AFTER the main tweet, so an over-long reply fails with
# the main tweet already public and, on a release, everything else published.
# It gets the same budget and the same pre-flight as the main tweet.
check_reply_budget() {
  if [ "$REPLY_LEN" -gt "$TWEET_MAX" ]; then
    echo "✗ Reply is $REPLY_LEN chars, over the $TWEET_MAX budget by $((REPLY_LEN - TWEET_MAX))."
    echo "  Shorten REPLY in generate_tweet() in scripts/release.sh."
    return 1
  fi
  return 0
}


# --- Post the generated tweet pair to X (OAuth 1.0a, API v2) ---
# Extracted from step 9 so `--tweet-only` and the release path share ONE
# implementation. A second copy would drift, and the copy that drifts is the
# one nobody exercises until a release night.
post_tweet_pair() {
  # Post main + reply via X API v2 (OAuth 1.0a)
  node -e "
    const crypto = require('crypto');
    const https = require('https');

    const apiKey = process.env.PLUR_X_API_KEY;
    const apiSecret = process.env.PLUR_X_API_SECRET;
    const accessToken = process.env.PLUR_X_ACCESS_TOKEN;
    const accessSecret = process.env.PLUR_X_ACCESS_TOKEN_SECRET;

    if (!apiKey || !apiSecret || !accessToken || !accessSecret) {
      console.error('Missing X API credentials (PLUR_X_*)');
      process.exit(1);
    }

    function postTweet(text, replyToId) {
      return new Promise((resolve, reject) => {
        const method = 'POST';
        const url = 'https://api.x.com/2/tweets';
        const bodyObj = { text };
        if (replyToId) {
          bodyObj.reply = { in_reply_to_tweet_id: replyToId };
        }
        const body = JSON.stringify(bodyObj);

        const timestamp = Math.floor(Date.now() / 1000).toString();
        const nonce = crypto.randomBytes(16).toString('hex');

        const params = {
          oauth_consumer_key: apiKey,
          oauth_nonce: nonce,
          oauth_signature_method: 'HMAC-SHA1',
          oauth_timestamp: timestamp,
          oauth_token: accessToken,
          oauth_version: '1.0',
        };

        const paramString = Object.keys(params).sort()
          .map(k => encodeURIComponent(k) + '=' + encodeURIComponent(params[k]))
          .join('&');

        const baseString = method + '&' + encodeURIComponent(url) + '&' + encodeURIComponent(paramString);
        const signingKey = encodeURIComponent(apiSecret) + '&' + encodeURIComponent(accessSecret);
        const signature = crypto.createHmac('sha1', signingKey).update(baseString).digest('base64');

        const authHeader = 'OAuth ' + Object.entries({...params, oauth_signature: signature})
          .map(([k, v]) => encodeURIComponent(k) + '=\"' + encodeURIComponent(v) + '\"')
          .join(', ');

        const req = https.request(url, {
          method,
          headers: {
            'Content-Type': 'application/json',
            'Authorization': authHeader,
          },
        }, (res) => {
          let data = '';
          res.on('data', c => data += c);
          res.on('end', () => {
            if (res.statusCode === 201) {
              const json = JSON.parse(data);
              resolve(json.data.id);
            } else if (res.statusCode === 403 && /duplicate/i.test(data)) {
              // Re-running --tweet-only for the same version re-posts the same
              // copy; X's duplicate check is the only guard, so say so plainly.
              reject(new Error('X rejected this as a duplicate of an existing post (403). '
                + 'Delete the earlier post or change the copy, then re-run. ' + data));
            } else {
              reject(new Error('Tweet failed (' + res.statusCode + '): ' + data));
            }
          });
        });
        req.on('error', reject);
        req.write(body);
        req.end();
      });
    }

    (async () => {
      try {
        const mainId = await postTweet(process.argv[1], null);
        console.log('Main tweet posted: https://x.com/plur_ai/status/' + mainId);
        const replyId = await postTweet(process.argv[2], mainId);
        console.log('Reply posted: https://x.com/plur_ai/status/' + replyId);
      } catch (err) {
        console.error(err.message);
        process.exit(1);
      }
    })();
  " "$TWEET" "$REPLY"
}

# --- Tweet-only mode: generate and POST, then exit. Publishes nothing else. ---
# A release cannot be re-run to re-post: its versions are already on npm and
# step 3.7 refuses, correctly. This is the path for a deleted or reworded
# announcement.
if [ "$TWEET_ONLY" = true ]; then
  # A CHANGELOG section is not proof of a release: an in-progress section or a
  # typo would announce a version that does not exist, linking to a tag that
  # was never pushed. The tweet links to the tag on origin, so that is what is
  # checked — a local-only tag from an aborted release does not count.
  TAG_RC=0
  git ls-remote --exit-code --tags origin "refs/tags/v$VERSION" > /dev/null || TAG_RC=$?
  if [ "$TAG_RC" -eq 2 ]; then
    echo "✗ v$VERSION is not a tag on origin, so $VERSION was never released. Nothing posted."
    exit 1
  elif [ "$TAG_RC" -ne 0 ]; then
    echo "✗ Could not reach origin to confirm v$VERSION was released (git ls-remote exit $TAG_RC). Nothing posted."
    exit 1
  fi
  if ! generate_tweet; then
    echo "ERROR: CHANGELOG.md has no section for $VERSION."
    exit 1
  fi
  if [ "$TWEET_LEN" -gt "$TWEET_MAX" ]; then
    echo "✗ Tweet is $TWEET_LEN chars, over the $TWEET_MAX budget by $((TWEET_LEN - TWEET_MAX))."
    echo "  Tighten the '## $VERSION' section's headline or first four bullets."
    exit 1
  fi
  check_reply_budget || exit 1
  # Show the exact copy before it goes public, as step 9 does. This is the
  # path used while the copy is being reworked, so it is the one that most
  # needs the operator to see what is about to be posted.
  echo "=== Posting to X for $VERSION ==="
  echo ""
  echo "--- Main tweet ($TWEET_LEN / $TWEET_MAX chars) ---"
  echo "$TWEET"
  echo ""
  echo "--- Reply ($REPLY_LEN / $TWEET_MAX chars) ---"
  echo "$REPLY"
  echo ""
  # Last chance to stop after reading the copy. Only when stdin is a terminal:
  # a non-interactive caller gets no prompt and is never left blocked on one.
  if [ -t 0 ]; then
    CONFIRM=""
    read -r -p "Post this tweet and reply publicly to X? [y/N] " CONFIRM || true
    case "$CONFIRM" in
      y|Y|yes|YES) ;;
      *) echo "Not confirmed. Nothing posted."; exit 1 ;;
    esac
  fi
  post_tweet_pair
  exit 0
fi

# --- Preview-tweet mode: generate, print, exit. No file mutations. ---
if [ "$PREVIEW_TWEET" = true ]; then
  if ! generate_tweet; then
    echo "ERROR: CHANGELOG.md has no section for $VERSION."
    echo "       Add a '## $VERSION (YYYY-MM-DD)' heading with bullet-list content first."
    exit 1
  fi
  echo "=== Tweet preview for $VERSION ==="
  echo ""
  echo "--- Main tweet ($TWEET_LEN / $TWEET_MAX chars) ---"
  echo "$TWEET"
  echo ""
  echo "--- Reply ($REPLY_LEN / $TWEET_MAX chars) ---"
  echo "$REPLY"
  echo ""
  if [ "$TWEET_LEN" -gt "$TWEET_MAX" ]; then
    echo "✗ Tweet exceeds $TWEET_MAX-char budget by $((TWEET_LEN - TWEET_MAX)) chars."
    echo "  Tighten the first 4 bullets in CHANGELOG.md '## $VERSION' section."
    exit 2
  fi
  check_reply_budget || exit 2
  echo "✓ Tweet and reply fit within the $TWEET_MAX-char budget."
  exit 0
fi

echo "=== PLUR Release $VERSION ==="
echo "Dry run: $DRY_RUN"
echo ""

# --- Step 0: Working-tree preflight ---
# Step 4 runs `git add -A` and commits WHATEVER is in the tree, then pushes to
# main. Before this gate existed, any stray file present at release time — a
# scratch script, an unrelated in-progress edit, another session's work — was
# silently folded into "chore: release vX.Y.Z" and published to the world.
# The 0.16.0 pre-release audit (#752) flagged it: every other irreversible
# step in this script has a gate in front of it; the commit had none.
# Skipped for --dry-run, which never commits and is legitimately run on a
# feature branch while iterating.
if [ "$DRY_RUN" = false ]; then
  echo "--- Step 0: Working-tree preflight ---"
  BRANCH=$(git rev-parse --abbrev-ref HEAD)
  if [ "$BRANCH" != "main" ]; then
    echo "✗ Releases ship from main; this is '$BRANCH'."
    exit 1
  fi
  if [ -n "$(git status --porcelain)" ]; then
    echo "✗ Working tree is not clean. Step 4 commits with 'git add -A', so anything"
    echo "  listed below would be silently folded into the release commit:"
    git status --short
    echo "  Commit, stash, or remove it first."
    exit 1
  fi
  if ! git fetch origin main --quiet; then
    echo "✗ Step 0: could not fetch origin/main — offline, or the remote is unreachable."
    echo "  The sync check needs a fresh origin/main; restore connectivity and re-run."
    exit 1
  fi
  if [ "$(git rev-parse HEAD)" != "$(git rev-parse origin/main)" ]; then
    echo "✗ Local main is not origin/main ($(git rev-parse --short HEAD) vs $(git rev-parse --short origin/main))."
    echo "  Pull or push first — releasing from a diverged main either loses the"
    echo "  divergence or fails at the push AFTER npm has already published."
    exit 1
  fi
  echo "  ✓ on main, clean tree, in sync with origin/main"
  echo ""
fi

# --- Step 0.5: Plugin core-range check (#1831) ---
# opencode, claw and dsh are on their own version tracks, so this release does
# not republish them unless their flag is passed. A user who installs
# everything at `latest` gets each plugin's `latest`, and its @plur-ai/core
# requirement must include the core this release ships. Each plugin declares
# core as a range; a plugin published before that change pins one exact core.
# The check reads every plugin's workspace manifest, and the published `latest`
# of each plugin that is not released in this run. It runs before any file is
# changed, in --dry-run too. Exit 1 = a requirement excludes $VERSION; exit 2 =
# could not check (npm unreachable, package not found). Neither is a pass.
echo "--- Step 0.5: Plugin core-range check ---"
RELEASING_PLUGINS=""
[ -n "$OPENCODE_VERSION" ] && RELEASING_PLUGINS="$RELEASING_PLUGINS,opencode"
[ -n "$CLAW_VERSION" ] && RELEASING_PLUGINS="$RELEASING_PLUGINS,claw"
[ -n "$DSH_VERSION" ] && RELEASING_PLUGINS="$RELEASING_PLUGINS,dsh"
CORE_RANGE_STATUS=0
node "$REPO_ROOT/scripts/check-plugin-core-range.mjs" --core "$VERSION" --releasing "${RELEASING_PLUGINS#,}" || CORE_RANGE_STATUS=$?
if [ "$CORE_RANGE_STATUS" -eq 1 ]; then
  echo ""
  echo "✗ A plugin's @plur-ai/core requirement excludes $VERSION (above). Nothing has been changed."
  echo "  Pass that plugin's flag so this release republishes it, or widen its range in"
  echo "  packages/<plugin>/package.json. The first release after #1831 needs all three:"
  echo "      ./scripts/release.sh $VERSION --opencode <ver> --claw <ver> --dsh <ver>"
  exit 1
elif [ "$CORE_RANGE_STATUS" -ne 0 ]; then
  echo ""
  echo "✗ Could not check the plugins' @plur-ai/core requirements (exit $CORE_RANGE_STATUS, above)."
  echo "  This is not a pass. Nothing has been changed; restore npm access and re-run."
  exit 1
fi
echo ""

# --- Step 0.6: PyPI preflight (#1087) ---
# Step 6 runs after npm `latest` has moved. A missing `build` or an old twine is
# a property of this machine, so it is checked here: 0.18.0 and 0.24.1 both
# stopped at Step 6 half-published. Runs in --dry-run too.
echo "--- Step 0.6: PyPI preflight ---"
PYPI_OK=true
if ! PYPI_TOOL_ERR=$(python3 -m build --version 2>&1); then
  echo "  ✗ python3 cannot run 'build': $(printf '%s\n' "$PYPI_TOOL_ERR" | tail -n 1)"
  echo "    Not installed? pip install build"
  PYPI_OK=false
fi
if ! TWINE_OUT=$(python3 -m twine --version 2>&1); then
  echo "  ✗ python3 cannot run 'twine': $(printf '%s\n' "$TWINE_OUT" | tail -n 1)"
  echo "    Not installed? pip install 'twine>=6.1'"
  PYPI_OK=false
else
  TWINE_VERSION=$(printf '%s\n' "$TWINE_OUT" | { grep -Eo 'twine version [0-9]+\.[0-9]+' || true; } | grep -Eo '[0-9]+\.[0-9]+' || true)
  TWINE_MAJOR="${TWINE_VERSION%%.*}"
  TWINE_MINOR="${TWINE_VERSION##*.}"
  if [ -z "$TWINE_VERSION" ]; then
    echo "  ✗ could not read twine's version from: $TWINE_OUT"
    PYPI_OK=false
  elif [ "$TWINE_MAJOR" -lt 6 ] || { [ "$TWINE_MAJOR" -eq 6 ] && [ "$TWINE_MINOR" -lt 1 ]; }; then
    echo "  ✗ twine $TWINE_VERSION is too old (6.1 or newer is needed for Metadata-Version 2.4 and 2.5)"
    echo "    pip install -U twine pkginfo"
    PYPI_OK=false
  fi
fi
if [ -z "${PYPI_TOKEN_PLUR_HERMES:-}" ]; then
  echo "  ✗ PYPI_TOKEN_PLUR_HERMES is not set (creds get pypi-tokens --consumer plur-release; see RELEASING.md)"
  PYPI_OK=false
fi
if [ "$PYPI_OK" != true ]; then
  echo ""
  echo "✗ PyPI preflight failed — nothing changed, committed, tagged, or published."
  exit 1
fi
echo "  ✓ build, twine $TWINE_VERSION and the upload token are present"
echo ""

# --- 1. Version bump ---
echo "--- Step 1: Version bump ---"

OLD_CORE=$(node -e "console.log(require('./packages/core/package.json').version)")
echo "Current version: $OLD_CORE → $VERSION"

# Rewrite the top-level `"version"` field of a JSON file in place (2-space indented).
bump_json_version() {
  node -e '
    const fs = require("fs");
    const [p, v] = process.argv.slice(1);
    const data = JSON.parse(fs.readFileSync(p, "utf8"));
    data.version = v;
    fs.writeFileSync(p, JSON.stringify(data, null, 2) + "\n");
  ' "$1" "$2"
}

# package.json files for core/mcp/cli/plur (claw is handled separately below).
# Users install `plur`; scripts/assemble-packages.mjs builds it, and the two
# packages that forward to it, from cli and mcp, and refuses versions that differ.
for pkg in core mcp cli plur; do
  bump_json_version "./packages/$pkg/package.json" "$VERSION"
  echo "  ✓ packages/$pkg/package.json"
done

# TypeScript VERSION constants — core has no VERSION constant; mcp + cli do,
# ONE each: mcp/src/version.ts (index.ts + server.ts import it) and
# cli/src/version.ts (index.ts + mcp-config.ts import it). The version-parity
# tests fail the suite if a constant and its package.json ever disagree, or if
# an index.ts grows a second literal.
sed -i '' "s/export const VERSION = '.*'/export const VERSION = '$VERSION'/" packages/mcp/src/version.ts
echo "  ✓ packages/mcp/src/version.ts"

# CLI_VERSION also pins the npx-fallback MCP entries (#1069).
sed -i '' "s/export const CLI_VERSION = '.*'/export const CLI_VERSION = '$VERSION'/" packages/cli/src/version.ts
echo "  ✓ packages/cli/src/version.ts"

# mcp test version assertion.
# TARGETED: replace only the literal CURRENT version ($OLD_CORE), never a generic
# X.Y.Z. The old generic pattern + /g rewrote EVERY toBe('a.b.c') in the file,
# including the deliberate '99.0.0' staleness fixture (server.test.ts, the
# 'plur_status includes update_available' test) — flipping it to $VERSION while
# the mocked fetch still returns 99.0.0, so the assertion failed and the release
# aborted at step 3. Anchoring to $OLD_CORE leaves 99.0.0 (and the 1.5.0/0.9.8
# fixtures) untouched. Both real assertions hold the current version, so they
# match $OLD_CORE and get bumped; the fixture does not.
sed -i '' "s/toBe('${OLD_CORE}')/toBe('$VERSION')/g" packages/mcp/test/server.test.ts
echo "  ✓ packages/mcp/test/server.test.ts"

# Plugin core floor (#1831). A plugin released in this run is built and tested
# against core $VERSION, so its published range starts there: `>=$VERSION <1`.
# Its code may use exports that only this core has, and an older floor would
# let npm pair it with a core where its import fails at load. Rewrites the
# plugin's core dependency (workspace:<range>), its core peer where it has one,
# and the matching specifier in pnpm-lock.yaml, so `--frozen-lockfile` still
# passes. Called only for the plugins whose flag was given.
set_plugin_core_floor() {
  local plugin="$1"
  node -e "
    const fs = require('fs');
    const plugin = '$plugin', range = '>=$VERSION <1';
    const path = './packages/' + plugin + '/package.json';
    const pkg = JSON.parse(fs.readFileSync(path, 'utf8'));
    const old = pkg.dependencies && pkg.dependencies['@plur-ai/core'];
    if (!old || !old.startsWith('workspace:')) {
      console.error('packages/' + plugin + ': no workspace: @plur-ai/core dependency to set the floor on (' + old + ')');
      process.exit(1);
    }
    pkg.dependencies['@plur-ai/core'] = 'workspace:' + range;
    if (pkg.peerDependencies && pkg.peerDependencies['@plur-ai/core']) pkg.peerDependencies['@plur-ai/core'] = range;
    fs.writeFileSync(path, JSON.stringify(pkg, null, 2) + '\n');
    const lock = fs.readFileSync('pnpm-lock.yaml', 'utf8');
    const entry = '\n  packages/' + plugin + ':\n';
    const at = lock.indexOf(entry);
    const end = at < 0 ? -1 : lock.indexOf('\n\n', at + 1);
    const block = at < 0 ? '' : lock.slice(at, end);
    const key = '\'@plur-ai/core\':\n        specifier: ';
    const from = key + old + '\n';
    if (!block.includes(from)) {
      console.error('pnpm-lock.yaml: no ' + old + ' specifier for @plur-ai/core under packages/' + plugin);
      process.exit(1);
    }
    const to = key + 'workspace:' + range + '\n';
    fs.writeFileSync('pnpm-lock.yaml', lock.slice(0, at) + block.replace(from, to) + lock.slice(end));
  "
  echo "  ✓ packages/$plugin @plur-ai/core floor → >=$VERSION <1 (package.json + pnpm-lock.yaml)"
}

# Claw: at the release version unless --claw overrides it (always set above)
if [ -n "$CLAW_VERSION" ]; then
  echo "  --- claw bumps ($CLAW_VERSION) ---"
  bump_json_version "./packages/claw/package.json" "$CLAW_VERSION"
  echo "  ✓ packages/claw/package.json"

  # index.ts and context-engine.ts import CLAW_VERSION from here;
  # claw/test/version-parity.test.ts guards the pair.
  sed -i '' "s/export const CLAW_VERSION = '.*'/export const CLAW_VERSION = '$CLAW_VERSION'/" packages/claw/src/version.ts
  echo "  ✓ packages/claw/src/version.ts"

  bump_json_version "./packages/claw/openclaw.plugin.json" "$CLAW_VERSION"
  echo "  ✓ packages/claw/openclaw.plugin.json"

  sed -i '' "s/toBe('[0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*')/toBe('$CLAW_VERSION')/g" packages/claw/test/hello.test.ts
  echo "  ✓ packages/claw/test/hello.test.ts"
  set_plugin_core_floor claw
else
  CURRENT_CLAW=$(node -e "console.log(require('./packages/claw/package.json').version)")
  echo "  (claw stays at $CURRENT_CLAW — pass --claw <version> to bump and publish)"
fi

# dsh: at the release version unless --dsh overrides it (always set above).
if [ -n "$DSH_VERSION" ]; then
  echo "  --- dsh bumps ($DSH_VERSION) ---"
  bump_json_version "./packages/dsh/package.json" "$DSH_VERSION"
  echo "  ✓ packages/dsh/package.json"

  sed -i '' "s/export const VERSION = '.*'/export const VERSION = '$DSH_VERSION'/" packages/dsh/src/index.ts
  echo "  ✓ packages/dsh/src/index.ts"
  set_plugin_core_floor dsh
else
  CURRENT_DSH=$(node -e "console.log(require('./packages/dsh/package.json').version)")
  echo "  (dsh stays at $CURRENT_DSH — pass --dsh <version> to bump and publish)"
fi

# opencode: at the release version unless --opencode overrides it (always set above).
if [ -n "$OPENCODE_VERSION" ]; then
  echo "  --- opencode bumps ($OPENCODE_VERSION) ---"
  bump_json_version "./packages/opencode/package.json" "$OPENCODE_VERSION"
  echo "  ✓ packages/opencode/package.json"

  # index.ts imports OPENCODE_PLUGIN_VERSION from here;
  # opencode/test/version-parity.test.ts guards the pair.
  sed -i '' "s/export const OPENCODE_PLUGIN_VERSION = '.*'/export const OPENCODE_PLUGIN_VERSION = '$OPENCODE_VERSION'/" packages/opencode/src/version.ts
  echo "  ✓ packages/opencode/src/version.ts"
  set_plugin_core_floor opencode
else
  CURRENT_OPENCODE=$(node -e "console.log(require('./packages/opencode/package.json').version)")
  echo "  (opencode stays at $CURRENT_OPENCODE — pass --opencode <version> to bump and publish)"
fi

# @plur-ai/langchain (packages/langchain-js): always at the release version, no flag.
node -e "
  const fs = require('fs');
  const path = './packages/langchain-js/package.json';
  const pkg = JSON.parse(fs.readFileSync(path, 'utf8'));
  pkg.version = '$VERSION';
  fs.writeFileSync(path, JSON.stringify(pkg, null, 2) + '\n');
"
echo "  ✓ packages/langchain-js/package.json"
set_plugin_core_floor langchain-js

# First-party extensions (@plur-ai/ext-*): always at the release version and
# require at least this release's @plur-ai/core peer floor (A-11).
for ext in ext-graph ext-harness-audit ext-importers ext-meta; do
  node -e '
    const fs = require("fs");
    const [p, v] = process.argv.slice(1);
    const data = JSON.parse(fs.readFileSync(p, "utf8"));
    data.version = v;
    if (data.peerDependencies && data.peerDependencies["@plur-ai/core"]) {
      data.peerDependencies["@plur-ai/core"] = ">=" + v;
    }
    fs.writeFileSync(p, JSON.stringify(data, null, 2) + "\n");
  ' "./packages/$ext/package.json" "$VERSION"
  echo "  ✓ packages/$ext/package.json (version + @plur-ai/core >=$VERSION)"

  # extension.ts imports VERSION from here, and core's loader refuses an
  # extension whose code version differs from its package (#2088);
  # packages/$ext/test/version-parity.test.ts guards the pair.
  sed -i '' "s/export const VERSION = '.*'/export const VERSION = '$VERSION'/" "packages/$ext/src/version.ts"
  echo "  ✓ packages/$ext/src/version.ts"
done

# The lockfile now names the new floors; prove it still installs as committed,
# from the local store, before anything is built from it.
if [ -n "$CLAW_VERSION$DSH_VERSION$OPENCODE_VERSION" ]; then
  pnpm install --frozen-lockfile --offline >/dev/null
  echo "  ✓ pnpm install --frozen-lockfile accepts the new plugin floors"
fi

# MCP Registry / ClawHub listing — both the top-level version and the package
# version pin must track the release; without this the registry directs users
# to install a stale version of @plur-ai/plur.
node -e "
  const fs = require('fs');
  const path = './server.json';
  const data = JSON.parse(fs.readFileSync(path, 'utf8'));
  data.version = '$VERSION';
  data.packages[0].version = '$VERSION';
  fs.writeFileSync(path, JSON.stringify(data, null, 2) + '\n');
"
echo "  ✓ server.json (MCP Registry version)"

# Claude directory plugin: the manifest version and the exact npx pin. The
# directory refuses an unpinned launcher, so a stale pin would keep plugin users
# on the old server. packages/mcp/test/directory-plugin.test.ts guards the pair.
node -e "
  const fs = require('fs');
  const manifest = './plugins/plur/.claude-plugin/plugin.json';
  const m = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  m.version = '$VERSION';
  fs.writeFileSync(manifest, JSON.stringify(m, null, 2) + '\n');
  const mcp = './plugins/plur/.mcp.json';
  const c = JSON.parse(fs.readFileSync(mcp, 'utf8'));
  c.mcpServers.plur.args = ['-y', '@plur-ai/plur@$VERSION', 'mcp'];
  fs.writeFileSync(mcp, JSON.stringify(c, null, 2) + '\n');
"
sed -i '' "s#@plur-ai/plur@[^ ]*#@plur-ai/plur@$VERSION#" plugins/plur/scripts/run-hook.sh
echo "  ✓ plugins/plur (Claude directory plugin version and npx pins)"

# Claude Desktop extension: the bundle runs the server of this release, so its
# manifest carries the same version (desktop-extension.test.ts guards it).
bump_json_version "./extensions/claude-desktop/manifest.json" "$VERSION"
echo "  ✓ extensions/claude-desktop/manifest.json (Claude Desktop extension version)"

# Hermes pyproject.toml
sed -i '' "s/^version = \".*\"/version = \"$VERSION\"/" packages/hermes/pyproject.toml
echo "  ✓ packages/hermes/pyproject.toml"

# Hermes SKILL.md frontmatter version (#16) — kept in lockstep with pyproject so
# check_version_sync.py stays green and the published wheel doesn't advertise a
# stale SKILL version. Without this the bundled plur-memory.SKILL.md keeps its
# previous version on every release.
sed -i '' "s/^version: .*/version: $VERSION/" packages/hermes/plur_hermes/skills/plur-memory.SKILL.md
echo "  ✓ packages/hermes/plur_hermes/skills/plur-memory.SKILL.md"

# Two more locations CLAUDE.md mandates that nothing was bumping. Both shipped
# at 0.14.0 while 0.15.0 was the published release — a plugin manifest and a
# standalone skill file that tell users which version they are on, quietly two
# releases behind. The checklist listed them; no code acted on it.
sed -i '' "s/^version: .*/version: $VERSION/" packages/hermes/plugin.yaml
echo "  ✓ packages/hermes/plugin.yaml"
sed -i '' "s/^  version: .*/  version: \"$VERSION\"/" skills/plur-memory/SKILL.md
echo "  ✓ skills/plur-memory/SKILL.md"
sed -i '' "s/^  version: .*/  version: \"$VERSION\"/" skills/plur-create-engrams/SKILL.md
echo "  ✓ skills/plur-create-engrams/SKILL.md"

# plur-hermes imports the CLI bridge from plur-memory, and plur-langchain calls its newer
# client methods. Both must require the plur-memory of THIS release: with an older minimum,
# pip pairs them with a plur-memory that lacks the code, and the import fails. Refuse to go
# on when the line is not there to raise (a silent miss here ships a broken plugin).
for pyproject in packages/hermes/pyproject.toml packages/langchain/pyproject.toml; do
  sed -i '' "s/\"plur-memory>=[^\"]*\"/\"plur-memory>=$VERSION\"/" "$pyproject"
  if ! grep -q "\"plur-memory>=$VERSION\"" "$pyproject"; then
    echo "✗ $pyproject has no \"plur-memory>=...\" dependency to raise to $VERSION."
    exit 1
  fi
  echo "  ✓ $pyproject (needs plur-memory >= $VERSION)"
done

# Python SDK (packages/python) — the npx-fallback CLI pin (#1). The fallback write path
# runs @plur-ai/cli@$_NPX_CLI_VERSION; if it lags the release it runs a PRE-FIX CLI that
# bypasses every scope/leak-guard fix. plur-hermes imports this one pin (it has no copy
# of its own any more). Bump the pin AND the pyproject version in lockstep.
sed -i '' "s/^_NPX_CLI_VERSION = \".*\"/_NPX_CLI_VERSION = \"$VERSION\"/" packages/python/plur_ai/bridge.py
echo "  ✓ packages/python/plur_ai/bridge.py (_NPX_CLI_VERSION)"
sed -i '' "s/^version = \".*\"/version = \"$VERSION\"/" packages/python/pyproject.toml
echo "  ✓ packages/python/pyproject.toml"

# Verify version-sync invariants (hermes AND python) immediately after the bumps
# so a missed bump aborts the release here (before commit/tag/publish) rather
# than shipping an internally-inconsistent wheel or a stale npx-fallback pin.
python3 packages/hermes/scripts/check_version_sync.py
echo "  ✓ hermes version-sync check passed"

echo ""

# --- 2. Build ---
echo "--- Step 2: Build ---"
pnpm build
echo ""

# D1-followup gate (#177): the Stage 3b v2 tracking sentinel must be present and
# point at a GitHub issue before any release. Portable Node check (macOS grep
# lacks -P); mirrored in CI lint so it runs even when release.sh does not.
node -e "const s=require('fs').readFileSync('docs/KNOWN_ISSUES.md','utf8'); if(!/STAGE3B_V2_TRACKING:https:\/\/github\.com\//.test(s)){console.error('KNOWN_ISSUES sentinel missing'); process.exit(1)}"
echo "✓ KNOWN_ISSUES Stage 3b v2 tracking sentinel present"
echo ""

# --- 3. Test ---
echo "--- Step 3: Test ---"
# Windows real-editor gate (#1605), in every mode: no local run can stand in
# for it, so the release commit must be origin/main and the Windows real
# editors workflow must have passed on it (scripts/release-windows-gate.sh).
git fetch origin main --quiet
GATE_SHA=$(git rev-parse HEAD)
if [ "$GATE_SHA" != "$(git rev-parse origin/main)" ]; then
  echo "ERROR: HEAD ($GATE_SHA) is not origin/main — the Windows real-editor checks run on pushed commits only. Push, wait for windows-editors, then release. Aborting."
  exit 1
fi
if ! scripts/release-windows-gate.sh "$GATE_SHA"; then
  echo "ERROR: the Windows real-editor checks (windows-editors) are not green on $GATE_SHA. Aborting."
  exit 1
fi
echo "  ✓ windows-editors green on $GATE_SHA"
if [ "$TRUST_CI" = true ]; then
  # Trust-CI mode: the gate's purpose is "never ship an untested tree". A
  # green required-context set on the identical commit satisfies that purpose
  # with uncontended evidence, where a loaded release machine cannot.
  echo "  --trust-ci: verifying required CI on the exact commit instead of running locally"
  git fetch origin main --quiet
  LOCAL_SHA=$(git rev-parse HEAD)
  REMOTE_SHA=$(git rev-parse origin/main)
  if [ "$LOCAL_SHA" != "$REMOTE_SHA" ]; then
    echo "ERROR: HEAD ($LOCAL_SHA) is not origin/main ($REMOTE_SHA) — CI evidence would describe a different tree. Aborting."
    exit 1
  fi
  CI_FAILED=false
  for CTX in "test (22)" "test (24)" "test (26)" "smoke-packaged"; do
    CONCLUSION=$(gh api "repos/plur-ai/plur/commits/$LOCAL_SHA/check-runs?per_page=100"       --jq "[.check_runs[] | select(.name == \"$CTX\")] | max_by(.started_at) | .conclusion // \"missing\"" 2>/dev/null || echo "query-failed")
    echo "  $CTX: $CONCLUSION"
    [ "$CONCLUSION" = "success" ] || CI_FAILED=true
  done
  if [ "$CI_FAILED" = true ]; then
    echo "ERROR: required CI is not uniformly green on $LOCAL_SHA. Run without --trust-ci, or fix CI. Aborting."
    exit 1
  fi
  echo "  ✓ all four required contexts green on $LOCAL_SHA"
else
TEST_OUTPUT=$(pnpm test 2>&1 || true)
# Allow only the known openclaw integration failure
# Exclude known environment-dependent tests:
# - openclaw-integration: requires OpenClaw runtime
# - real-extraction: calls Anthropic API, flaky in CI
FAIL_LINES=$(echo "$TEST_OUTPUT" | { grep "FAIL " || true; } | { grep -v "openclaw-integration\|real-extraction\|Failed Suites" || true; })
REAL_FAILS=$(echo "$FAIL_LINES" | grep -c "FAIL" || true)
# One number, the one the gate below decides on (#1205). A run that stopped
# before vitest's summary has no FAIL lines either, and is not a pass.
if ! printf '%s\n' "$TEST_OUTPUT" | grep "Test Files" > /dev/null; then
  echo "ERROR: the test run ended without a summary. Aborting. Its last lines:"
  printf '%s\n' "$TEST_OUTPUT" | tail -n 20
  exit 1
fi
echo "Tests: $REAL_FAILS unexpected failure(s)"
if [ "$REAL_FAILS" -gt 0 ] 2>/dev/null; then
  echo "ERROR: $REAL_FAILS unexpected test failures. Aborting."
  echo "$FAIL_LINES"
  exit 1
fi
fi
echo ""

# --- 3.4. Validate X CREDENTIALS before any irreversible action ---
# Same argument as 3.5 below, applied to the thing 3.5 forgot. Step 3.5 catches
# a tweet that is too long; it does not catch a tweet that cannot be posted at
# all. On 2026-08-18 the 0.18.0 release went green through npm, PyPI, tag, GH
# release, MCP registry and the website, then died at step 9 with X API 401.
# Every irreversible step had already run.
#
# PROBES EXACTLY WHAT STEP 9 USES, AND NOTHING ELSE.
#
# The first version of this check probed PLUR_X_OAUTH2_ACCESS_TOKEN and
# PLUR_X_BEARER_TOKEN with bearer headers. Step 9 uses neither: it signs with
# OAuth 1.0a over PLUR_X_API_KEY / _API_SECRET / _ACCESS_TOKEN /
# _ACCESS_TOKEN_SECRET. So that check was wrong in both directions — it would
# abort a release whose tweet would have posted fine, and wave through one whose
# signing set was dead. A preflight that guards a different credential than the
# step it protects is worse than none, because it is trusted.
#
# The signing code below is deliberately the same shape as step 9's: same four
# variables, same HMAC-SHA1 construction, same crypto module. Only the request
# differs — GET /2/users/me, which requires user context, so a 200 proves the
# whole tuple agrees. Read-only, unmetered, one call.
if [ "$SKIP_TWEET" != true ]; then
  echo "--- Step 3.4: X credential check ---"
  for v in PLUR_X_API_KEY PLUR_X_API_SECRET PLUR_X_ACCESS_TOKEN PLUR_X_ACCESS_TOKEN_SECRET; do
    if [ -z "$(printenv "$v" || true)" ]; then
      echo "✗ $v is not set"
      X_CRED_MISSING=true
    fi
  done
  if [ "${X_CRED_MISSING:-}" = true ]; then
    X_CRED_OK=false
  else
    X_CRED_OK=$(node -e "
      const crypto = require('crypto');
      const https = require('https');

      const apiKey = process.env.PLUR_X_API_KEY;
      const apiSecret = process.env.PLUR_X_API_SECRET;
      const accessToken = process.env.PLUR_X_ACCESS_TOKEN;
      const accessSecret = process.env.PLUR_X_ACCESS_TOKEN_SECRET;

      const url = 'https://api.twitter.com/2/users/me';
      const pe = s => encodeURIComponent(s).replace(/[!*()']/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());

      const params = {
        oauth_consumer_key: apiKey,
        oauth_nonce: crypto.randomBytes(16).toString('hex'),
        oauth_signature_method: 'HMAC-SHA1',
        oauth_timestamp: Math.floor(Date.now() / 1000).toString(),
        oauth_token: accessToken,
        oauth_version: '1.0',
      };
      const norm = Object.keys(params).sort().map(k => pe(k) + '=' + pe(params[k])).join('&');
      const base = ['GET', pe(url), pe(norm)].join('&');
      const key = pe(apiSecret) + '&' + pe(accessSecret);
      params.oauth_signature = crypto.createHmac('sha1', key).update(base).digest('base64');
      const auth = 'OAuth ' + Object.keys(params).sort().map(k => pe(k) + '=\"' + pe(params[k]) + '\"').join(', ');

      const req = https.request(url, { method: 'GET', headers: { Authorization: auth } }, res => {
        let body = '';
        res.on('data', d => body += d);
        res.on('end', () => {
          if (res.statusCode === 200) {
            let who = '';
            try { who = JSON.parse(body).data.username; } catch {}
            console.error('✓ OAuth1 signing set accepted by X' + (who ? ' — @' + who : ''));
            console.log('true');
          } else {
            console.error('✗ X rejected the OAuth1 signing set (HTTP ' + res.statusCode + ') ' + body.slice(0, 160));
            console.log('false');
          }
        });
      });
      req.on('error', e => { console.error('✗ could not reach X: ' + e.message); console.log('false'); });
      req.setTimeout(20000, () => { req.destroy(); console.error('✗ X request timed out'); console.log('false'); });
      req.end();
    ")
  fi
  if [ "$X_CRED_OK" != true ]; then
    echo ""
    echo "✗ X credentials are not usable. Aborting BEFORE anything is published."
    echo "  Update the four PLUR_X OAuth1 values in:"
    echo "      ~/Data/.datacore/secrets/spaces/5-plur.env"
    echo "  NOT in ~/Data/.datacore/env/.env — that file is generated by"
    echo "  'creds sync' and says so in its own header; an edit there is lost."
    echo "  Then: creds sync && creds doctor --id plur-x-account"
    echo ""
    echo "  Before assuming the keys were regenerated in the developer portal,"
    echo "  diff this store against the other hosts. On 2026-08-19 the working"
    echo "  set had been sitting on plur-claw since a July rotation that never"
    echo "  reached the canonical store — nothing was revoked, only un-synced."
    echo ""
    echo "  Or release without the announcement:"
    echo "      ./scripts/release.sh $VERSION --skip-tweet"
    exit 1
  fi
fi

# --- 3.5. Validate tweet BEFORE any irreversible action ---
# The tweet is auto-generated from CHANGELOG bullets. If it exceeds X's 280-
# char limit, the X API call would fail at step 8 — AFTER npm + PyPI + GH
# release have already published. That's partial-publish exposure. Catch it
# here, before commit/tag/push/publish, when everything is still revertable.
if [ "$SKIP_TWEET" != true ]; then
  echo "--- Step 3.5: Tweet validation ---"
  if ! generate_tweet; then
    echo "ERROR: CHANGELOG.md has no '## $VERSION' section. Add it first."
    exit 1
  fi
  echo "Tweet length: $TWEET_LEN / $TWEET_MAX chars"
  if [ "$TWEET_LEN" -gt "$TWEET_MAX" ]; then
    echo ""
    echo "✗ Tweet exceeds $TWEET_MAX-char budget by $((TWEET_LEN - TWEET_MAX)) chars."
    echo "  Tighten the first 4 bullets of '## $VERSION' in CHANGELOG.md, then:"
    echo "    ./scripts/release.sh $VERSION --preview-tweet"
    echo "  Re-run release once it fits."
    echo ""
    echo "--- Current tweet ---"
    echo "$TWEET"
    exit 1
  fi
  echo "Reply length: $REPLY_LEN / $TWEET_MAX chars"
  check_reply_budget || exit 1
  echo "✓ Tweet fits. Preview:"
  echo ""
  echo "$TWEET"
  echo ""
fi

# --- Step 3.54: Tracked-scratch gate ---
# Scratch probes committed via a careless `git add -A` are how a session-
# specific absolute path ended up in git history on the 0.19.1 branch
# (adversarial audit, finding 1) -- the same class the repo had JUST cleaned
# up (mig-seed.mjs, #1066). Refuse to ship any tracked file matching the
# scratch naming convention.
TRACKED_SCRATCH=$(git ls-files '*.tmp.*' | head -20)
if [ -n "$TRACKED_SCRATCH" ]; then
  echo "FAIL: tracked scratch files in the repo:"
  echo "$TRACKED_SCRATCH" | sed 's/^/    /'
  echo "  git rm them -- *.tmp.* is the scratch convention and is gitignored."
  exit 1
fi

# --- Step 3.55: Changelog marker gate (#1065) ---
# The 0.19.0 tag shipped with its own section still headed "## 0.19.0
# (unreleased)" -- the marker was removed from the PREVIOUS release's section
# but never from the one being shipped, and nothing checked. A changelog that
# says a published version is unreleased is wrong at the exact moment it
# becomes permanent, so refuse before anything irreversible.
if grep -qiE "^## ${VERSION}[[:space:]]*\(unreleased\)" CHANGELOG.md; then
  echo "FAIL: CHANGELOG.md still marks '## $VERSION' as (unreleased)."
  echo "  Remove the marker from that heading -- this release is about to make it permanent."
  exit 1
fi

# --- Step 3.6: Manifest gate (Part A -- issue #544) ---
# Abort if a PR shipped since the last tag is undeclared in this version's
# CHANGELOG section. Catches unintended shipping -- this gate would have stopped
# the 0.12.0/0.13.0 rollback incident. Only USER-FACING PRs (feat/fix/perf) must
# be declared; chore/ci/docs/test/build/refactor/style PRs are curated out of
# the CHANGELOG by convention and are skipped here (documented in RELEASING.md).
echo "--- Step 3.6: Manifest gate ---"
MANIFEST_LAST_TAG=$(git describe --tags --abbrev=0 2>/dev/null || echo "")
if [ -z "$MANIFEST_LAST_TAG" ]; then
  echo "  - No previous tag found -- skipping (first release)"
else
  MANIFEST_CHANGELOG=$(changelog_section "$VERSION")

  # PRs shipped since the last tag, EXCLUDING non-user-facing conventional-commit
  # types. Squash-merge subject format: "type(scope): subject (#N)".
  #   Trailer regex '\(#N(, #M)*\)' matches BOTH the single form "(#571)" and the
  #     multi-issue form "(#521, #247)" — the old '\(#[0-9]+\)' silently dropped
  #     EVERY number in a comma trailer (it needs a ')' right after the digits),
  #     so a PR declared only via a shared trailer slipped the gate. It still
  #     ignores bare in-prose refs like "refs #535" (not paren-wrapped) so a
  #     cross-repo issue mention is never mistaken for a shipped PR.
  #   Skip list also curates out this repo's internal non-user-facing types
  #     'ops' (release tooling), 'cmo' (marketing copy), and 'infra' (server-side
  #     infrastructure — heartbeat, ingress, telemetry server) alongside the standard
  #     conventional set — same "not in the user CHANGELOG" convention.
  #   sort -u (lexical): comm below compares lexically; numeric -n would disagree
  #     on mixed-digit PR numbers and silently misfire.
  #   || true: grep exits 1 on no match; under `set -euo pipefail` that would
  #     abort the release instead of taking the empty-set path below.
  PR_TRAILER='\(#[0-9]+(,[[:space:]]*#[0-9]+)*\)'
  SHIPPED_PRS=$(git log --format='%s' "${MANIFEST_LAST_TAG}..HEAD" \
    | grep -vE '^(chore|ci|docs|test|build|refactor|style|ops|cmo|infra)(\(|:|!)' \
    | grep -oE "$PR_TRAILER" | grep -oE '[0-9]+' | sort -u || true)

  DECLARED_PRS=$(printf '%s\n' "$MANIFEST_CHANGELOG" \
    | grep -oE "$PR_TRAILER" | grep -oE '[0-9]+' | sort -u || true)

  if [ -z "$SHIPPED_PRS" ]; then
    UNDECLARED_PRS=""
  elif [ -z "$DECLARED_PRS" ]; then
    UNDECLARED_PRS="$SHIPPED_PRS"
  else
    UNDECLARED_PRS=$(comm -23 <(printf '%s\n' "$SHIPPED_PRS") <(printf '%s\n' "$DECLARED_PRS"))
  fi

  if [ -n "$UNDECLARED_PRS" ]; then
    echo ""
    echo "FAIL Manifest gate: user-facing PR(s) on main since $MANIFEST_LAST_TAG but not in CHANGELOG $VERSION:"
    echo "$UNDECLARED_PRS" | sed 's/^/    #/'
    echo ""
    echo "  Resolve -- pick one:"
    echo "    1. Add each PR above to the '## $VERSION' section of CHANGELOG.md (they will ship)"
    echo "    2. Cut the release from a commit that excludes them (issue #544 Part B)"
    echo "    3. If a listed PR is genuinely non-user-facing, retitle its squash commit"
    echo "       with a chore/ci/docs/etc. type so it is curated out (see RELEASING.md)"
    echo ""
    echo "  Prevents silent unintended shipping (0.12.0/0.13.0 postmortem). See issue #544."
    exit 1
  fi

  SHIPPED_COUNT=$(printf '%s\n' "$SHIPPED_PRS" | grep -c '[0-9]' || echo "0")
  echo "  OK: all ${SHIPPED_COUNT} user-facing PR(s) since $MANIFEST_LAST_TAG declared in CHANGELOG $VERSION"
fi
echo ""

# --- 3.7. Pre-flight: every target version must be publishable ---
# npm permanently reserves a version number once published — even after
# `npm unpublish`. Catch a taken/burned version HERE, before the irreversible
# git tag push + first publish. (0.10.0: @plur-ai/cli@0.10.0 had been published
# then unpublished and was burned; the script discovered it only AFTER pushing
# the tag and publishing core. See issue #430.)
echo "--- Step 3.7: Pre-flight version availability ---"
preflight_check() {
  pf_pkg="$1"; pf_ver="$2"
  # An unanswered question is not "available". And a name npm has never seen
  # is created by its first publish, which the stage-only token may not be
  # allowed to do; Step 5a would find out after the tag is pushed.
  if ! pf_out=$(npm view "@plur-ai/$pf_pkg" name 2>&1); then
    case "$pf_out" in
      *E404*)
        echo "  ✗ @plur-ai/$pf_pkg is not on npm yet. The owner creates the name first (RELEASING.md, \"A new npm name\")." ;;
      *)
        echo "  ✗ @plur-ai/$pf_pkg: npm did not answer: $(printf '%s\n' "$pf_out" | head -n 1)" ;;
    esac
    return 1
  fi
  if npm view "@plur-ai/$pf_pkg" versions --json 2>/dev/null | grep -q "\"$pf_ver\""; then
    echo "  ✗ @plur-ai/$pf_pkg@$pf_ver is already published."
    return 1
  fi
  if npm view "@plur-ai/$pf_pkg" time --json 2>/dev/null | grep -q "\"$pf_ver\""; then
    echo "  ✗ @plur-ai/$pf_pkg@$pf_ver was published then unpublished — npm burns that number permanently. Bump that package to the next patch."
    return 1
  fi
  echo "  ✓ @plur-ai/$pf_pkg@$pf_ver available"
  return 0
}
PREFLIGHT_OK=true
for pkg in core plur cli mcp; do
  preflight_check "$pkg" "$VERSION" || PREFLIGHT_OK=false
done
if [ -n "$CLAW_VERSION" ]; then
  preflight_check claw "$CLAW_VERSION" || PREFLIGHT_OK=false
fi
if [ -n "$DSH_VERSION" ]; then
  preflight_check dsh "$DSH_VERSION" || PREFLIGHT_OK=false
fi
if [ -n "$OPENCODE_VERSION" ]; then
  preflight_check opencode "$OPENCODE_VERSION" || PREFLIGHT_OK=false
fi
preflight_check langchain "$VERSION" || PREFLIGHT_OK=false
for ext in ext-graph ext-harness-audit ext-importers ext-meta; do
  preflight_check "$ext" "$VERSION" || PREFLIGHT_OK=false
done
if [ "$PREFLIGHT_OK" != true ]; then
  echo ""
  echo "✗ Pre-flight failed — nothing committed, tagged, or published."
  echo "  Fix the version(s) above and re-run. (Burned version → bump that package to its next patch.)"
  exit 1
fi
echo ""

# --- Step 3.8: Website version pre-flight (ENG-2026-0422-052) ---
# The website CONTENT bump (softwareVersion + @plur-ai/cli install commands) is a
# manual pre-step; Step 8 only DEPLOYS what's already in the repo. If the site
# wasn't bumped to $VERSION, catch it HERE — before any irreversible publish —
# rather than shipping a stale site and only warning post-deploy at Step 8.
#
# A missing $WEBSITE_DIR is a HARD ABORT, not a silent skip. The website is part
# of every release; silently dropping Step 8 is indistinguishable from running it.
# Use --no-website if you are deliberately releasing from a machine where the
# website repo is not checked out and will deploy manually afterwards.
#
# A push to the website repo deploys the site, so a release machine needs no
# deploy key. Without one, the live site is the evidence: it must already serve
# $VERSION, or nothing would update it and the skip would be silent (#1012).
WEBSITE_DIR="${WEBSITE_DIR:-$REPO_ROOT/../website}"
DEPLOY_KEY="${DEPLOY_KEY:-$HOME/Data/.datacore/env/credentials/deploy_key}"
DEPLOY_TARGET="${DEPLOY_TARGET:-deploy@209.38.243.88:/var/www/sites/plur.ai/}"
# Set when the site still has to be deployed by hand; printed before the tweet
# and in the final summary (#1089).
WEBSITE_PENDING=""
echo "--- Step 3.8: Website version pre-flight ---"
if [ "$NO_WEBSITE" = true ]; then
  echo "  ⊘ Skipped (--no-website). Website deploy (Step 8) will also be skipped."
  echo "  Remember to deploy the website manually after this release."
elif [ ! -d "$WEBSITE_DIR" ]; then
  echo "✗ Website dir not found at $WEBSITE_DIR"
  echo "  The website is part of every release. Options:"
  echo "    1. Check out the website repo there (or set WEBSITE_DIR)"
  echo "    2. Pass --no-website to skip explicitly and deploy manually afterwards"
  exit 1
elif [ ! -f "$WEBSITE_DIR/index.html" ]; then
  echo "✗ $WEBSITE_DIR exists but has no index.html — is WEBSITE_DIR the website repo?"
  exit 1
else
  SITE_VERSION=$(page_version < "$WEBSITE_DIR/index.html")
  if [ "$SITE_VERSION" != "$VERSION" ]; then
    echo "✗ Website not bumped: $WEBSITE_DIR/index.html softwareVersion=${SITE_VERSION:-none}, expected $VERSION"
    echo "  Update the website to $VERSION (softwareVersion + @plur-ai/plur@$VERSION install"
    echo "  commands, plus any spec.html feature changes) and commit it before releasing."
    echo "  Aborts BEFORE publish so a stale site can't ship. See ENG-2026-0422-052."
    exit 1
  fi
  echo "  ✓ website index.html at softwareVersion=$VERSION"
  if [ ! -f "$DEPLOY_KEY" ]; then
    LIVE_VERSION=$(live_site_version)
    if [ "$LIVE_VERSION" != "$VERSION" ]; then
      echo "✗ No deploy key at $DEPLOY_KEY, and plur.ai serves ${LIVE_VERSION:-no readable version}, not $VERSION."
      echo "  Step 8 could not update it. Options:"
      echo "    1. Push the website bump (the push deploys it), wait for the deploy, re-run"
      echo "    2. Set DEPLOY_KEY"
      echo "    3. Pass --no-website to skip explicitly and deploy manually afterwards"
      exit 1
    fi
    echo "  ✓ no deploy key here; plur.ai already serves $VERSION"
  fi
fi
echo ""

if [ "$DRY_RUN" = true ]; then
  # Print the npm staging plan (#1904): every `npm stage publish` the real run
  # would issue, in order. The helper runs neither npm nor pnpm in --dry-run.
  bash "$REPO_ROOT/scripts/release-stage-publish.sh" --dry-run --version "$VERSION" \
    --claw "$CLAW_VERSION" --dsh "$DSH_VERSION" --opencode "$OPENCODE_VERSION"
  echo ""
  echo "=== DRY RUN — stopping before publish ==="
  echo "Would commit, tag v$VERSION, push, stage all packages for passkey approval, create GH release, post tweet."
  exit 0
fi

# --- Step 3.9: Packaged-artefact smoke ---
# Every other test in this repo runs against the SOURCE tree, which is not what
# users install. That gap has already shipped a defect: `pg` is an
# optionalDependency and tsup only auto-externalizes dependencies +
# peerDependencies, so the driver was inlined into core's dist and
# `PostgresAdapter` threw on first use — in the published package, while every
# in-repo test passed.
#
# `smoke-release.sh` packs real tarballs, installs them outside the workspace
# (no node_modules to fall back on, no workspace: links) and drives the public
# API. It existed but nothing called it, so it could only ever catch something
# if a human remembered to run it. Here it is a gate, and it runs BEFORE the
# irreversible git tag push and first publish.
#
# Set PLUR_SMOKE_POSTGRES_URL to include the Postgres store in the run.
echo "--- Step 3.9: Packaged-artefact smoke ---"
if ! bash "$REPO_ROOT/scripts/smoke-release.sh"; then
  echo ""
  echo "FAIL: the packaged artefacts do not work. Nothing has been published."
  echo "  Reproduce with: pnpm smoke:release"
  exit 1
fi
echo ""

# --- Step 3.92: Install smoke ---
# What users type: a fresh global install of @plur-ai/plur, the upgrade from the
# published @plur-ai/cli + @plur-ai/mcp (global and npx, pinned configs too), and
# the size limit. A throwaway registry on 127.0.0.1 serves this build.
echo "--- Step 3.92: Install smoke ---"
PUBLISHED_CLI=$(npm view @plur-ai/cli version)
if ! bash "$REPO_ROOT/scripts/smoke-install.sh" "$PUBLISHED_CLI"; then
  echo ""
  echo "FAIL: installing or upgrading to $VERSION does not work. Nothing has been published."
  echo "  Reproduce with: scripts/smoke-install.sh $PUBLISHED_CLI"
  exit 1
fi
echo ""

# --- Step 3.95: Claude Desktop extension ---
# Built here, before anything irreversible, so a bundle that does not pack
# stops the release; attached to the GitHub release at Step 7. The output
# (extensions/claude-desktop/dist/) is gitignored, so Step 4 does not commit it.
echo "--- Step 3.95: Claude Desktop extension ---"
MCPB_FILE="$REPO_ROOT/extensions/claude-desktop/dist/plur-$VERSION.mcpb"
if ! node "$REPO_ROOT/extensions/claude-desktop/build.mjs" > /dev/null || [ ! -f "$MCPB_FILE" ]; then
  echo "FAIL: the Claude Desktop extension did not build. Nothing has been published."
  echo "  Reproduce with: node extensions/claude-desktop/build.mjs"
  exit 1
fi
echo "  ✓ $(basename "$MCPB_FILE") ($(du -h "$MCPB_FILE" | cut -f1))"
echo ""

# --- 4. Commit + tag + push ---
echo "--- Step 4: Git ---"
# The tree was verified clean at Step 0, but build + tests + smoke ran for
# minutes since. `git add -A` cannot distinguish this script's own version
# bumps from a file the toolchain dropped mid-run, so print exactly what is
# being swept into the release commit — visible in the release log rather
# than silently folded in.
echo "Committing the following changes:"
git status --short
git add -A
# A release-prep PR may already have bumped every version (0.22.0 did), so
# the bump leaves nothing to commit: tag the verified commit as it is.
if git diff --cached --quiet; then
  echo "  (nothing to commit: versions were already $VERSION; tagging HEAD)"
else
  git commit -m "chore: release v$VERSION"
fi
git tag "v$VERSION"
git push origin main
git push origin "v$VERSION"
echo ""

# --- 5a. Stage npm to @next (canary), owner approves with the passkey ---
# The npm token can only STAGE a publish (#1904): `pnpm publish` gets 403
# E_STAGE_REQUIRED. scripts/release-stage-publish.sh packs each package from its
# own folder, stages it with `npm stage publish <tgz> --access public --tag next`
# (core first), waits for npm's validation, then STOPS for the owner to approve
# each package with the passkey and type `approved`. It returns once every
# approved version resolves on the registry.
# Publishing to `next` first keeps @latest on the prior good release until the
# smoke test below passes. Recovery after approval: `npm dist-tag rm
# @plur-ai/<pkg> next` (the version stays published but unflagged — npm's
# 72-hour unpublish rule means we can't delete; we ship a patch and deprecate).
bash "$REPO_ROOT/scripts/release-stage-publish.sh" --version "$VERSION" \
  --claw "$CLAW_VERSION" --dsh "$DSH_VERSION" --opencode "$OPENCODE_VERSION"

# --- 5b. Smoke test from npm ---
# Install the just-published version by exact version number (not by tag) in
# a clean tmpdir and assert it reports the expected version. This catches
# the broken-publish case 0.9.2 hit (esbuild regression — the package
# installed but `--version` would crash). If smoke fails, abort BEFORE
# promoting to @latest so @latest stays on the prior good release.
# --- 5a.5. Wait for the shared dependency to become resolvable ---
# `cli` and `mcp` pin `core` at this exact version, so `npx @plur-ai/cli@X`
# cannot resolve until `core@X` is visible to the registry's resolver. Without
# this gate the FIRST package smoked absorbs the entire propagation wait for
# the whole set, and its private retry budget decides the fate of the release.
# v0.17.2 died exactly there: cli exhausted its retries, and mcp — smoked
# seconds later against a now-propagated core — passed on its first retry. The
# packages were fine; the ordering was the bug.
#
# Waiting on `npm view` here is much cheaper than an `npx` install per attempt,
# so a generous budget costs seconds rather than minutes.
echo "--- Step 5a.5: Wait for @plur-ai/core@$VERSION to propagate ---"
echo -n "  "
core_visible=false
for _attempt in $(seq 1 30); do
  if npm view "@plur-ai/core@$VERSION" version > /dev/null 2>&1; then
    core_visible=true
    break
  fi
  echo -n "."
  sleep 10
done
if [ "$core_visible" = true ]; then
  echo " ✓ resolvable"
else
  # Not fatal on its own — the smoke checks below still decide. This only means
  # they start without the head start this gate exists to give them.
  echo " ⚠ still not visible after 5 minutes; smoke checks may time out below"
fi
echo ""

echo "--- Step 5b: Smoke test from @next ---"
SMOKE_DIR=$(mktemp -d)
pushd "$SMOKE_DIR" > /dev/null
SMOKE_OK=true
# Did every failure we saw look like propagation lag, rather than a defect?
# The distinction changes the RECOVERY ADVICE completely: a crash means burn the
# version and ship a patch; lag means the artefacts are good and the release
# should be resumed from the promote step. v0.17.2 printed the former for the
# latter, which would have burned a version for no reason.
SMOKE_ONLY_PROPAGATION=true
# Retry a command up to 6 times ONLY on transient npm propagation lag (ETARGET).
# Sets RETRY_OUT and RETRY_EXIT; clears SMOKE_ONLY_PROPAGATION on any real failure.
# Returns 0 when exit=0 and (when $1 is non-empty) output contains $1.
retry_npm_propagation() {
  local expect_match="$1"
  shift
  RETRY_OUT=""
  RETRY_EXIT=0
  local attempt
  for attempt in 1 2 3 4 5 6; do
    RETRY_OUT=$("$@" 2>&1) && RETRY_EXIT=0 || RETRY_EXIT=$?
    if [ "$RETRY_EXIT" -eq 0 ] && { [ -z "$expect_match" ] || echo "$RETRY_OUT" | grep -q "$expect_match"; }; then
      return 0
    fi
    # Retry ONLY the transient propagation signature; any other failure is a real
    # defect (crash, wrong version) — stop retrying and report it below.
    if echo "$RETRY_OUT" | grep -qiE 'ETARGET|No matching version|notarget'; then
      [ "$attempt" -lt 6 ] && { echo -n "(propagating, retry $attempt) "; sleep 20; }
      continue
    fi
    SMOKE_ONLY_PROPAGATION=false
    return 1
  done
  return 1
}

# CLI-shaped packages ship a `--version` bin (plur and cli → `plur`, mcp → `plur-mcp`).
# All are promoted to @latest, so all are smoke-tested — #584: previously only
# cli was checked, yet the audited fixes live in core (pulled in transitively).
for pkg_check in "plur:$VERSION" "cli:$VERSION" "mcp:$VERSION"; do
  pkg_name="${pkg_check%%:*}"
  pkg_ver="${pkg_check##*:}"
  echo -n "  npx -y @plur-ai/$pkg_name@$pkg_ver --version → "
  # Guard under `set -euo pipefail` (bf00781), AND retry on transient npm
  # propagation lag (ETARGET); fail fast on real defects.
  if retry_npm_propagation "$pkg_ver" npx -y "@plur-ai/$pkg_name@$pkg_ver" --version; then
    echo "✓ ($RETRY_OUT)"
  else
    echo "✗"
    echo "      Expected exit 0 + version $pkg_ver in output after retries (exit=$RETRY_EXIT): $RETRY_OUT"
    SMOKE_OK=false
  fi
done
# core has no bin — smoke it by installing the exact @next version and importing
# the ESM entry (#584). This catches the import-time crash class that bricked
# cli@0.9.2 ("Dynamic require of \"os\" is not supported", #64) and confirms the
# Plur class is actually exported at the promoted version, before @latest moves.
echo -n "  @plur-ai/core@$VERSION install + import → "
# Whether the INSTALL itself ever resolved, tracked separately because
# `core_exit` is reused by the import check below and so cannot answer that
# question afterwards. It is the whole distinction the classifier rests on:
# "core never installed" is propagation lag, "core installed and is broken" is
# a defect. Losing it is what let a broken core be advised for promotion.
core_installed=false
# Same propagation-retry as the --version checks above: the install can ETARGET
# while @next is still propagating.
if retry_npm_propagation "" npm install --no-save --no-audit --no-fund "@plur-ai/core@$VERSION"; then
  core_installed=true
fi
core_exit=$RETRY_EXIT
if [ "$core_exit" -eq 0 ]; then
  core_out=$(node --input-type=module -e "import('@plur-ai/core').then(m => process.exit(typeof m.Plur === 'function' ? 0 : 3)).catch(e => { console.error(e && e.message); process.exit(4) })" 2>&1) && core_exit=0 || core_exit=$?
fi
core_inst=$(node -p "require('$SMOKE_DIR/node_modules/@plur-ai/core/package.json').version" 2>/dev/null || echo "?")
if [ "$core_exit" -eq 0 ] && [ "$core_inst" = "$VERSION" ]; then
  echo "✓ (core@$core_inst, Plur export present)"
else
  echo "✗"
  echo "      Expected core@$VERSION to import with a Plur export (exit=$core_exit, installed=$core_inst): ${core_out:-}"
  # The install resolved and core STILL failed — it either crashed on import or
  # is present at the wrong version. Both are genuine defects, and both are the
  # exact class this check exists to catch (#584, #64). Clearing the flag stops
  # the abort from advising "resume → promote core@latest" over a broken core.
  #
  # Guarding on `core_installed` rather than on `core_inst = $VERSION` matters:
  # a version MISMATCH is itself one of the two defects, so keying on the
  # version would misfile it as lag — the same hole one level down.
  # A pure ETARGET exhaustion never sets `core_installed`, so it stays lag.
  if [ "$core_installed" = true ]; then
    SMOKE_ONLY_PROPAGATION=false
  fi
  SMOKE_OK=false
fi
popd > /dev/null
rm -rf "$SMOKE_DIR"
if [ "$SMOKE_OK" != true ]; then
  echo ""
  echo "✗ Smoke test FAILED. @next is published but @latest is unchanged."
  if [ "$SMOKE_ONLY_PROPAGATION" = true ]; then
    # Every failure matched the propagation signature and none was a crash or a
    # wrong version. The published artefacts are almost certainly fine and the
    # registry was simply still catching up — do NOT burn the version.
    echo ""
    echo "  Every failure was npm-propagation lag (ETARGET / no matching version),"
    echo "  never a crash or a version mismatch. The published artefacts are most"
    echo "  likely GOOD and the registry was still catching up."
    echo ""
    echo "  DO NOT ship a new patch version for this. Verify, then RESUME:"
    echo "    1. npx -y @plur-ai/cli@$VERSION --version    # expect $VERSION"
    echo "    2. npx -y @plur-ai/plur@$VERSION --version and npx -y @plur-ai/mcp@$VERSION --version    # expect $VERSION"
    echo "    3. If all report $VERSION, promote and continue the release:"
    echo "         for p in core plur cli mcp; do npm dist-tag add @plur-ai/\$p@$VERSION latest; done"
    echo "       then finish PyPI (Step 6), GitHub release (7), website (8), tweet (9)."
    echo "    4. Only if a check CRASHES or reports the wrong version is this a real"
    echo "       defect — then revert @next and ship the next patch (see below)."
    echo ""
    echo "  Revert @next only if step 1 or 2 shows a genuine defect:"
  else
    echo "  A check crashed or reported the wrong version — this is a real defect."
    echo "  To revert @next:"
  fi
  echo "    npm dist-tag rm @plur-ai/core next"
  echo "    npm dist-tag rm @plur-ai/plur next"
  echo "    npm dist-tag rm @plur-ai/mcp next"
  echo "    npm dist-tag rm @plur-ai/cli next"
  if [ -n "$CLAW_VERSION" ]; then
    echo "    npm dist-tag rm @plur-ai/claw next"
  fi
  if [ "$SMOKE_ONLY_PROPAGATION" != true ]; then
    echo "  Then ship a fix as the next patch (e.g. $VERSION → next-patch) and re-run."
  fi
  exit 1
fi
echo "✓ Smoke test passed."
echo ""

# --- 5c. Promote @next → @latest ---
# Past this point, @latest is updated. Users on @latest start receiving the
# new version. PyPI publish + GH release + tweet follow.
echo "--- Step 5c: Promote @next → @latest ---"
# Names the package that failed (#1088): some are on the new `latest` by then
# and the rest are not, and the command is safe to repeat.
promote_latest() {
  echo "  $1 → @latest"
  if ! npm dist-tag add "$1" latest; then
    echo ""
    echo "✗ Step 5c: could not move $1 to @latest (npm's output is above)."
    echo "  The packages listed before it are already on @latest. Finish with"
    echo "    npm dist-tag add $1 latest"
    echo "  and the same for every package of this release after it, then do"
    echo "  PyPI (Step 6), GitHub release (7), website (8) and tweet (9)."
    exit 1
  fi
}
for pkg in core plur cli mcp; do
  promote_latest "@plur-ai/$pkg@$VERSION"
done
if [ -n "$DSH_VERSION" ]; then
  promote_latest "@plur-ai/dsh@$DSH_VERSION"
fi
if [ -n "$CLAW_VERSION" ]; then
  promote_latest "@plur-ai/claw@$CLAW_VERSION"
fi
if [ -n "$OPENCODE_VERSION" ]; then
  promote_latest "@plur-ai/opencode@$OPENCODE_VERSION"
fi
promote_latest "@plur-ai/langchain@$VERSION"
for ext in ext-graph ext-harness-audit ext-importers ext-meta; do
  promote_latest "@plur-ai/$ext@$VERSION"
done
echo ""

# --- 6. Publish PyPI ---
echo "--- Step 6: Publish PyPI ---"
# plur-hermes requires plur-memory of this version and imports from it. plur-memory is published
# by the publish-python.yml workflow (trusted publishing), never by this script. Uploading
# plur-hermes first would make every `pip install plur-hermes` fail until plur-memory follows,
# and a PyPI upload cannot be taken back. So: plur-memory first, or nothing goes to PyPI here
# and the last lines of this run say what is left.
PYPI_PENDING=""
echo -n "  Is plur-memory==$VERSION on PyPI... "
plur_ai_ok=false
for _attempt in $(seq 1 20); do
  if curl -sf "https://pypi.org/pypi/plur-memory/$VERSION/json" > /dev/null 2>&1; then
    plur_ai_ok=true; break
  fi
  if [ "$_attempt" = 1 ]; then
    echo "not yet."
    echo "    Publish it now, in another terminal (the tag is pushed):"
    echo "      gh workflow run publish-python.yml --repo plur-ai/plur --ref v$VERSION"
    echo -n "    Waiting up to 5 minutes"
  fi
  echo -n "."
  sleep 15
done
if [ "$plur_ai_ok" = true ]; then
echo "✓"
cd packages/hermes
rm -rf dist/
# Full build output: piping to tail-1 previously swallowed errors (Metadata-Version 2.5
# incompatibility silenced the failure and `set -e` exited with no diagnostic). Emit all
# output so any build error is immediately readable. (#947)
python3 -m build
# Preflight: validate dist files before upload. Catches stale twine (e.g. twine too old
# for Metadata-Version 2.5) with a clear error rather than a silent upload failure. If
# this fails: pip install -U twine pkginfo (#947)
if ! python3 -m twine check dist/*; then
  echo "✗ Step 6: twine check failed."
  echo "  twine or pkginfo may be outdated: pip install -U twine pkginfo"
  exit 1
fi
# Full output here too: `| tail -1` previously ate the twine error and `set -e` exited
# silently, leaving the operator to notice the GH release was missing. Explicit `if !`
# preserves exit code and prints a recovery hint. (#947)
if ! TWINE_USERNAME=__token__ TWINE_PASSWORD="$PYPI_TOKEN_PLUR_HERMES" python3 -m twine upload dist/*; then
  echo ""
  echo "✗ Step 6: twine upload failed. See output above."
  echo "  If 'not a valid metadata version': pip install -U twine pkginfo"
  echo "  PyPI is immutable: a partial upload may have registered the filename; check"
  echo "  https://pypi.org/project/plur-hermes/#history before retrying."
  exit 1
fi

# Post-publish verification (#584). PyPI is IMMUTABLE — a dropped or partial
# upload can't be overwritten, only superseded by a new version — and this step
# runs AFTER npm @latest already moved, so a silent PyPI miss = a half-published
# release. Verify the version is actually retrievable (retry for propagation lag),
# and if not, print the exact recovery path rather than exiting 0 as if done.
echo -n "  Verifying plur-hermes==$VERSION on PyPI... "
pypi_ok=false
for _attempt in 1 2 3 4 5; do
  if curl -sf "https://pypi.org/pypi/plur-hermes/$VERSION/json" > /dev/null 2>&1; then
    pypi_ok=true; break
  fi
  sleep 6
done
if [ "$pypi_ok" = true ]; then
  echo "✓"
else
  echo "✗ not visible after retries"
  echo ""
  echo "  ⚠ plur-hermes==$VERSION did not verify on PyPI. npm @latest is ALREADY"
  echo "    promoted, so this is a half-published release — resolve before announcing."
  echo "    PyPI is immutable: you CANNOT re-upload the same version+filename. Recovery:"
  echo "      1. Check https://pypi.org/project/plur-hermes/#history — if $VERSION is"
  echo "         listed, this was propagation lag; no action needed."
  echo "      2. If absent, retry the upload: (cd packages/hermes && \\"
  echo "         TWINE_USERNAME=__token__ TWINE_PASSWORD=\$PYPI_TOKEN_PLUR_HERMES \\"
  echo "         python3 -m twine upload dist/*)"
  echo "      3. If the filename is locked (a partial upload registered it), the version"
  echo "         is burned — bump to the next patch and re-release; it cannot be reused."
fi
else
  echo ""
  PYPI_PENDING="plur-memory $VERSION is not on PyPI, so plur-hermes $VERSION was not uploaded"
  echo "  ✗ $PYPI_PENDING."
  echo "    Nothing is broken: the previous plur-hermes stays the latest on PyPI. To finish, in this order:"
  echo "      1. gh workflow run publish-python.yml --repo plur-ai/plur --ref v$VERSION"
  echo "      2. once https://pypi.org/project/plur-memory/$VERSION/ exists:"
  echo "         (cd packages/hermes && rm -rf dist && python3 -m build && python3 -m twine check dist/* \\"
  echo "           && TWINE_USERNAME=__token__ TWINE_PASSWORD=\$PYPI_TOKEN_PLUR_HERMES python3 -m twine upload dist/*)"
fi
cd "$REPO_ROOT"
echo ""

# --- 7. GitHub release ---
echo "--- Step 7: GitHub release ---"
# Extract current version section from CHANGELOG (stop at next ## heading)
RELEASE_NOTES=$(changelog_section "$VERSION")
if [ -z "$RELEASE_NOTES" ]; then
  RELEASE_NOTES="Release v$VERSION — see CHANGELOG.md for details."
fi
# The Claude Desktop extension built at Step 3.95 is the release's one asset.
if ! gh release create "v$VERSION" --title "v$VERSION" --notes "$RELEASE_NOTES" "$MCPB_FILE"; then
  echo ""
  echo "✗ Step 7: gh release create failed for v$VERSION (output above). npm and PyPI are published."
  echo "  Create the release by hand with $MCPB_FILE attached, then do the MCP Registry"
  echo "  dispatch (7b), website (8) and tweet (9)."
  exit 1
fi
echo ""

# --- 7b. Publish to the official MCP Registry ---
# Publishing server.json to registry.modelcontextprotocol.io is what propagates
# the release to the directories that ingest it (mcp.so, PulseMCP, …); Glama
# re-scans npm/GitHub on its own. The publish-mcp-registry workflow used to run
# only on `release: published`, but that event is SUPPRESSED when the release is
# created by a GITHUB_TOKEN-authenticated actor (GitHub's recursion guard) — which
# silently skipped the registry publish for v0.14.0. So we dispatch it explicitly
# on the tag here, which is now the single deterministic trigger (the workflow's
# release trigger has been removed). Non-fatal: a registry hiccup must never fail
# an otherwise-good release.
echo "--- Step 7b: MCP Registry publish ---"
if gh workflow run "Publish to MCP Registry" --ref "v$VERSION"; then
  echo "  Dispatched registry publish for v$VERSION → registry.modelcontextprotocol.io"
else
  echo "  ⚠ Could not dispatch the registry publish. Run it manually:"
  echo "      gh workflow run \"Publish to MCP Registry\" --ref v$VERSION"
fi
echo ""

# --- 8. Website deploy ---
# Closes engrams ENG-2026-0422-052/053 — plur.ai must be updated as part
# of every release, not as a follow-up. Step 3.8 already refused a missing or
# stale website checkout, and a stale live site when there is no deploy key.
# With a key, rsync the checkout; either way, check what plur.ai serves. The
# packages are out by now, so a problem here is reported, not fatal.
echo "--- Step 8: Website deploy ---"
if [ "$NO_WEBSITE" = true ]; then
  WEBSITE_PENDING="plur.ai was not deployed (--no-website)"
  echo "  ⊘ Skipped (--no-website). Push the website repo (the push deploys it), or:"
  echo "    rsync -avz -e \"ssh -i $DEPLOY_KEY -o IdentitiesOnly=yes\" $WEBSITE_DIR/ $DEPLOY_TARGET \\"
  echo "      --exclude='.git' --exclude='node_modules'"
else
  if [ -f "$DEPLOY_KEY" ]; then
    echo "  Deploying $WEBSITE_DIR → $DEPLOY_TARGET"
    # IdentitiesOnly: without it, an ssh-agent loaded with several keys offers
    # them all before -i, and the server disconnects with "Too many
    # authentication failures" — killed Step 8 of the 0.16.0 release on a
    # machine whose agent carried a full keyring.
    if ! rsync -az -e "ssh -i $DEPLOY_KEY -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new" \
      "$WEBSITE_DIR/" "$DEPLOY_TARGET" \
      --exclude='.git' --exclude='node_modules' --exclude='.DS_Store' \
      --exclude='.gstack' --exclude='CLAUDE.md' --exclude='.github' \
      --exclude='scripts' --exclude='blog-app'; then
      echo "  ✗ rsync failed (output above)"
    fi
  else
    echo "  No deploy key here; a push to the website repo deploys plur.ai"
  fi
  # A lasting mismatch after an rsync likely means the wrong path
  # (engram ENG-2026-0402-048: must be /var/www/sites/plur.ai, not /var/www/plur.ai).
  for _attempt in 1 2 3 4; do
    LIVE_VERSION=$(live_site_version)
    [ "$LIVE_VERSION" = "$VERSION" ] && break
    sleep 10
  done
  if [ "$LIVE_VERSION" = "$VERSION" ]; then
    echo "  ✓ plur.ai serving softwareVersion=$VERSION"
  else
    WEBSITE_PENDING="plur.ai serves ${LIVE_VERSION:-no readable version}, not $VERSION"
    echo "  ✗ $WEBSITE_PENDING"
    echo "     - Deploy path: must be /var/www/sites/plur.ai/ (NOT /var/www/plur.ai/)"
    echo "     - Caddy config: confirm root pointing to /var/www/sites/plur.ai/"
  fi
fi
echo ""

# --- 9. Tweet ---
if [ "$SKIP_TWEET" = true ]; then
  echo "--- Step 9: Tweet (skipped) ---"
else
  echo "--- Step 9: Tweet ---"
  # $TWEET and $REPLY are already populated and validated by step 3.5.
  # This block just posts them.

  echo "$TWEET"
  echo ""
  echo "--- Reply ---"
  echo "$REPLY"
  echo ""

  if [ -n "$PYPI_PENDING" ]; then
    echo "  ⚠ PYPI PENDING: $PYPI_PENDING. The tweet below goes out before it is fixed."
  fi
  if [ -n "$WEBSITE_PENDING" ]; then
    echo "  ⚠ WEBSITE PENDING: $WEBSITE_PENDING. The tweet below goes out before it is fixed."
  fi
  post_tweet_pair
fi

# --- 9b. Post-release pin verification ---
#
# Asserts, against the LIVE registry, that every published package is actually
# reachable at the version just released. Two real misses on 2026-08-03 motivate
# each half:
#
#   dist-tags — @plur-ai/claw was published by hand with `pnpm publish`, which
#     writes `latest` and leaves `next` alone. Its `next` tag sat on 0.10.0 for
#     two months, so `npm install @plur-ai/claw@next` served a build from before
#     the whole data-loss audit series. The pipeline's publish -> smoke ->
#     promote flow moves both tags; a manual publish silently does not.
#
#   resolved deps — `workspace:*` is rewritten at publish time, so a package
#     that is NOT republished keeps pointing at whatever core it was last built
#     against. claw@0.10.0 depended on @plur-ai/core@0.10.0, which meant every
#     OpenClaw user ran a core without any of the protections this release
#     exists to ship. Nothing anywhere flagged it. mcp, cli and migrate still
#     pin the exact core; the plugins (opencode, claw, dsh) declare a range
#     since #1831, so their published requirement is checked against $VERSION
#     by scripts/check-plugin-core-range.mjs --post, for all three, released
#     in this run or not.
#
# Warn-only by design: the release has already happened by this point, so
# failing hard would report a disaster that is not one. The point is to say
# plainly what still needs fixing while the operator is still looking.
echo ""
echo "--- Step 9b: Post-release pin verification ---"

PIN_PROBLEMS=0
verify_pins() {
  local pkg="$1" want="$2"
  local tags latest next deps want_core_pin
  tags=$(npm view "$pkg" dist-tags --json 2>/dev/null) || {
    echo "  ? $pkg — could not read dist-tags (registry unreachable?)"; return
  }
  latest=$(printf '%s' "$tags" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s).latest||"")}catch{console.log("")}})')
  next=$(printf '%s' "$tags" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s).next||"")}catch{console.log("")}})')

  if [ "$latest" = "$want" ]; then echo "  ✓ $pkg latest=$want"; else
    echo "  ✗ $pkg latest=$latest (expected $want)"; PIN_PROBLEMS=$((PIN_PROBLEMS+1)); fi

  # `next` only matters when it exists; a package that never used the tag is fine.
  if [ -n "$next" ] && [ "$next" != "$want" ]; then
    echo "  ✗ $pkg next=$next (expected $want) — run: npm dist-tag add $pkg@$want next"
    PIN_PROBLEMS=$((PIN_PROBLEMS+1))
  elif [ -n "$next" ]; then echo "  ✓ $pkg next=$want"; fi

  # Published dependency on core must be the core we just shipped. The plugins
  # and first-party extensions declare a range instead; the --post check below judges plugins.
  case "$pkg" in
    @plur-ai/core|@plur-ai/claw|@plur-ai/dsh|@plur-ai/opencode) want_core_pin=false ;;
    @plur-ai/ext-*) want_core_pin=false ;;
    *) want_core_pin=true ;;
  esac
  if [ "$want_core_pin" = true ]; then
    deps=$(npm view "$pkg@$want" dependencies --json 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const d=JSON.parse(s)||{};console.log(d["@plur-ai/core"]||"")}catch{console.log("")}})')
    if [ -n "$deps" ]; then
      case "$deps" in
        *"$VERSION"*) echo "  ✓ $pkg -> @plur-ai/core $deps" ;;
        *) echo "  ✗ $pkg -> @plur-ai/core $deps (expected $VERSION) — republish it"
           PIN_PROBLEMS=$((PIN_PROBLEMS+1)) ;;
      esac
    fi
  fi
}

for pkg in @plur-ai/core @plur-ai/plur @plur-ai/mcp @plur-ai/cli; do
  verify_pins "$pkg" "$VERSION"
done
if [ -n "$CLAW_VERSION" ]; then
  verify_pins "@plur-ai/claw" "$CLAW_VERSION"
fi
verify_pins "@plur-ai/langchain" "$VERSION"
for ext in ext-graph ext-harness-audit ext-importers ext-meta; do
  verify_pins "@plur-ai/$ext" "$VERSION"
done
# Every plugin's published `latest`, released in this run or not, must accept
# the core just shipped. Exit 1 = it does not; exit 2 = could not check.
POST_RANGE_STATUS=0
node "$REPO_ROOT/scripts/check-plugin-core-range.mjs" --core "$VERSION" --post --releasing "${RELEASING_PLUGINS#,}" || POST_RANGE_STATUS=$?
if [ "$POST_RANGE_STATUS" -ne 0 ]; then
  echo "  ! plugin core-range check exited $POST_RANGE_STATUS (above) — a follow-up, not a failed release."
  PIN_PROBLEMS=$((PIN_PROBLEMS+1))
fi

if [ "$PIN_PROBLEMS" -gt 0 ]; then
  echo ""
  echo "  ⚠ $PIN_PROBLEMS pin problem(s) above. The release shipped; these are follow-ups."
else
  echo "  All pins verified."
fi

echo ""
echo "=== Release v$VERSION complete ==="
echo ""
echo "Published:"
# Report what was ACTUALLY published. This line named claw at $VERSION
# unconditionally — but claw is on its own version track and ships only with
# --claw, so a release without it announced a version that was never published.
# A summary nobody can trust is worse than no summary.
NPM_PUBLISHED="@plur-ai/core@$VERSION @plur-ai/plur@$VERSION @plur-ai/mcp@$VERSION @plur-ai/cli@$VERSION"
if [ -n "$CLAW_VERSION" ]; then
  NPM_PUBLISHED="$NPM_PUBLISHED @plur-ai/claw@$CLAW_VERSION"
fi
if [ -n "$DSH_VERSION" ]; then
  NPM_PUBLISHED="$NPM_PUBLISHED @plur-ai/dsh@$DSH_VERSION"
fi
if [ -n "$OPENCODE_VERSION" ]; then
  NPM_PUBLISHED="$NPM_PUBLISHED @plur-ai/opencode@$OPENCODE_VERSION"
fi
NPM_PUBLISHED="$NPM_PUBLISHED @plur-ai/langchain@$VERSION"
for ext in ext-graph ext-harness-audit ext-importers ext-meta; do
  NPM_PUBLISHED="$NPM_PUBLISHED @plur-ai/$ext@$VERSION"
done
echo "  npm: $NPM_PUBLISHED"
if [ -n "$PYPI_PENDING" ]; then
  echo "  PyPI: nothing uploaded (see below)"
else
  echo "  PyPI: plur-hermes==$VERSION"
fi
echo "  GitHub: https://github.com/plur-ai/plur/releases/tag/v$VERSION"
if [ -n "$PYPI_PENDING" ]; then
  echo ""
  echo "⚠ STILL TO DO — PyPI: $PYPI_PENDING. First: gh workflow run publish-python.yml --repo plur-ai/plur --ref v$VERSION. Then upload plur-hermes (RELEASING.md, \"Python packages: plur-ai first\")."
fi
if [ -n "$WEBSITE_PENDING" ]; then
  echo ""
  echo "⚠ STILL TO DO — website: $WEBSITE_PENDING. Deploy it now."
else
  echo "  Website: https://plur.ai ($VERSION)"
fi
