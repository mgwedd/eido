#!/usr/bin/env bash
# Show a relay's log, from the container install.sh started.
#
#   deploy/macos/relay-logs.sh --instance things               the log so far
#   deploy/macos/relay-logs.sh --instance things --follow      keep watching it
#   deploy/macos/relay-logs.sh --instance things --tail 50     the last 50 lines
#
# --instance may be left out when only one relay is installed. Any other
# arguments go to "docker compose logs". It finds the relay's Colima VM by
# name, so it works from any directory.

set -euo pipefail

case "${1:-}" in
  -h|--help) awk 'NR > 1 && !/^#/ { exit } NR > 1' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
esac

# shellcheck source=deploy/macos/common.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/common.sh"
GIVEN=""
if [[ "${1:-}" == "--instance" ]]; then
  [[ $# -ge 2 ]] || { echo "relay-logs: --instance needs a name" >&2; exit 2; }
  GIVEN="$2"; shift 2
fi
NAME="$(mmr_pick_instance "$GIVEN")" || exit 1
mmr_use_instance "$NAME"
mmr_load_ports || exit 1

[[ "$(uname -s)" == "Darwin" ]] || { echo "relay-logs: macOS only" >&2; exit 1; }

mmr_brew_path
COLIMA="$(command -v colima || true)"
DOCKER="$(command -v docker || true)"
[[ -n "$COLIMA" && -n "$DOCKER" ]] || { echo "relay-logs: colima and docker are needed; run install.sh first" >&2; exit 1; }

if ! "$COLIMA" status "$PROFILE" >/dev/null 2>&1; then
  echo "relay-logs: the $PROFILE VM is not running; start it with: colima start $PROFILE" >&2
  exit 1
fi
DOCKER_HOST="$(mmr_docker_host "$PROFILE")"
[[ -n "$DOCKER_HOST" ]] || { echo "relay-logs: could not find the $PROFILE VM's Docker socket" >&2; exit 1; }
export DOCKER_HOST

mmr_compose_cmd
exec "${COMPOSE_CMD[@]}" logs "$@" relay
