#!/usr/bin/env bash
# Remove the eido relay (#1186, ADR 0018). It runs mac-mcp-relay's uninstaller for the "eido"
# relay, and removes the LaunchAgent an earlier version of install.sh set up.
#
#   infra/assistant-relay/uninstall.sh --relay-src <dir>           stop the relay's container and
#                                                                  Colima VM, and stop the VM
#                                                                  starting at login
#   infra/assistant-relay/uninstall.sh --relay-src <dir> --purge   also delete its volumes
#                                                                  (registered clients, refresh
#                                                                  tokens, credential hashes),
#                                                                  image, VM and settings
#
# It asks before turning Funnel off. The gate keeps its agent token until you run assistant-link
# again or unset EIDO_ASSISTANT_RELAY_URL. DRY_RUN=1 prints the commands instead of running them.

set -euo pipefail

DRY_RUN="${DRY_RUN:-0}"
export DRY_RUN
OLD_LABEL="com.eido.assistant-relay.colima"
die() { printf 'eido-relay uninstall: %s\n' "$*" >&2; exit 1; }
run() { if [[ "$DRY_RUN" == "1" ]]; then printf '+ %s\n' "$*" >&2; else "$@"; fi; }

RELAY_SRC=""
PASS=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --relay-src) [[ $# -ge 2 ]] || die "--relay-src needs a path"; RELAY_SRC="$2"; shift 2 ;;
    --purge) PASS+=("$1"); shift ;;
    -h | --help) awk 'NR > 1 && !/^#/ { exit } NR > 1' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown argument $1" ;;
  esac
done
[[ -n "$RELAY_SRC" ]] || die "pass --relay-src <mac-mcp-relay checkout>"
UNINSTALLER="$RELAY_SRC/deploy/macos/uninstall.sh"
[[ -f "$UNINSTALLER" ]] || die "$RELAY_SRC is not a mac-mcp-relay checkout (no deploy/macos/uninstall.sh)"

if [[ -f "$HOME/Library/LaunchAgents/$OLD_LABEL.plist" ]]; then
  run launchctl bootout "gui/$(id -u)/$OLD_LABEL" 2>/dev/null || true
  run rm -f "$HOME/Library/LaunchAgents/$OLD_LABEL.plist"
fi
exec bash "$UNINSTALLER" --instance eido ${PASS[@]+"${PASS[@]}"}
