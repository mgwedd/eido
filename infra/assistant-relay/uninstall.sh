#!/usr/bin/env bash
# Remove the eido relay that infra/assistant-relay/install.sh set up (#1186, ADR 0018).
#
#   infra/assistant-relay/uninstall.sh           stop the container and the relay's Colima VM,
#                                                and stop the VM starting at login
#   infra/assistant-relay/uninstall.sh --purge   also delete the relay's volumes (registered
#                                                clients, refresh tokens, credential hashes),
#                                                its image, the Colima VM and relay.env
#
# It does not touch Funnel: turn it off first with `tailscale funnel --https=10000 off`.
# The gate keeps its agent token until you run assistant-link again or unset
# EIDO_ASSISTANT_RELAY_URL. DRY_RUN=1 prints the commands instead of running them.

set -euo pipefail

DRY_RUN="${DRY_RUN:-0}"
PURGE=0
case "${1:-}" in
  "") ;;
  --purge) PURGE=1 ;;
  -h|--help) sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
  *) echo "eido-relay uninstall: unknown argument $1" >&2; exit 2 ;;
esac
run() { if [[ "$DRY_RUN" == "1" ]]; then printf '+ %s\n' "$*" >&2; else "$@"; fi; }

[[ "$(uname -s)" == "Darwin" ]] || { echo "eido-relay uninstall: macOS only" >&2; exit 1; }
[[ "$(id -u)" != "0" ]] || { echo "eido-relay uninstall: run as yourself, not with sudo" >&2; exit 1; }
for d in /usr/local/bin /opt/homebrew/bin; do
  if [[ -d "$d" && ":$PATH:" != *":$d:"* ]]; then PATH="$d:$PATH"; fi
done
export PATH

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROFILE="eido-relay"
LABEL="com.eido.assistant-relay.colima"
COLIMA="$(command -v colima || true)"
DOCKER="$(command -v docker || true)"

if launchctl print "gui/$(id -u)/$LABEL" >/dev/null 2>&1; then
  run launchctl bootout "gui/$(id -u)/$LABEL" || true
fi
run rm -f "$HOME/Library/LaunchAgents/$LABEL.plist"

if [[ -n "$COLIMA" && -n "$DOCKER" ]] && "$COLIMA" status "$PROFILE" >/dev/null 2>&1; then
  export DOCKER_HOST="unix://$HOME/.colima/$PROFILE/docker.sock"
  export EIDO_RELAY_SRC=/nonexistent
  run "$DOCKER" compose -f "$HERE/compose.yaml" down || true
  if [[ "$PURGE" == "1" ]]; then
    run "$DOCKER" volume rm -f eido-relay-state eido-relay-credentials || true
    run "$DOCKER" image rm -f eido-relay:local || true
  fi
  run "$COLIMA" stop "$PROFILE"
fi
if [[ "$PURGE" == "1" ]]; then
  [[ -z "$COLIMA" ]] || run "$COLIMA" delete --force "$PROFILE" || true
  run rm -f "$HERE/relay.env"
fi
echo "eido relay removed$([[ "$PURGE" == "1" ]] && echo ", with its data" || true)." >&2
