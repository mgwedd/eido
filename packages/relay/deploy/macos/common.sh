# shellcheck shell=bash
# Shared by the scripts in deploy/macos: which relay instance a script works
# on, and the names of that instance's parts. Source it; it runs nothing.
#
# A relay's name (its instance) is 1-20 characters: a lowercase letter, then
# a-z, 0-9 or -. Every part derives from it:
#
#   Colima VM and compose project   <name>-relay
#   container                       <name>-relay-relay-1
#   volumes                         <name>-relay-state, <name>-relay-credentials
#   VM LaunchAgent                  com.mac-mcp-relay.<name>.colima
#   VM log                          ~/Library/Logs/mac-mcp-relay-<name>-colima.log
#   settings                        deploy/macos/instances/<name>/ (not committed)

MMR_HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# MCP_RELAY_INSTANCES_DIR moves the settings elsewhere; the tests use it.
MMR_INSTANCES="${MCP_RELAY_INSTANCES_DIR:-$MMR_HERE/instances}"
export MCP_RELAY_INSTANCES_DIR="$MMR_INSTANCES"

# eido keeps each version it installed itself in app/versions/<commit>, runs
# the one app/current names, and later removes old ones. A relay's LaunchAgent
# and settings must stay where they are, so it runs from your own checkout.
mmr_require_checkout() { # script name
  local dir
  for dir in "$MMR_HERE" "$(cd "$MMR_HERE" && pwd -P)"; do
    case "$dir/" in
      */app/current/* | */app/versions/*)
        printf '%s: %s is eido'\''s own copy of one version, which an update replaces; run this from your eido checkout (packages/relay/deploy/macos)\n' "$1" "$MMR_HERE" >&2
        exit 1 ;;
    esac
  done
}

# How to name these scripts in a command the owner is to run: "deploy/macos"
# from packages/relay, as the docs have it, and the whole path from anywhere
# else, such as the top of the checkout, where "pnpm relay:update" runs.
if [[ deploy/macos -ef "$MMR_HERE" ]]; then MMR_SCRIPTS=deploy/macos; else MMR_SCRIPTS="$(printf '%q' "$MMR_HERE")"; fi

mmr_valid_name() { [[ "$1" =~ ^[a-z][a-z0-9-]{0,19}$ ]]; }

# The names of the relays installed from this checkout, one a line. A relay
# a gateway took over (instances/<name>/taken-over-by) is not one any more.
mmr_instances() {
  local d
  [[ -d "$MMR_INSTANCES" ]] || return 0
  for d in "$MMR_INSTANCES"/*/; do
    [[ -f "$d/host.env" && ! -f "$d/taken-over-by" ]] && basename "$d"
  done
  return 0
}

# Pick the instance a script works on: the one named, or the only one there
# is. Prints the name, or a reason on stderr and returns 1.
mmr_pick_instance() {
  local given="$1" all count
  if [[ -n "$given" ]]; then
    mmr_valid_name "$given" || { echo "relay name \"$given\": use a lowercase letter, then a-z, 0-9 or -, 20 at most" >&2; return 1; }
    printf '%s\n' "$given"
    return 0
  fi
  all="$(mmr_instances)"
  count="$(printf '%s' "$all" | grep -c . || true)"
  if [[ "$count" == "1" ]]; then
    printf '%s\n' "$all"
    return 0
  fi
  if [[ "$count" == "0" ]]; then
    echo "no relay is installed from this checkout; run $MMR_SCRIPTS/install.sh --instance <name>" >&2
  else
    echo "more than one relay is installed; pass --instance with one of: $(printf '%s' "$all" | tr '\n' ' ')" >&2
  fi
  return 1
}

# Set the names of one instance's parts.
mmr_use_instance() {
  INSTANCE="$1"
  PROFILE="$INSTANCE-relay"
  PROJECT="$INSTANCE-relay"
  CONTAINER="$PROJECT-relay-1"
  STATE_VOLUME="$INSTANCE-relay-state"
  CRED_VOLUME="$INSTANCE-relay-credentials"
  COLIMA_LABEL="com.mac-mcp-relay.$INSTANCE.colima"
  COLIMA_LOG="$HOME/Library/Logs/mac-mcp-relay-$INSTANCE-colima.log"
  INSTANCE_DIR="$MMR_INSTANCES/$INSTANCE"
  COMPOSE_FILE="$MMR_HERE/compose.yaml"
  export MCP_RELAY_INSTANCE="$INSTANCE"
}

# Read KEY=value from a settings file the installer wrote, without running it.
mmr_setting() { # file key
  [[ -f "$1" ]] || return 0
  sed -n "s/^$2=//p" "$1" | tail -n 1
}

# Load and check the instance's host ports from instances/<name>/host.env.
mmr_load_ports() {
  local f="$INSTANCE_DIR/host.env"
  PUBLIC_PORT="$(mmr_setting "$f" PUBLIC_PORT)"
  AGENT_PORT="$(mmr_setting "$f" AGENT_PORT)"
  FUNNEL_PORT="$(mmr_setting "$f" FUNNEL_PORT)"
  [[ "$PUBLIC_PORT" =~ ^[0-9]+$ && "$AGENT_PORT" =~ ^[0-9]+$ ]] || {
    echo "relay $INSTANCE has no ports in $f; run $MMR_SCRIPTS/install.sh --instance $INSTANCE" >&2
    return 1
  }
  export MCP_RELAY_PUBLIC_PORT="$PUBLIC_PORT" MCP_RELAY_AGENT_PORT="$AGENT_PORT"
}

# While install.sh works on an instance it keeps its process ID in
# instances/<name>/installing, and the watchdog leaves that relay alone. The
# file counts only while that process runs and for at most an hour, so one
# left behind by a crash does not switch the watchdog off.
mmr_installing() {
  local f="$INSTANCE_DIR/installing" pid
  [[ -n "$(find "$f" -mmin -60 2>/dev/null)" ]] || return 1
  pid="$(cat "$f" 2>/dev/null)"
  [[ "$pid" =~ ^[0-9]+$ ]] && kill -0 "$pid" 2>/dev/null
}

# Whether the relay answers on this Mac. Its agent port refuses a request
# with no token, so 401 means the VM, its Docker, the port forward and the
# relay itself all work. Needs AGENT_PORT.
mmr_relay_answers() {
  local code
  code="$(curl -s -o /dev/null -m 10 -w '%{http_code}' "http://127.0.0.1:$AGENT_PORT/agent/poll?wait=0" 2>/dev/null || true)"
  [[ "$code" == "401" ]]
}

# Whether the port Funnel forwards to answers too. It has a port forward of
# its own, so it can be dead while the agent port works; every call then gets a
# 502 from Tailscale. Any HTTP answer will do: asked by address, the relay
# refuses this page with a 403, and it writes nothing to its log for it (other
# paths would, for a client that is not on the allowlist). Needs PUBLIC_PORT.
mmr_public_answers() {
  local code
  code="$(curl -s -o /dev/null -m 10 -w '%{http_code}' "http://127.0.0.1:$PUBLIC_PORT/consent" 2>/dev/null || true)"
  [[ "$code" =~ ^[234][0-9][0-9]$ ]]
}

# launchd and non-login shells start with a bare PATH; Homebrew lives in one of
# these. They go last, and only when colima is not found already, so whatever
# PATH names first wins: the tests' stubs must never lose to the real colima,
# docker or tailscale on this Mac.
mmr_brew_path() {
  local d
  command -v colima >/dev/null 2>&1 && return 0
  for d in /opt/homebrew/bin /usr/local/bin; do
    if [[ -d "$d" && ":$PATH:" != *":$d:"* ]]; then PATH="$PATH:$d"; fi
  done
  export PATH
}

# The Docker socket of a running Colima VM, or nothing.
mmr_docker_host() { # colima profile
  "$COLIMA" status "$1" --json 2>/dev/null | sed -n 's/.*"docker_socket": *"\([^"]*\)".*/\1/p'
}

# docker compose for this instance, as an array in COMPOSE_CMD.
mmr_compose_cmd() {
  if "$DOCKER" compose version >/dev/null 2>&1; then
    COMPOSE_CMD=("$DOCKER" compose -p "$PROJECT" -f "$COMPOSE_FILE")
  else
    COMPOSE_CMD=("$(command -v docker-compose || echo docker-compose)" -p "$PROJECT" -f "$COMPOSE_FILE")
  fi
}

mmr_tailscale() {
  TAILSCALE="$(command -v tailscale || true)"
  if [[ -z "$TAILSCALE" && -x /Applications/Tailscale.app/Contents/MacOS/Tailscale ]]; then
    TAILSCALE=/Applications/Tailscale.app/Contents/MacOS/Tailscale
  fi
  # Run from a script, the app's own binary may open its window instead of
  # acting as the CLI unless this is set (https://tailscale.com/kb/1080/cli).
  export TAILSCALE_BE_CLI=1
}

# Whether Funnel forwards to 127.0.0.1:PORT; needs mmr_tailscale first.
# Returns 0 when it does, 1 when it does not, and 2 when Tailscale could not
# be asked, which says nothing about Funnel. The output is read whole before
# matching: tailscale writes it a line at a time, so piping it into grep -q
# under pipefail fails whenever more lines follow the match (grep exits, the
# next write kills tailscale with SIGPIPE).
mmr_funnel_forwards() { # port
  [[ -n "${TAILSCALE:-}" ]] || return 2
  local out
  out="$("$TAILSCALE" funnel status 2>/dev/null)" || return 2
  mmr_funnel_lists "$1" "$out"
}

# Whether what "tailscale funnel status" printed names 127.0.0.1:PORT.
mmr_funnel_lists() { # port text
  grep -Eq "127\.0\.0\.1:$1([^0-9]|\$)" <<<"$2"
}

# How much room this Mac has left, in KiB, on the disk that holds the relay's
# VM; nothing when df does not say. The VM's own disk is a file that grows as
# it is written, up to 10 GiB, so a Mac with no room stops the relay saving,
# and then the VM. df may count less than Finder, which adds what macOS could
# clear by itself.
mmr_disk_room() {
  local dir="${COLIMA_HOME:-$HOME/.colima}"
  [[ -d "$dir" ]] || dir="$HOME"
  # The number before the percentage: a disk's name may have spaces in it.
  df -Pk "$dir" 2>/dev/null | awk 'NR > 1 { for (i = 2; i <= NF; i++) if ($i ~ /^[0-9]+%$/ && $(i - 1) ~ /^[0-9]+$/) { print $(i - 1); exit } }'
}

# Below this there is too little room (5 GiB), and from the second on there is
# enough again (6 GiB), so that hovering at the edge is one warning.
MMR_DISK_LOW_KB=5242880
MMR_DISK_ENOUGH_KB=6291456

# KiB as "3.4 GB", in the decimal gigabytes Finder shows.
mmr_gb() { awk -v kb="$1" 'BEGIN { printf "%.1f GB", kb * 1024 / 1000000000 }'; }
