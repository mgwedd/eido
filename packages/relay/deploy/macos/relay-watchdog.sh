#!/usr/bin/env bash
# Keeps one relay running and answering:
#
#   relay-watchdog.sh <profile>      e.g. things-relay
#
# That relay's com.mac-mcp-relay.<name>.colima LaunchAgent runs this at login
# and then every minute, and again after the Mac wakes. While the VM runs and
# the relay answers it writes nothing.
#
# If the VM has stopped, it writes the time and the last lines of Lima's logs
# for that VM to its own log: ha.stderr.log (the host side) and the serial
# console (the VM's Linux, where an out-of-memory kill or a kernel panic
# shows). That record goes to the LaunchAgent's log,
# ~/Library/Logs/mac-mcp-relay-<name>-colima.log. Then it starts the VM again,
# and the relay container inside comes back by itself (restart: unless-stopped).
# When two starts in a row have not brought the relay back (after a power cut
# or a crash, what is left of the VM can block a start), it forces the VM to
# stop before the next one, and after that tries once in 15 minutes.
#
# If the VM runs but the relay has not answered on 127.0.0.1 in three checks
# in a row, on the agents' port or on the one Funnel forwards to, something
# inside is stuck: Docker, the port forward or the relay.
# It logs that with the relay's last log lines and restarts the container,
# then, if that did not help, the VM. It does this at most once in 15 minutes.
# It keeps its count in instances/<name>/watchdog.state.
#
# While the relay answers, it looks every five minutes at the way in from
# outside: Tailscale turned off or signed out, or Funnel no longer forwarding
# here. It never turns those on: they decide whether this Mac is public. When
# Tailscale cannot be asked, it says that it could not look, no more.
#
# When this Mac's disk is nearly full, it says so once, until there is room
# again. It deletes nothing: the images a relay no longer needs go at each
# install, and removing more inside the VM may not give the Mac any room back.
#
# When something needs you, it shows one notification on this Mac, once until
# it is fixed, with what to do. Nothing is sent anywhere.
#
# It does nothing while install.sh (which update.sh runs) works on this relay.
#
# It only restarts a VM that install.sh created, and only a profile whose
# name ends in -relay. With no such profile it does nothing, because a bare
# "colima start" would create a new VM with Colima's defaults, which share
# your home folder into it.
#
# COLIMA, COLIMA_HOME, MMR_WATCHDOG_WAIT_SECS and MMR_WATCHDOG_MAX_SECS exist
# so the tests can use stand-ins and not wait.

set -uo pipefail

PROFILE="${1:-}"
if [[ ! "$PROFILE" =~ ^[a-z][a-z0-9-]{0,19}-relay$ ]]; then
  printf 'relay-watchdog: pass the relay VM profile, like things-relay (got "%s")\n' "$PROFILE" >&2
  exit 2
fi
# shellcheck source=deploy/macos/common.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/common.sh"
mmr_use_instance "${PROFILE%-relay}"
COLIMA="${COLIMA:-colima}"
DOCKER="$(command -v docker || echo docker)"
OSASCRIPT="$(command -v osascript || true)"
COLIMA_HOME="${COLIMA_HOME:-$HOME/.colima}"
LIMA_DIR="$COLIMA_HOME/_lima/colima-$PROFILE"

stamp() { date '+%Y-%m-%d %H:%M:%S %z'; }

log() { printf '%s %s\n' "$(stamp)" "$*"; }

# Failed checks in a row before it acts; the seconds between checks beyond
# which they are not in a row (the Mac slept); and how often it may act.
FAILS_BEFORE_ACTING=3
CHECK_GAP_SECS=180
RECOVERY_GAP_SECS=900
# Starts of a stopped VM that did not bring the relay back, before it forces
# the VM to stop first.
STARTS_BEFORE_FORCING=2
# How often it looks at Tailscale and Funnel. Told on the second bad look.
TUNNEL_GAP_SECS=300
# Between looks at a relay that is starting.
WAIT_SECS="${MMR_WATCHDOG_WAIT_SECS:-2}"
STATE_FILE="$INSTANCE_DIR/watchdog.state"

# Run a command for at most SECS seconds, then stop it and return 124. A stuck
# VM makes colima and docker hang, and launchd starts no second copy of this
# script while one is running. macOS has no timeout command.
limited() { # secs command...
  local secs="$1" left pid
  shift
  [[ -z "${MMR_WATCHDOG_MAX_SECS:-}" ]] || secs="$MMR_WATCHDOG_MAX_SECS"
  left=$(( secs * 5 ))
  "$@" &
  pid=$!
  while kill -0 "$pid" 2>/dev/null; do
    if (( left-- <= 0 )); then
      kill "$pid" 2>/dev/null
      sleep 1
      kill -9 "$pid" 2>/dev/null
      wait "$pid" 2>/dev/null
      return 124
    fi
    sleep 0.2
  done
  wait "$pid"
}

# What it remembers between runs. Every value is a number or one word.
#   FAILS      failed checks in a row, the last at CHECKED
#   RECOVERED  when it last restarted something that was stuck
#   STARTS     starts of a stopped VM since the relay last answered
#   TOLD       1 once you were told that the relay does not come back
#   TUNNEL     what was wrong on the last look at Tailscale, at TUNNEL_AT
#              ("unknown": it could not look); TUNNEL_TOLD is what you were
#              told about
#   FUNNEL     1 once Funnel was seen forwarding here, so a relay you never
#              made public is not reported
STATE_KEYS="FAILS CHECKED RECOVERED STARTS TOLD TUNNEL TUNNEL_AT TUNNEL_TOLD FUNNEL"

load_state() {
  local k v
  for k in $STATE_KEYS; do
    v="$(mmr_setting "$STATE_FILE" "$k")"
    [[ "$v" =~ ^([0-9]+|[a-z][a-z-]*)$ ]] || v=0
    printf -v "$k" '%s' "$v"
  done
}

# Written beside the old file and then moved over it, so a full disk leaves
# the last count instead of an empty file. Returns 1 if it could not save.
save_state() {
  local k new="$STATE_FILE.new"
  [[ -d "$INSTANCE_DIR" ]] || return 0
  if { (for k in $STATE_KEYS; do printf '%s=%s\n' "$k" "${!k}" || exit 1; done) >"$new"; } 2>/dev/null \
    && mv -f "$new" "$STATE_FILE" 2>/dev/null; then return 0; fi
  rm -f "$new" 2>/dev/null
  return 1
}

# One notification on this Mac's screen. The texts go in as arguments, so
# nothing in them is run.
notify() { # text [title]
  [[ -n "$OSASCRIPT" ]] || return 0
  limited 10 "$OSASCRIPT" -e 'on run argv' \
    -e 'display notification (item 2 of argv) with title (item 1 of argv)' \
    -e 'end run' "${2:-Claude cannot reach this Mac}" "$1" >/dev/null 2>&1 || true
}

# Say once that this Mac's disk is nearly full. The file disk-room stands for
# "there was room": it is made while there is, and by install.sh, and removed
# when you are told. Removing works when nothing can be written any more, which
# is when a note that you were told could not be kept.
check_disk() {
  local room marker="$INSTANCE_DIR/disk-room"
  [[ -d "$INSTANCE_DIR" ]] || return 0
  room="$(mmr_disk_room)"
  [[ "$room" =~ ^[0-9]+$ ]] || return 0
  if (( room >= MMR_DISK_ENOUGH_KB )); then
    [[ -f "$marker" ]] || { : >"$marker"; } 2>/dev/null
  elif (( room < MMR_DISK_LOW_KB )) && [[ -f "$marker" ]]; then
    rm -f "$marker" 2>/dev/null
    [[ ! -f "$marker" ]] || return 0
    log "this Mac has $(mmr_gb "$room") of disk space left; the $INSTANCE relay stops working when it is full"
    notify "$(mmr_gb "$room") left. When the disk is full, the $INSTANCE relay stops and Claude cannot reach it. Free up some space." "This Mac's disk is almost full"
  fi
}

tell_relay_down() {
  [[ "$TOLD" == "0" ]] || return 0
  TOLD=1
  save_state
  notify "The $INSTANCE relay does not come back by itself. To see why, run this in Terminal: $MMR_HERE/relay-status.sh --instance $INSTANCE"
}

# Both ways into the relay: the agents' port, and the one Funnel forwards to.
relay_answers() { mmr_relay_answers && mmr_public_answers; }

answers_within() { # tries
  local i
  for ((i = 0; i < $1; i++)); do
    relay_answers && return 0
    sleep "$WAIT_SECS"
  done
  return 1
}

restart_container() {
  local json="$STATE_FILE.json" host
  limited 20 "$COLIMA" status "$PROFILE" --json >"$json" 2>/dev/null
  host="$(sed -n 's/.*"docker_socket": *"\([^"]*\)".*/\1/p' "$json")"
  rm -f "$json"
  [[ -n "$host" ]] || { log "could not find Docker in the VM"; return 1; }
  export DOCKER_HOST="$host"
  log "last lines of the relay's log:"
  limited 20 "$DOCKER" logs --tail 15 "$CONTAINER" 2>&1 | sed 's/^/    /'
  limited 60 "$DOCKER" restart "$CONTAINER" >/dev/null || { log "Docker could not restart $CONTAINER"; return 1; }
  answers_within 15
}

restart_vm() {
  # A VM that will not stop is forced to: what the relay keeps is written and
  # synced as it changes (store.ts), so nothing waits for a clean shutdown.
  limited 120 "$COLIMA" stop "$PROFILE" || limited 60 "$COLIMA" stop "$PROFILE" --force
  limited 300 "$COLIMA" start "$PROFILE" --activate=false || { log "could not start relay VM $PROFILE"; return 1; }
  answers_within 30
}

# The relay answers: forget what was wrong, then look at the way in from outside.
relay_is_up() {
  if [[ "$FAILS$STARTS$TOLD" != "000" ]]; then
    (( FAILS < FAILS_BEFORE_ACTING && STARTS == 0 && TOLD == 0 )) || log "relay $INSTANCE answers again"
    FAILS=0 STARTS=0 TOLD=0
    save_state
  fi
  check_tunnel
}

# Ask Tailscale something, for at most 20 seconds, and leave its answer in
# ANSWER. It goes through a file, because a command that is stopped may leave a
# child that keeps a pipe open, and reading that would never end. Returns 125
# when there is no room for the answer.
ask_tailscale() { # arguments...
  local file="$STATE_FILE.tailscale" rc
  ANSWER=""
  (umask 077 && printf '\n' >"$file") 2>/dev/null || return 125
  limited 20 "$TAILSCALE" "$@" >"$file" 2>/dev/null
  rc=$?
  ANSWER="$(cat "$file")"
  rm -f "$file"
  return "$rc"
}

# Why Claude could not get in from outside although the relay answers, as one
# word in PROBLEM: 0 when Funnel forwards here, "unknown" when it could not
# look, "starting" when Tailscale is in between.
find_tunnel_problem() {
  local rc state
  PROBLEM=0
  mmr_tailscale
  [[ -n "$TAILSCALE" ]] || return 0
  ask_tailscale status --json --peers=false
  rc=$?
  state="$(sed -n 's/.*"BackendState": *"\([^"]*\)".*/\1/p' <<<"$ANSWER" | head -n 1)"
  case "$state" in
    NeedsLogin|NeedsMachineAuth) PROBLEM=signed-out ;;
    Stopped) PROBLEM=off ;;
    Running)
      if ! ask_tailscale funnel status; then PROBLEM=unknown
      elif ! mmr_funnel_lists "$PUBLIC_PORT" "$ANSWER"; then PROBLEM=not-forwarding
      fi ;;
    # It says so and fails at once when it is not running. No answer in time,
    # or one that does not say, is something else.
    "") if [[ "$rc" == "0" || "$rc" == "124" || "$rc" == "125" ]]; then PROBLEM=unknown; else PROBLEM=not-running; fi ;;
    *) PROBLEM=starting ;;
  esac
}

check_tunnel() {
  local now text title=""
  now="$(date +%s)"
  (( now - TUNNEL_AT >= TUNNEL_GAP_SECS )) || return 0
  find_tunnel_problem
  if [[ "$PROBLEM" == "0" ]]; then
    FUNNEL=1
    case "$TUNNEL_TOLD" in
      0) ;;
      unknown) log "could look at Tailscale again: nothing is wrong" ;;
      *) log "Tailscale and Funnel are back" ;;
    esac
    TUNNEL_TOLD=0
  elif [[ "$PROBLEM" == "unknown" && "$TUNNEL_TOLD" != "0" ]]; then
    : # What you were told may still hold; this look adds nothing to it.
  elif [[ "$FUNNEL" == "1" && "$PROBLEM" != "starting" && "$PROBLEM" == "$TUNNEL" && "$PROBLEM" != "$TUNNEL_TOLD" ]]; then
    case "$PROBLEM" in
      signed-out) text="Tailscale is signed out. Open Tailscale and sign in." ;;
      off) text="Tailscale is turned off. Open Tailscale and connect." ;;
      not-running) text="Tailscale is not running. Open Tailscale." ;;
      unknown)
        title="Could not check Tailscale"
        text="Tailscale did not answer, so the $INSTANCE relay may or may not be reachable from outside. To look yourself, run this in Terminal: tailscale funnel status" ;;
      *) text="Tailscale Funnel no longer forwards to the $INSTANCE relay. In Terminal: tailscale funnel --bg --https=$(mmr_setting "$INSTANCE_DIR/host.env" FUNNEL_PORT) $PUBLIC_PORT" ;;
    esac
    if [[ "$PROBLEM" == "unknown" ]]; then
      log "relay $INSTANCE answers here; could not look at the way in from outside: $text"
    else
      log "relay $INSTANCE answers here but not from outside: $text"
    fi
    TUNNEL_TOLD="$PROBLEM"
    notify "$text" "$title"
  fi
  TUNNEL="$PROBLEM" TUNNEL_AT="$now"
  save_state
}

# The VM is up; see that the relay in it answers, and act if it has not for a while.
check_relay() {
  local now
  now="$(date +%s)"
  if relay_answers; then relay_is_up; return 0; fi

  (( now - CHECKED <= CHECK_GAP_SECS )) || FAILS=0
  FAILS=$(( FAILS + 1 )) CHECKED="$now"
  if (( FAILS < FAILS_BEFORE_ACTING || now - RECOVERED < RECOVERY_GAP_SECS )); then
    save_state
    return 0
  fi

  # Written first, so being stopped half way does not start this over in a
  # minute. If it cannot be written, a restart would repeat every minute.
  RECOVERED="$now"
  save_state || return 1
  log "relay $INSTANCE has not answered on 127.0.0.1:$AGENT_PORT and :$PUBLIC_PORT in $FAILS checks; restarting its container"
  if restart_container; then
    log "relay $INSTANCE answers again after a container restart"
  else
    log "relay $INSTANCE still does not answer; restarting its VM"
    if ! restart_vm; then
      log "relay $INSTANCE still does not answer; trying again in $(( RECOVERY_GAP_SECS / 60 )) minutes. See: $MMR_SCRIPTS/relay-status.sh --instance $INSTANCE"
      tell_relay_down
      return 1
    fi
    log "relay $INSTANCE answers again after a VM restart"
  fi
  FAILS=0 STARTS=0 TOLD=0
  save_state
}

if mmr_installing; then exit 0; fi

load_state
check_disk
AGENT_PORT="$(mmr_setting "$INSTANCE_DIR/host.env" AGENT_PORT)"
PUBLIC_PORT="$(mmr_setting "$INSTANCE_DIR/host.env" PUBLIC_PORT)"
ports=0
[[ "$AGENT_PORT" =~ ^[0-9]+$ && "$PUBLIC_PORT" =~ ^[0-9]+$ ]] && ports=1

limited 30 "$COLIMA" status "$PROFILE" >/dev/null 2>&1
vm=$?
# 124: the VM is there but does not say how it is, so the relay check decides.
# So does a relay that answers: colima also calls a VM it cannot look into
# stopped, and then a start would do nothing, every minute.
if [[ "$vm" == "0" || "$vm" == "124" ]] || { [[ "$ports" == "1" ]] && relay_answers; }; then
  [[ "$ports" == "1" ]] || exit 0
  check_relay
  exit
fi

if [[ ! -f "$COLIMA_HOME/$PROFILE/colima.yaml" ]]; then
  log "relay VM $PROFILE does not exist; run $MMR_SCRIPTS/install.sh to create it"
  exit 0
fi

force=0
if (( STARTS >= STARTS_BEFORE_FORCING )); then
  now="$(date +%s)"
  (( now - RECOVERED >= RECOVERY_GAP_SECS )) || exit 1
  force=1 RECOVERED="$now"
fi
STARTS=$(( STARTS + 1 ))
# Forcing is only for once in 15 minutes, so not when that cannot be noted.
save_state || [[ "$force" == "0" ]] || exit 1

log "relay VM $PROFILE is not running; starting it"
for log in "$LIMA_DIR/ha.stderr.log" "$LIMA_DIR/serialv.log" "$LIMA_DIR/serial.log"; do
  [[ -f "$log" ]] || continue
  log "last lines of $log:"
  tail -n 15 "$log" | sed 's/^/    /'
done
if [[ "$force" == "1" ]]; then
  log "starting it did not bring the relay back $(( STARTS - 1 )) times; forcing what is left of it to stop first"
  limited 60 "$COLIMA" stop "$PROFILE" --force
fi

# --activate=false keeps your Docker context as it was, as the installer does.
# The limit is for a start that hangs: launchd runs no second copy of this
# script meanwhile, so without it nothing would ever try again.
limited 600 "$COLIMA" start "$PROFILE" --activate=false
rc=$?
if [[ "$rc" != "0" ]]; then
  log "could not start relay VM $PROFILE (colima exited $rc)"
elif [[ "$ports" == "0" ]] || answers_within 15; then
  log "relay VM $PROFILE started"
  STARTS=0 FAILS=0 TOLD=0
  save_state
  exit 0
else
  log "relay VM $PROFILE started, but the relay in it does not answer yet"
fi
if [[ "$force" == "1" ]]; then
  log "trying again in $(( RECOVERY_GAP_SECS / 60 )) minutes. See: $MMR_SCRIPTS/relay-status.sh --instance $INSTANCE"
  tell_relay_down
else
  log "trying again in a minute"
fi
exit "$rc"
