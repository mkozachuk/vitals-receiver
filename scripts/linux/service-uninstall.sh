#!/usr/bin/env bash
# Remove the systemd user unit. Keeps the store and the credential -- health
# data is not this script's to delete -- unless --purge is given. Lingering is
# left on: other user services may rely on it (loginctl disable-linger).
# The unit goes even when the paths cannot be read; --purge needs them, and
# without them stops before anything.
#
#   bash scripts/linux/service-uninstall.sh            keep the store and the credential
#   bash scripts/linux/service-uninstall.sh --purge    delete them too
#
# Anything else changes nothing and exits 2.
set -euo pipefail
# Checked before anything is looked for: whoever passes something else expects
# something other than what this script does.
PURGE=0
if [ $# -eq 1 ] && [ "$1" = "--purge" ]; then
  PURGE=1
elif [ $# -gt 0 ]; then
  echo "service-uninstall.sh takes no arguments, or --purge alone to delete the store and the credential too. Nothing was changed." >&2
  exit 2
fi
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
UNIT_NAME="vitals.service"
# The rule of scripts/linux/unit.ts, for when unit.ts cannot run.
case "${XDG_CONFIG_HOME:-}" in /*) UNIT_FILE="$XDG_CONFIG_HOME" ;; *) UNIT_FILE=~/.config ;; esac
UNIT_FILE="$UNIT_FILE/systemd/user/$UNIT_NAME"

# _common.sh exits when it cannot read the paths, so a subshell sources it.
# Before the marker: what it wrote to stderr. After it: the KEY=value lines.
MARK="-- paths --"
KNOWN=0
# shellcheck source=scripts/linux/_common.sh
OUT="$( { . "$HERE/_common.sh" && printf '%s\n%s\n' "$MARK" "$PATHS"; } 2>&1 )" || true
case "$OUT" in
  *"$MARK"*)
    printf '%s' "${OUT%%"$MARK"*}" >&2
    while IFS='=' read -r key value; do
      case "$key" in STATE_DIR|DB|TOKEN_FILE|UNIT_FILE) printf -v "$key" '%s' "$value" ;; esac
      if [ "$key" = TOKEN_FILE ]; then KNOWN=1; fi
    done <<< "${OUT#*"$MARK"}" ;;
esac

SELF="bash scripts/linux/service-uninstall.sh"
if [ "$KNOWN" = 0 ]; then
  LINE="$(grep -E '^(vitals: |dependencies missing|no node >= 22)' <<< "$OUT" | tail -n 1 || true)"
  case "$LINE" in
    "vitals: "*) REASON="${LINE#vitals: }"; REPAIR="correct .env or the environment" ;;
    "no node"*)  REASON="${LINE%%;*}"; REPAIR="install Node 22 or later, or set VITALS_NODE=/path/to/node" ;;
    "dependencies"*) REASON="dependencies missing"; REPAIR="npm ci" ;;
    *)
      # A package that is there and does not load: one line of node's error.
      DETAIL="$(sed -n '/^[A-Za-z]*Error[^:]*: /{s///p;q;}' <<< "$OUT")"
      REASON="the packages do not load${DETAIL:+: $DETAIL}"; REPAIR="npm ci" ;;
  esac
  if [ "$PURGE" = 1 ]; then
    {
      echo "--purge stopped: the paths of the store and the credential could not be read: $REASON"
      echo "Nothing was changed. To remove everything, run these in $REPO, in this order:"
      echo "  1. $SELF"
      echo "  2. $REPAIR"
      echo "  3. $SELF --purge"
    } >&2
    exit 1
  fi
fi

if [ -f "$UNIT_FILE" ]; then
  systemctl --user disable --now "$UNIT_NAME" || true
  rm -f "$UNIT_FILE"
  systemctl --user daemon-reload
  echo "uninstalled $UNIT_NAME"
else
  echo "no unit at $UNIT_FILE -- nothing to uninstall"
fi

if [ "$PURGE" = 1 ]; then
  rm -f "$DB" "$DB-wal" "$DB-shm" "$TOKEN_FILE"
  rmdir "$STATE_DIR" 2>/dev/null || true
  rmdir "$(dirname "$TOKEN_FILE")" 2>/dev/null || true
  echo "purged: $DB and $TOKEN_FILE"
elif [ "$KNOWN" = 1 ]; then
  echo "kept: $DB and $TOKEN_FILE (--purge deletes them)"
else
  echo "kept: the store and the credential; their paths could not be read: $REASON"
  echo "to delete them too, in $REPO: $REPAIR, then $SELF --purge"
fi
