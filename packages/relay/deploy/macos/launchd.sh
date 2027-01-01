# shellcheck shell=bash
# Loading a LaunchAgent so that running the installer again works.
# Sourced by install.sh; it defines functions and changes nothing.
#
# launchctl bootout returns before launchd has finished removing the
# service. A bootstrap straight after it then fails with
# "Bootstrap failed: 5: Input/output error", which is what a second run of
# the installer hit. reload_launch_agent waits until the old copy is gone,
# and tries again a few times, before it gives up.
#
# LAUNCHCTL, LAUNCHD_WAIT_TRIES and LAUNCHD_WAIT_SECS exist so the tests can
# run this against a stand-in launchctl.

LAUNCHCTL="${LAUNCHCTL:-launchctl}"
LAUNCHD_WAIT_TRIES="${LAUNCHD_WAIT_TRIES:-20}"
LAUNCHD_WAIT_SECS="${LAUNCHD_WAIT_SECS:-0.5}"
LAUNCHD_ATTEMPTS="${LAUNCHD_ATTEMPTS:-3}"

# launch_agent_loaded TARGET: true while launchd still knows the service.
launch_agent_loaded() {
  "$LAUNCHCTL" print "$1" >/dev/null 2>&1
}

# unload_launch_agent TARGET: boot the service out if it is loaded, then wait
# for launchd to let go of it. Not being loaded is not an error.
unload_launch_agent() {
  local target="$1" i
  launch_agent_loaded "$target" || return 0
  "$LAUNCHCTL" bootout "$target" >/dev/null 2>&1 || true
  for ((i = 0; i < LAUNCHD_WAIT_TRIES; i++)); do
    launch_agent_loaded "$target" || return 0
    sleep "$LAUNCHD_WAIT_SECS"
  done
  return 1
}

# reload_launch_agent DOMAIN LABEL PLIST: load PLIST fresh, replacing any copy
# of LABEL already loaded, so a changed file takes effect now. On failure it
# prints launchctl's last error and returns non-zero.
reload_launch_agent() {
  local domain="$1" label="$2" plist="$3"
  local target="$domain/$label" attempt err=""
  for ((attempt = 1; attempt <= LAUNCHD_ATTEMPTS; attempt++)); do
    unload_launch_agent "$target" || true
    if err="$("$LAUNCHCTL" bootstrap "$domain" "$plist" 2>&1)"; then
      return 0
    fi
    sleep "$LAUNCHD_WAIT_SECS"
  done
  printf 'launchctl could not load %s: %s\n' "$label" "${err:-no error text}" >&2
  printf 'Check the file with: plutil -lint %s\n' "$plist" >&2
  printf 'and the service with: launchctl print %s\n' "$target" >&2
  return 1
}
