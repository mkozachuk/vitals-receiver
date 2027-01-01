#!/usr/bin/env bash
# Install (or reinstall) vitals as a user LaunchAgent. Idempotent.
#
#   bash scripts/service-install.sh               install, start, verify
#   bash scripts/service-install.sh --print-node  only report which node the
#                                                 plist would get, and exit
#
# Anything else changes nothing and exits 2.
#
# Run this from a normal login shell. Some sandboxes and agent runtimes refuse
# to register a persistent job from inside their own process; if yours does,
# that guard is correct -- run the script from a terminal instead.
#
# Needs launchagent-kit (`lak`), found by scripts/_lak.sh: $LAK if set, else
# `lak` on PATH; neither -> it stops before touching anything. launchagent-kit
# is not published at the moment; without it, run the daemon in the foreground
# (`npm start`, see the README). The plist is rendered and linted BEFORE the
# running job is touched; a bad template leaves it running.
#
# VITALS_NODE=/path/to/node pins the interpreter explicitly (it must be node
# >= 22 and must load better-sqlite3); otherwise the candidates below are tried
# in order.
set -euo pipefail

# Checked before anything is looked for: whoever passes something else expects
# more than this script does.
PRINT_NODE=0
if [ $# -eq 1 ] && [ "$1" = "--print-node" ]; then
  PRINT_NODE=1
elif [ $# -gt 0 ]; then
  echo "service-install.sh takes no arguments, or --print-node alone to report which Node it would use. Nothing was changed." >&2
  exit 2
fi

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LABEL="local.vitals.daemon"
TEMPLATE="$REPO/scripts/$LABEL.plist.template"
LOG_DIR="$HOME/Library/Logs/vitals"

READ_PORT="${VITALS_READ_PORT:-4780}"
INGEST_PORT="${VITALS_INGEST_PORT:-4781}"

# Pick the interpreter deliberately; do not inherit it. A Mac can easily carry
# an older node first on PATH and a usable one somewhere else. Any node from 22
# up is accepted; CI tests Node 22, 24 and 26. npm ci installs better-sqlite3
# for the node that runs it, and the module loads only under that major version.
# The version check below only shortlists; the proof is loading the native
# module with the binary we are about to bake into the plist, a few lines down.
NODE_CANDIDATES=(
  "${VITALS_NODE:-}"
  /opt/homebrew/opt/node@22/bin/node   # Homebrew node@22, Apple silicon
  /usr/local/opt/node@22/bin/node      # Homebrew node@22, Intel
  /opt/homebrew/bin/node
  /usr/local/bin/node
  "$(command -v node || true)"
)
pick_node() {
  local c
  if [ -n "${VITALS_NODE:-}" ]; then
    # An explicit choice is not silently overridden: if it is unusable, fail.
    [ -x "$VITALS_NODE" ] || return 1
    "$VITALS_NODE" -e 'const [a]=process.versions.node.split(".").map(Number); process.exit(a>=22?0:1)' 2>/dev/null || return 1
    echo "$VITALS_NODE"; return 0
  fi
  for c in "${NODE_CANDIDATES[@]}"; do
    [ -n "$c" ] && [ -x "$c" ] || continue
    "$c" -e 'const [a]=process.versions.node.split(".").map(Number); process.exit(a>=22?0:1)' 2>/dev/null || continue
    echo "$c"; return 0
  done
  return 1
}
NODE_BIN="$(pick_node || true)"
if [ -z "$NODE_BIN" ]; then
  if [ -n "${VITALS_NODE:-}" ]; then
    echo "VITALS_NODE=$VITALS_NODE is not an executable node >= 22." >&2
  else
    echo "no node >= 22 found (tested with Node 22, 24 and 26)." >&2
    echo "  candidates tried: ${NODE_CANDIDATES[*]:1}" >&2
    echo "  set VITALS_NODE=/path/to/node to choose one explicitly." >&2
  fi
  exit 1
fi
# Absolute: the load check and the printed commands run from another folder,
# and a relative VITALS_NODE has to survive that.
abs() { case "$1" in /*) printf '%s\n' "$1" ;; *) printf '%s\n' "$PWD/$1" ;; esac; }
NODE_BIN="$(abs "$NODE_BIN")"
NODE_DIR="$(dirname "$NODE_BIN")"
echo "using node $("$NODE_BIN" --version) at $NODE_BIN"

TSX="$REPO/node_modules/tsx/dist/loader.mjs"
# %q under the C locale: in a UTF-8 locale the bash 3.2 of macOS cuts letters
# such as "ї" in the middle, and the copied line no longer finds the folder.
# The setting must be a local; bash 3.2 ignores `LC_ALL=C printf`.
quote() { local LC_ALL=C; printf '%q' "$1"; }
# Printed for the user to paste: quoted for the shell, runs from any folder, and
# puts the chosen Node first so that npm installs for that one.
print_npm_ci() { printf '  cd %s && PATH=%s:"$PATH" npm ci\n' "$(quote "$REPO")" "$(quote "$NODE_DIR")" >&2; }
if [ ! -f "$TSX" ]; then
  echo "dependencies missing. Install them with the Node chosen above, then run the install again:" >&2
  print_npm_ci
  exit 1
fi

# The native module is the one dependency that can be present and still wrong.
# better-sqlite3 loads its native part when a database is opened, so an import
# alone proves nothing: open one, from the checkout, with the given Node.
loads_module() {
  (cd "$REPO" && "$1" -e 'import("better-sqlite3").then((m)=>{new m.default(":memory:").close();process.exit(0)}).catch(()=>process.exit(1))') >/dev/null 2>&1
}
if ! loads_module "$NODE_BIN"; then
  echo "better-sqlite3 does not load under Node $("$NODE_BIN" --version) at $NODE_BIN." >&2
  echo "Install the dependencies with that Node, then run the install again:" >&2
  print_npm_ci
  # A second way out, offered only when it is known to work.
  PATH_NODE="$(command -v node || true)"
  [ -z "$PATH_NODE" ] || PATH_NODE="$(abs "$PATH_NODE")"
  if [ -n "$PATH_NODE" ] && [ "$PATH_NODE" != "$NODE_BIN" ] \
    && "$PATH_NODE" -e 'const [a]=process.versions.node.split(".").map(Number); process.exit(a>=22?0:1)' 2>/dev/null \
    && loads_module "$PATH_NODE"; then
    echo "Or use the Node on your PATH, where it does load:" >&2
    printf '  cd %s && VITALS_NODE=%s npm run service:install\n' "$(quote "$REPO")" "$(quote "$PATH_NODE")" >&2
  fi
  exit 1
fi

# Everything above only reads; everything below writes. --print-node stops here.
if [ "$PRINT_NODE" = 1 ]; then
  echo "$NODE_BIN"
  exit 0
fi

# A LAN-facing listener with no credential is worse than no listener, so the
# server exits 1 when the token file is absent. Catch that here instead of
# installing a job that KeepAlive will respawn every 30s forever.
TOKEN_FILE="${VITALS_TOKEN_FILE:-$HOME/Library/Application Support/vitals/token}"
if [ ! -s "$TOKEN_FILE" ]; then
  echo "no credential at $TOKEN_FILE -- run: npm run token:mint" >&2
  exit 1
fi

# shellcheck source=scripts/_lak.sh
. "$REPO/scripts/_lak.sh"

# Render and lint FIRST, while the running job is still untouched. A template
# that does not render, or renders into a plist launchd would reject, must not
# cost a working service its process: fail here and nothing has been stopped.
# The temp file lives outside ~/Library/LaunchAgents and is removed on exit.
RENDER_DIR="$(mktemp -d "${TMPDIR:-/tmp}/vitals-plist.XXXXXX")"
trap 'rm -rf "$RENDER_DIR"' EXIT
RENDERED="$RENDER_DIR/$LABEL.plist"
"$LAK_BIN" render "$TEMPLATE" \
    --var "NODE_BIN=$NODE_BIN" \
    --var "NODE_DIR=$NODE_DIR" \
    --var "TSX=$TSX" \
    --var "LOG_DIR=$LOG_DIR" \
    --var "REPO=$REPO" \
    -o "$RENDERED" \
  || { echo "lak render failed -- running job left untouched" >&2; exit 1; }
"$LAK_BIN" lint --label "$LABEL" "$RENDERED" >/dev/null \
  || { echo "lak lint failed on the rendered plist -- running job left untouched" >&2; exit 1; }

# Stop our own job, and only then sweep for strays. Measured on the first
# reinstall: killing the port holder while the job is still loaded just hands
# the port to the copy KeepAlive respawns a second later, and the installer
# fails on a service that is working perfectly. Unload, then sweep.
# (lak uninstall polls launchctl until the job is gone before it returns.)
"$LAK_BIN" uninstall "$LABEL" || { echo "lak uninstall $LABEL failed" >&2; exit 1; }

# What can still be holding the ports now is a hand-started copy -- npm start,
# or a debugging session. Leave it in place and the LaunchAgent crash-loops on
# EADDRINUSE, which reads as "vitals is broken" rather than "two of you are
# fighting over one port".
for port in "$READ_PORT" "$INGEST_PORT"; do
  strays=$(lsof -nP -iTCP:"$port" -sTCP:LISTEN -t 2>/dev/null || true)
  if [ -n "$strays" ]; then
    echo "port $port is already held by pid(s): $strays -- stopping them before install"
    # shellcheck disable=SC2086
    /bin/kill $strays 2>/dev/null || true
    sleep 2
    still=$(lsof -nP -iTCP:"$port" -sTCP:LISTEN -t 2>/dev/null || true)
    [ -z "$still" ] || { echo "pid(s) $still will not release port $port -- stop them manually and rerun" >&2; exit 1; }
  fi
done

mkdir -p "$HOME/Library/LaunchAgents" "$LOG_DIR"

# No launchctl enable / kickstart -k any more: RunAtLoad starts the job on
# bootstrap, and the kit's launchctl seam deliberately has no kickstart.
"$LAK_BIN" install "$RENDERED" || { echo "lak install failed" >&2; exit 1; }

echo "logs: $LOG_DIR/vitals.log  and  $LOG_DIR/vitals.err.log"
sleep 3
# exec replaces this shell, so the EXIT trap would never fire: clean up now.
rm -rf "$RENDER_DIR"; trap - EXIT
exec "$REPO/scripts/verify-service.sh"
