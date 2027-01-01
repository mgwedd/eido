#!/usr/bin/env bash
# Remove one relay installed by install.sh (DECISIONS.md D-016).
#
#   deploy/macos/uninstall.sh --instance NAME           stop the relay's container
#                                                       and its Colima VM, and stop
#                                                       the VM starting at login
#   deploy/macos/uninstall.sh --instance NAME --purge   also delete the relay's
#                                                       volumes (registered clients,
#                                                       refresh tokens, credential
#                                                       hashes), its image, the VM
#                                                       itself and its settings
#
# --instance may be left out when only one relay is installed. Other relays,
# and the agent behind this one, are left alone; the agent keeps dialing until
# you stop it. Run it as yourself. It asks before turning off Tailscale Funnel.
# Colima, Docker and Compose stay installed. DRY_RUN=1 prints the commands
# instead of running them.

set -euo pipefail

# shellcheck source=deploy/macos/common.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/common.sh"

DRY_RUN="${DRY_RUN:-0}"
PURGE=0
GIVEN=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --instance) [[ $# -ge 2 ]] || { echo "uninstall: --instance needs a name" >&2; exit 2; }; GIVEN="$2"; shift 2 ;;
    --purge) PURGE=1; shift ;;
    -h|--help) awk 'NR > 1 && !/^#/ { exit } NR > 1' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "uninstall: unknown argument $1" >&2; exit 2 ;;
  esac
done

run() {
  if [[ "$DRY_RUN" == "1" ]]; then printf '+ %s\n' "$*" >&2; else "$@"; fi
}

[[ "$(uname -s)" == "Darwin" ]] || { echo "uninstall: macOS only" >&2; exit 1; }
[[ "$(id -u)" != "0" ]] || { echo "uninstall: run as yourself, not with sudo" >&2; exit 1; }

NAME="$(mmr_pick_instance "$GIVEN")" || exit 1
mmr_use_instance "$NAME"
mmr_load_ports || exit 1
mmr_brew_path
UID_NUM="$(id -u)"
COLIMA="$(command -v colima || true)"
DOCKER="$(command -v docker || true)"
mmr_tailscale

# Funnel: "add off to the end of the command you used to turn it on"
# (https://tailscale.com/docs/reference/tailscale-cli/funnel).
if mmr_funnel_forwards "$PUBLIC_PORT"; then
  answer=""
  if [[ "$DRY_RUN" != "1" && -t 0 ]]; then read -r -p "Turn off Tailscale Funnel for relay $NAME (port ${FUNNEL_PORT:-443})? [y/N] " answer; fi
  if [[ "$answer" =~ ^([yY]|[yY][eE][sS])$ ]]; then
    run "$TAILSCALE" funnel --https="${FUNNEL_PORT:-443}" off || {
      echo "uninstall: that did not turn Funnel off; see: $TAILSCALE funnel status" >&2
    }
  else
    echo "Funnel left on. It forwards to nothing once the relay stops; turn it off with: $TAILSCALE funnel --https=${FUNNEL_PORT:-443} off" >&2
  fi
elif [[ $? == 2 && -n "$TAILSCALE" ]]; then
  echo "uninstall: could not ask Tailscale whether Funnel is on for relay $NAME; look with: $TAILSCALE funnel status" >&2
fi

# Remove the container while the VM still runs.
if [[ -n "$COLIMA" && -n "$DOCKER" ]] && "$COLIMA" status "$PROFILE" >/dev/null 2>&1; then
  DOCKER_HOST="$(mmr_docker_host "$PROFILE")"
  export DOCKER_HOST
  mmr_compose_cmd
  if [[ "$PURGE" == "1" ]]; then
    run "${COMPOSE_CMD[@]}" down --volumes --rmi all
    # Both volumes are external to compose, so `down --volumes` leaves them.
    for vol in "$STATE_VOLUME" "$CRED_VOLUME"; do
      if "$DOCKER" volume inspect "$vol" >/dev/null 2>&1; then
        run "$DOCKER" volume rm "$vol"
      fi
    done
  else
    run "${COMPOSE_CMD[@]}" down
  fi
elif [[ "$PURGE" != "1" ]]; then
  echo "uninstall: the $PROFILE VM is not running, so the container is already stopped" >&2
fi

# Boot the watchdog out first, so it does not start the VM again, then stop the VM.
if launchctl print "gui/$UID_NUM/$COLIMA_LABEL" >/dev/null 2>&1; then
  run launchctl bootout "gui/$UID_NUM/$COLIMA_LABEL"
fi
run rm -f "$HOME/Library/LaunchAgents/$COLIMA_LABEL.plist"
if [[ -n "$COLIMA" ]]; then
  if [[ "$PURGE" == "1" ]] && grep -qx "$PROFILE" <<<"$("$COLIMA" list 2>/dev/null | awk 'NR > 1 {print $1}' || true)"; then
    # The VM's disk holds the image and volumes, so this removes them even
    # when the VM was not running above.
    run "$COLIMA" delete "$PROFILE" --force --data
  elif "$COLIMA" status "$PROFILE" >/dev/null 2>&1; then
    run "$COLIMA" stop "$PROFILE"
  fi
fi

if [[ "$PURGE" == "1" ]]; then
  run rm -f "${INSTANCE_DIR:?}/host.env" "${INSTANCE_DIR:?}/relay.env" "${INSTANCE_DIR:?}/watchdog.state" "${INSTANCE_DIR:?}/disk-room"
  run rmdir "${INSTANCE_DIR:?}" 2>/dev/null || true
fi

echo "Relay $NAME removed." >&2
