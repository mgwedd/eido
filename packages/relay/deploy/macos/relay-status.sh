#!/usr/bin/env bash
# One look at whether everything a relay needs is running:
#
#   deploy/macos/relay-status.sh --instance things
#
# It checks the relay's VM, the LaunchAgent that keeps the VM running, the
# relay container, that the relay answers on 127.0.0.1, that Funnel forwards
# to it and that its public URL answers, and shows when this Mac sleeps and
# when its disk is nearly full. From the relay's own log it also says when the
# relay lost its sign-ins to a damaged file, when it refuses an agent's token
# and, on a gateway, whether each upstream's agent is connected and answers.
# It changes nothing, and exits 1 if any part is down, with the log to read for
# that part and, on the last line, the one command to run (or thing to do)
# next. The agent behind the relay keeps its own log. --instance may be left
# out when only one relay is installed.

set -uo pipefail

case "${1:-}" in
  -h|--help) awk 'NR > 1 && !/^#/ { exit } NR > 1' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
esac

# shellcheck source=deploy/macos/common.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/common.sh"
GIVEN=""
if [[ "${1:-}" == "--instance" ]]; then
  [[ $# -ge 2 ]] || { echo "relay-status: --instance needs a name" >&2; exit 2; }
  GIVEN="$2"; shift 2
fi
NAME="$(mmr_pick_instance "$GIVEN")" || exit 1
mmr_use_instance "$NAME"
mmr_load_ports || exit 1

[[ "$(uname -s)" == "Darwin" ]] || { echo "relay-status: macOS only" >&2; exit 1; }

mmr_brew_path
UID_NUM="$(id -u)"
COLIMA="$(command -v colima || true)"
DOCKER="$(command -v docker || true)"
down=0

line() { printf '%-22s %s\n' "$1" "$2"; }
# The parts are checked in the order they depend on each other, so the first
# one down decides what to run: the rest are often down because of it.
NEXT=""
bad() { line "$1" "$2"; down=1; NEXT="${NEXT:-$3}"; } # part, what is wrong, command
INSTALL_CMD="$MMR_SCRIPTS/install.sh --instance $NAME"

# Shown first and not counted as down: with no room left, everything below
# stops, and none of the commands for it would help.
room="$(mmr_disk_room)"
if [[ "$room" =~ ^[0-9]+$ ]] && (( room < MMR_DISK_LOW_KB )); then
  line "Mac disk" "only $(mmr_gb "$room") left; the relay stops working when it is full"
  NEXT="free up some disk space on this Mac"
fi

if launchctl print "gui/$UID_NUM/$COLIMA_LABEL" >/dev/null 2>&1; then
  line "VM watchdog" "loaded"
else
  bad "VM watchdog" "not loaded, so nothing restarts the relay if it stops" "$INSTALL_CMD"
fi

vm_up=0
container_up=0
if [[ -n "$COLIMA" ]] && "$COLIMA" status "$PROFILE" >/dev/null 2>&1; then
  vm_up=1
  line "VM $PROFILE" "running"
else
  bad "VM $PROFILE" "stopped; the watchdog restarts it within a minute. Why: $COLIMA_LOG" "colima start $PROFILE --activate=false"
fi

if [[ "$vm_up" == "1" && -n "$DOCKER" ]]; then
  DOCKER_HOST="$(mmr_docker_host "$PROFILE")"
  export DOCKER_HOST
  state="$("$DOCKER" inspect -f '{{.State.Status}} since {{.State.StartedAt}}, {{.RestartCount}} restarts' \
    "$CONTAINER" 2>/dev/null || true)"
  if [[ "$state" == running* ]]; then
    line "relay container" "$state"
    container_up=1
  else
    bad "relay container" "${state:-not found}; log: $MMR_SCRIPTS/relay-logs.sh --instance $NAME --tail 50" "$INSTALL_CMD"
  fi
else
  bad "relay container" "unknown while the VM is stopped" "$INSTALL_CMD"
fi

# The agent port refuses a request with no token: a 401 means the relay is up.
code="$(curl -s -o /dev/null -m 5 -w '%{http_code}' "http://127.0.0.1:$AGENT_PORT/agent/poll?wait=0" || true)"
if [[ "$code" == "401" ]]; then
  line "relay on 127.0.0.1" "answering"
else
  bad "relay on 127.0.0.1" "no answer on port $AGENT_PORT (got ${code:-nothing}); the watchdog restarts it after about 3 minutes. Why: $COLIMA_LOG" "$INSTALL_CMD"
fi

if [[ "$code" == "401" ]] && ! mmr_public_answers; then
  bad "Funnel's port" "no answer on port $PUBLIC_PORT, so Claude gets Bad Gateway; the watchdog restarts the relay after about 3 minutes. Why: $COLIMA_LOG" "$INSTALL_CMD"
fi

mmr_tailscale
mmr_funnel_forwards "$PUBLIC_PORT"
case $? in
  0) line "Tailscale Funnel" "on, port ${FUNNEL_PORT:-443} to 127.0.0.1:$PUBLIC_PORT" ;;
  1) bad "Tailscale Funnel" "not forwarding to 127.0.0.1:$PUBLIC_PORT; see: tailscale funnel status" \
    "tailscale funnel --bg --https=${FUNNEL_PORT:-443} $PUBLIC_PORT" ;;
  # Not known, so not counted: the public URL below shows whether it works.
  *) line "Tailscale Funnel" "could not look; see: tailscale funnel status" ;;
esac

# The address Claude is given. The client allowlist covers this document, so
# from this Mac a 403 still means the relay answered.
PUBLIC_URL="$(mmr_setting "$INSTANCE_DIR/relay.env" MCP_RELAY_PUBLIC_URL)"
if [[ -n "$PUBLIC_URL" ]]; then
  meta="$PUBLIC_URL/.well-known/oauth-authorization-server"
  code="$(curl -s -o /dev/null -m 10 -w '%{http_code}' "$meta" || true)"
  case "$code" in
    200) line "public URL" "answering" ;;
    403) line "public URL" "answering (403: the client allowlist, expected from this Mac)" ;;
    *) bad "public URL" "no answer from $meta (got ${code:-nothing})" "tailscale funnel status" ;;
  esac
fi

# A sleeping Mac takes the connector offline. Shown, not counted as down.
sleep_min="$(pmset -g 2>/dev/null | awk '$1 == "sleep" { print $2 }' || true)"
case "$sleep_min" in
  "") line "Mac sleep" "unknown; see: pmset -g" ;;
  0) line "Mac sleep" "never (sleep 0)" ;;
  *) line "Mac sleep" "after $sleep_min min idle (sleep $sleep_min), offline until it wakes; on power: sudo pmset -c sleep 0" ;;
esac

log=""
[[ "$container_up" == "1" ]] && log="$("$DOCKER" logs "$CONTAINER" 2>&1 || true)"

# A relay whose state file was damaged starts with no sign-ins and says so at
# each start until a client signs in (src/relay/store.ts, D-024). Every part
# can be up then, and Claude still gets nothing.
signins="$(grep -E '^mcp-relay: [0-9TZ:.-]+ (sign-ins lost:|client signed in) ' <<<"$log" | tail -n 1 || true)"
if [[ "$signins" == *" sign-ins lost: "* ]]; then
  bad "sign-ins" "lost: the relay's state file was damaged, so it started with none (the file is kept beside it)" \
    "in Claude, open this relay's connector, connect it again and type the relay's passphrase"
fi

# Whether the relay turned an agent away lately. It logs that without saying
# whose token it was. An agent tries again minutes apart (5 for the reference
# client), so look back over two tries.
refused=0
if [[ "$container_up" == "1" ]]; then
  recent="$("$DOCKER" logs --since 11m "$CONTAINER" 2>&1 || true)"
  if grep -Eq 'mcp-relay: agent: rejected a request whose token is not accepted$' <<<"$recent"; then refused=1; fi
fi

# Where one upstream stands, from what a gateway logs about it: "connected" and
# "disconnected" as its agent starts and stops polling, "N tools" when it
# answered, and "initialize failed" or "tools/list failed" with a code when it
# did not (-32001: no answer in time) or answered with an error. Prints that
# last state, and for a failure its code and time.
upstream_state() { # name
  awk -v tag="mcp-relay: upstream $1: " '
    (i = index($0, tag)) {
      what = substr($0, i + length(tag))
      if (what == "connected" || what == "disconnected") state = what
      # A listing begun before the agent left can still end after it.
      else if (state == "disconnected") next
      else if (what ~ /^[0-9]+ tools$/) state = "connected"
      else if (what ~ /^(initialize|tools\/list) failed/) {
        code = what; if (!sub(/^[^(]*\(/, "", code)) code = "none"; sub(/\)$/, "", code)
        state = "failed " code " " (i > 1 ? $1 : "")
      }
    }
    END { print state }' <<<"$log"
}

# The last word about each upstream since the container started.
UPSTREAMS="$(mmr_setting "$INSTANCE_DIR/relay.env" MCP_RELAY_UPSTREAMS)"
if [[ -n "$UPSTREAMS" ]]; then
  # update.sh restarts each agent it knows, on the code already here.
  AGENTS_CMD="$MMR_SCRIPTS/update.sh --instance $NAME --no-pull"
  IFS=',' read -r -a ups <<<"$UPSTREAMS"
  missing=0
  for u in "${ups[@]}"; do
    case "$(upstream_state "$u")" in ""|disconnected) missing=$(( missing + 1 )) ;; esac
  done
  for u in "${ups[@]}"; do
    if [[ "$container_up" != "1" ]]; then
      bad "upstream $u" "unknown while the relay is down" "$INSTALL_CMD"
      continue
    fi
    read -r state code at <<<"$(upstream_state "$u")"
    case "$state" in
      connected) line "upstream $u" "connected"; continue ;;
      failed)
        if [[ "$code" == "-32001" ]]; then
          bad "upstream $u" "stuck: its agent is connected but did not answer the relay${at:+, last at $at}; restart the $u agent" "$AGENTS_CMD"
        else
          bad "upstream $u" "connected, but its agent answered the relay with an error ($code)${at:+, last at $at}; see the $u agent's own log" "$AGENTS_CMD"
        fi
        continue ;;
    esac
    if [[ "$refused" == "1" && "$missing" == "1" ]]; then
      bad "upstream $u" "refused: an agent is running, but the relay does not accept its token, and only $u is missing. Give the relay the hash of the $u agent's token" \
        "$INSTALL_CMD --upstream $u --agent-token-hash <the SHA-256 the $u agent prints>"
    elif [[ "$refused" == "1" ]]; then
      bad "upstream $u" "not connected, and the relay refused an agent's token in the last 11 minutes, maybe this one's; the $u agent's own log says if so" "$AGENTS_CMD"
    elif [[ "$state" == "disconnected" ]]; then
      bad "upstream $u" "disconnected: its agent stopped polling; check that the $u agent is running" "$AGENTS_CMD"
    else
      bad "upstream $u" "not connected since the relay started: check that the $u agent is running and has its token" "$AGENTS_CMD"
    fi
  done
elif [[ "$refused" == "1" ]]; then
  bad "agent" "refused: the relay did not accept an agent's token in the last 11 minutes. Give the relay the hash of its agent's token" \
    "$INSTALL_CMD --agent-token-hash <the SHA-256 the agent prints>"
fi

[[ -z "$NEXT" ]] || printf 'Next: %s\n' "$NEXT"
exit "$down"
