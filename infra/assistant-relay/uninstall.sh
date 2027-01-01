#!/usr/bin/env bash
# Take eido off this Mac's relay gateway, or remove eido's own relay (#1186, ADR 0018).
#
#   infra/assistant-relay/uninstall.sh                   take upstream eido off the gateway "mac";
#                                                        Things and any other upstream keep
#                                                        working, and sign-ins drop eido
#   infra/assistant-relay/uninstall.sh --gateway NAME    the same, on gateway NAME
#   infra/assistant-relay/uninstall.sh --own-relay       stop eido's own relay's container and
#                                                        Colima VM, and stop the VM starting
#                                                        at login
#   ... --own-relay --purge                              also delete its volumes (registered
#                                                        clients, refresh tokens, credential
#                                                        hashes), image, VM and settings
#
# With --own-relay it asks before turning Funnel off, and removes the LaunchAgent an earlier
# version of install.sh set up. The gate keeps its agent token until you run assistant-link again
# or unset EIDO_ASSISTANT_RELAY_URL. DRY_RUN=1 prints the commands instead of running them.

set -euo pipefail

DRY_RUN="${DRY_RUN:-0}"
export DRY_RUN
OLD_LABEL="com.eido.assistant-relay.colima"
die() { printf 'eido-relay uninstall: %s\n' "$*" >&2; exit 1; }
run() { if [[ "$DRY_RUN" == "1" ]]; then printf '+ %s\n' "$*" >&2; else "$@"; fi; }

RELAY_SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)/packages/relay"
GATEWAY="mac"
OWN_RELAY=0
PURGE=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --relay-src | --relay-src=*)
      die "--relay-src is gone: the relay is in this checkout; run infra/assistant-relay/uninstall.sh without it" ;;
    --gateway) [[ $# -ge 2 ]] || die "--gateway needs a name"; GATEWAY="$2"; shift 2 ;;
    --own-relay) OWN_RELAY=1; shift ;;
    --purge) PURGE=("$1"); shift ;;
    -h | --help) awk 'NR > 1 && !/^#/ { exit } NR > 1' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown argument $1" ;;
  esac
done
[[ "$GATEWAY" =~ ^[a-z][a-z0-9-]{0,30}$ ]] || die "--gateway: \"$GATEWAY\" is not a relay name"

if [[ "$OWN_RELAY" == "1" ]]; then
  UNINSTALLER="$RELAY_SRC/deploy/macos/uninstall.sh"
  if [[ -f "$HOME/Library/LaunchAgents/$OLD_LABEL.plist" ]]; then
    run launchctl bootout "gui/$(id -u)/$OLD_LABEL" 2>/dev/null || true
    run rm -f "$HOME/Library/LaunchAgents/$OLD_LABEL.plist"
  fi
  exec bash "$UNINSTALLER" --instance eido ${PURGE[@]+"${PURGE[@]}"}
fi

((${#PURGE[@]} == 0)) || die "--purge deletes a whole relay; on a gateway, take eido off without it, or pass --own-relay for eido's own relay"
exec bash "$RELAY_SRC/deploy/macos/install.sh" --instance "$GATEWAY" --remove-upstream eido
