#!/usr/bin/env bash
# Install or update one relay on this Mac, in a hardened container inside its
# own small Colima VM (DECISIONS.md D-016). A relay fronts one MCP server, or,
# as a gateway, several (D-020): Claude then sees one connector whose tools
# come from all of them.
#
# Before you run it:
#   - Homebrew is installed (https://brew.sh); the script offers to install
#     Colima, the Docker CLI and Compose with it if they are missing;
#   - Tailscale is installed and signed in, with MagicDNS and HTTPS on
#     (docs/setup.md has the steps);
#   - the MCP server you are putting behind it (the agent) has given you the
#     SHA-256 of its agent token. The token itself stays with the agent.
#
# Then, as yourself (not with sudo). The first install of a relay needs its
# name, its two ports and the agent token's hash:
#
#   deploy/macos/install.sh --instance things --public-port 27481 --agent-port 23917 \
#     --service-name Things --consent-purpose "read and change your Things to-dos" \
#     --agent-token-hash <sha256>
#
# Running it again with just --instance updates that relay with the settings
# it already has; any option given replaces the stored one. The image is built
# again only if the bundle, the Dockerfile or the compose file changed, and the
# container is recreated, which signs sessions out of it, only if one of those,
# its settings or its credentials changed.
#
# Run it from your own eido checkout: the LaunchAgent and the relay's settings
# stay in it. A relay installed from another checkout (the old mac-mcp-relay
# one, say) is moved here, VM, volumes and sign-ins as they are, and that
# checkout is left alone (docs/moving-over.md).
#
# A gateway gets one upstream per run. To take over relays installed earlier
# on this Mac (their VMs stop; their volumes stay, for a rollback):
#
#   deploy/macos/install.sh --instance mac --public-port 27481 --agent-port 23917 \
#     --service-name "this Mac" --import-from things \
#     --upstream-label Things --upstream-purpose "read and change your Things to-dos"
#   deploy/macos/install.sh --instance mac --import-from eido
#
# The first takes over the old relay's sign-ins, passphrase and agent token;
# later ones take over only the agent token, and keep that relay's passphrase
# as a second one the consent page asks for before it grants that upstream.
#
#   --instance NAME           which relay: a lowercase letter, then a-z, 0-9 or -
#   --public-port PORT        127.0.0.1 port Tailscale Funnel forwards to
#   --agent-port PORT         127.0.0.1 port the agent dials
#   --funnel-port PORT        public HTTPS port: 443 (default), 8443 or 10000
#   --public-url URL          https origin Claude reaches; found from Tailscale if left out
#   --service-name TEXT       what the consent page calls the app; default: the name
#   --consent-purpose TEXT    finishes "<client> wants to ... through this relay"
#   --scope SCOPE             the OAuth scope a one-agent relay grants; default: the name
#   --start-command TEXT      what you run on this Mac to start the agent, shown to
#                             Claude when a call finds it away (never run by the
#                             relay; no secrets); on a gateway, the --upstream's
#   --redirect-uris LIST      comma-separated OAuth callbacks that may connect;
#                             default Claude's two (docs/setup.md)
#   --agent-token-hash HEX    store this agent token hash (replacing any); on a
#                             gateway, the --upstream's
#   --upstream NAME           make this relay a gateway, and add or update the
#                             upstream NAME (also its scope and tool prefix)
#   --upstream-label TEXT     what the consent page calls that upstream
#   --upstream-purpose TEXT   what a client may do with it, for the consent page
#   --upstream-passphrase     choose a second passphrase for that upstream
#   --remove-upstream NAME    take an upstream off the gateway
#   --import-from OLD         take over relay OLD on this Mac as upstream OLD
#                             (or the --upstream given): see above
#   --change-passphrase       choose a new owner passphrase
#   --no-ip-allowlist         accept any client address on machine-facing routes
#   --ip-allowlist            accept only Anthropic's addresses again (the default)
#
# What it does:
#   0. builds the relay's one file, dist/mcp-relay.mjs, from this checkout's
#      lockfile (installing its packages first when they are missing or older
#      than the lockfile). If that fails, nothing that runs is touched;
#   1. starts a Colima VM just for this relay (profile <name>-relay: 1 CPU,
#      512 MiB of memory, 10 GiB of disk, no folders from your Mac shared into
#      it, your Docker context left as it was), and a LaunchAgent that keeps
#      it running and restarts the relay in it when it stops answering;
#   2. builds the relay image from that file, if it changed;
#   3. stores the agent token's hash, and asks for this relay's owner
#      passphrase if none is set; the container gets only hashes, on a named
#      volume it mounts read-only;
#   4. starts the container (leaving a running one be if nothing it runs on
#      changed): non-root, read-only, every capability dropped,
#      no new privileges, no folders from your Mac, ports on 127.0.0.1 only;
#   5. checks both ports answer. If they do not and an earlier version of this
#      relay was running, it starts that one again, with its settings, says so
#      and exits 1. Otherwise it removes this relay's older images, keeping
#      the one that runs and the one it would go back to, and asks before
#      turning on Tailscale Funnel and before changing how your Mac sleeps.
#      Each question defaults to no.
#
# Funnel serves ports 443, 8443 and 10000 only, so one Mac has at most three
# public relays. Give each relay its own Funnel port and its own two local ports.
#
# DRY_RUN=1 prints every command that would change something instead of
# running it, and answers no to every question. Read-only checks still run.

set -euo pipefail

# shellcheck source=deploy/macos/common.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/common.sh"
HERE="$MMR_HERE"
# shellcheck source=deploy/macos/launchd.sh
source "$HERE/launchd.sh"

IMAGE="mcp-relay:local"
# What the relay ran on before this install, for going back to.
PREVIOUS_IMAGE="mcp-relay:previous"
CRED_DIR="/var/lib/mcp-relay/credentials"
# The relay needs about 30 MiB; the VM's own Linux and Docker need the rest.
# Colima's defaults are 2 CPUs, 2 GiB and 100 GiB.
VM_CPUS=1
VM_MEMORY=0.5
VM_DISK=10
# Anthropic's outbound ranges for MCP tool calls, from
# https://platform.claude.com/docs/en/api/ip-addresses
ANTHROPIC_CLIENTS="160.79.104.0/21,153.61.208.0/20"

# Default build attestations carry timestamps, which can give an unchanged
# build a new image ID and so look like a change.
export BUILDX_NO_DEFAULT_ATTESTATIONS=1

DRY_RUN="${DRY_RUN:-0}"
# Between looks at a relay that is starting; the tests set it to 0.
CHECK_WAIT_SECS="${MMR_CHECK_WAIT_SECS:-1}"
NAME=""
OPT_PUBLIC_PORT="" OPT_AGENT_PORT="" OPT_FUNNEL_PORT=""
PUBLIC_URL=""
OPT_SERVICE_NAME="" OPT_PURPOSE="" OPT_SCOPE="" OPT_REDIRECTS="" OPT_START_COMMAND=""
TOKEN_HASH=""
CHANGE_PASSPHRASE=0
OPT_ALLOWLIST=""
UPSTREAM="" OPT_UP_LABEL="" OPT_UP_PURPOSE="" UPSTREAM_PASSPHRASE=0 REMOVE_UPSTREAM="" IMPORT_FROM=""

die() { printf 'install: %s\n' "$*" >&2; exit 1; }
say() { printf '==> %s\n' "$*" >&2; }

# Commands that change something go through run(); read-only ones do not.
run() {
  if [[ "$DRY_RUN" == "1" ]]; then
    printf '+ %s\n' "$*" >&2
  else
    "$@"
  fi
}

# Ask a yes or no question; anything but y or yes is no.
ask() {
  local answer=""
  if [[ "$DRY_RUN" == "1" || ! -t 0 ]]; then
    printf '%s [y/N] n (not asked)\n' "$1" >&2
    return 1
  fi
  read -r -p "$1 [y/N] " answer
  [[ "$answer" =~ ^([yY]|[yY][eE][sS])$ ]]
}

usage() { awk 'NR > 1 && !/^#/ { exit } NR > 1' "$0" | sed 's/^# \{0,1\}//'; exit "${1:-0}"; }

need_value() { [[ $# -ge 2 ]] || die "$1 needs a value"; }
while [[ $# -gt 0 ]]; do
  case "$1" in
    --instance) need_value "$@"; NAME="$2"; shift 2 ;;
    --public-port) need_value "$@"; OPT_PUBLIC_PORT="$2"; shift 2 ;;
    --agent-port) need_value "$@"; OPT_AGENT_PORT="$2"; shift 2 ;;
    --funnel-port) need_value "$@"; OPT_FUNNEL_PORT="$2"; shift 2 ;;
    --public-url) need_value "$@"; PUBLIC_URL="$2"; shift 2 ;;
    --service-name) need_value "$@"; OPT_SERVICE_NAME="$2"; shift 2 ;;
    --consent-purpose) need_value "$@"; OPT_PURPOSE="$2"; shift 2 ;;
    --scope) need_value "$@"; OPT_SCOPE="$2"; shift 2 ;;
    --start-command) need_value "$@"; OPT_START_COMMAND="$2"; shift 2 ;;
    --redirect-uris) need_value "$@"; OPT_REDIRECTS="$2"; shift 2 ;;
    --agent-token-hash) need_value "$@"; TOKEN_HASH="$2"; shift 2 ;;
    --change-passphrase) CHANGE_PASSPHRASE=1; shift ;;
    --upstream) need_value "$@"; UPSTREAM="$2"; shift 2 ;;
    --upstream-label) need_value "$@"; OPT_UP_LABEL="$2"; shift 2 ;;
    --upstream-purpose) need_value "$@"; OPT_UP_PURPOSE="$2"; shift 2 ;;
    --upstream-passphrase) UPSTREAM_PASSPHRASE=1; shift ;;
    --remove-upstream) need_value "$@"; REMOVE_UPSTREAM="$2"; shift 2 ;;
    --import-from) need_value "$@"; IMPORT_FROM="$2"; shift 2 ;;
    --no-ip-allowlist) OPT_ALLOWLIST="off"; shift ;;
    --ip-allowlist) OPT_ALLOWLIST="on"; shift ;;
    -h|--help) usage 0 ;;
    *) printf 'install: unknown argument %s\n' "$1" >&2; usage 2 ;;
  esac
done

# ---------------------------------------------------------------- checks

[[ "$(uname -s)" == "Darwin" ]] || die "this installs a relay on a Mac; on Linux use deploy/mcp-relay.service"
[[ "$(id -u)" != "0" ]] || die "run this as yourself, not with sudo"
[[ -n "$NAME" ]] || die "pass --instance <name>, for example --instance things (installed here: $(mmr_instances | tr '\n' ' '))"
mmr_valid_name "$NAME" || die "--instance: use a lowercase letter, then a-z, 0-9 or -, 20 characters at most"
mmr_use_instance "$NAME"
mmr_require_checkout install

# Settings from an earlier install of this relay, replaced by any option given.
HOST_ENV="$INSTANCE_DIR/host.env"
RELAY_ENV="$INSTANCE_DIR/relay.env"
# Where they are read from: the checkout the LaunchAgent runs the relay from
# is the one that holds its current settings. When that is not this one, this
# install moves the relay here. The other checkout is only read.
HOST_ENV_IN="$HOST_ENV"
RELAY_ENV_IN="$RELAY_ENV"
COLIMA_PLIST="$HOME/Library/LaunchAgents/$COLIMA_LABEL.plist"
OLD_HERE=""
if [[ -f "$COLIMA_PLIST" ]]; then
  watched="$(sed -n 's|.*<string>\(/[^<]*\)/relay-watchdog\.sh</string>.*|\1|p' "$COLIMA_PLIST" | head -n 1)"
  if [[ -n "$watched" && ! "$watched" -ef "$HERE" && -f "$watched/instances/$NAME/host.env" ]]; then
    OLD_HERE="$watched"
    HOST_ENV_IN="$OLD_HERE/instances/$NAME/host.env"
    RELAY_ENV_IN="$OLD_HERE/instances/$NAME/relay.env"
  fi
fi
# What the container last came up on. Writing host.env below drops DEPLOYED and
# BUILT, so a run that stops early makes the next one build and recreate.
PREV_DEPLOYED="$(mmr_setting "$HOST_ENV_IN" DEPLOYED)"
# The image was built from these (BUILT), and this is the bundle it holds.
PREV_BUILT="$(mmr_setting "$HOST_ENV_IN" BUILT)"
PREV_BUNDLE="$(mmr_setting "$HOST_ENV_IN" BUNDLE)"
# The settings it last ran with (no secrets), in case this version does not answer.
PREV_HOST_ENV="$(cat "$HOST_ENV_IN" 2>/dev/null || true)"
PREV_RELAY_ENV="$(cat "$RELAY_ENV_IN" 2>/dev/null || true)"
PUBLIC_PORT="${OPT_PUBLIC_PORT:-$(mmr_setting "$HOST_ENV_IN" PUBLIC_PORT)}"
AGENT_PORT="${OPT_AGENT_PORT:-$(mmr_setting "$HOST_ENV_IN" AGENT_PORT)}"
FUNNEL_PORT="${OPT_FUNNEL_PORT:-$(mmr_setting "$HOST_ENV_IN" FUNNEL_PORT)}"
FUNNEL_PORT="${FUNNEL_PORT:-443}"
SERVICE_NAME="${OPT_SERVICE_NAME:-$(mmr_setting "$RELAY_ENV_IN" MCP_RELAY_SERVICE_NAME)}"
SERVICE_NAME="${SERVICE_NAME:-$NAME}"
CONSENT_PURPOSE="${OPT_PURPOSE:-$(mmr_setting "$RELAY_ENV_IN" MCP_RELAY_CONSENT_PURPOSE)}"
SCOPE="${OPT_SCOPE:-$(mmr_setting "$RELAY_ENV_IN" MCP_RELAY_SCOPE)}"
SCOPE="${SCOPE:-$NAME}"
START_COMMAND="${OPT_START_COMMAND:-$(mmr_setting "$RELAY_ENV_IN" MCP_RELAY_START_COMMAND)}"
# config.ts parseStartCommand has the same rule; checking it here too keeps a
# relay that is running from being replaced by one that refuses to start.
# Whatever tr leaves before the x is a character it may not have.
[[ ${#OPT_START_COMMAND} -le 200 && "$(printf '%s' "$OPT_START_COMMAND" | LC_ALL=C tr -d 'A-Za-z0-9 ~/._:=@,;&+-'; printf x)" == x ]] \
  || die "--start-command: use letters, digits, spaces and ~ / . _ : = @ , ; & + - only, 200 characters at most; put anything longer in a script"
REDIRECTS="${OPT_REDIRECTS:-$(mmr_setting "$RELAY_ENV_IN" MCP_RELAY_REDIRECT_URIS)}"
if [[ "$OPT_ALLOWLIST" == "off" ]]; then
  ALLOWED_CLIENTS=""
elif [[ "$OPT_ALLOWLIST" == "on" || ! -f "$RELAY_ENV_IN" ]]; then
  ALLOWED_CLIENTS="$ANTHROPIC_CLIENTS"
else
  ALLOWED_CLIENTS="$(mmr_setting "$RELAY_ENV_IN" MCP_RELAY_ALLOWED_CLIENTS)"
fi

# ------------------------------------------------------------ gateway

# A gateway's upstreams, stored as MCP_RELAY_UPSTREAMS; each has its own label
# and purpose settings, named after it (config.ts upstreamSettingName).
valid_upstream() { [[ "$1" =~ ^[a-z][a-z0-9]*(-[a-z0-9]+)*$ && ${#1} -le 20 ]]; }
upstream_var() { printf 'MCP_RELAY_UPSTREAM_%s_%s' "$(printf '%s' "$1" | tr 'a-z-' 'A-Z_')" "$2"; }

UPSTREAMS="$(mmr_setting "$RELAY_ENV_IN" MCP_RELAY_UPSTREAMS)"
WAS_GATEWAY=0
[[ -z "$UPSTREAMS" ]] || WAS_GATEWAY=1
if [[ -n "$IMPORT_FROM" ]]; then
  mmr_valid_name "$IMPORT_FROM" || die "--import-from: \"$IMPORT_FROM\" is not a relay name"
  [[ "$IMPORT_FROM" != "$NAME" ]] || die "--import-from names this relay itself"
  [[ -n "$UPSTREAM" ]] || UPSTREAM="$IMPORT_FROM"
fi
if [[ -n "$UPSTREAM" ]]; then
  valid_upstream "$UPSTREAM" || die "--upstream: use a lowercase letter, then a-z, 0-9 and single hyphens, 20 at most"
  [[ "$UPSTREAM" != "relay" ]] || die "--upstream: relay is the prefix of the relay's own tools; choose another name"
  [[ ",$UPSTREAMS," == *",$UPSTREAM,"* ]] || UPSTREAMS="${UPSTREAMS:+$UPSTREAMS,}$UPSTREAM"
fi
if [[ -n "$REMOVE_UPSTREAM" ]]; then
  valid_upstream "$REMOVE_UPSTREAM" || die "--remove-upstream: \"$REMOVE_UPSTREAM\" is not an upstream name"
  [[ ",$UPSTREAMS," == *",$REMOVE_UPSTREAM,"* ]] || die "--remove-upstream: $REMOVE_UPSTREAM is not one of this relay's upstreams (${UPSTREAMS:-none})"
  [[ "$REMOVE_UPSTREAM" != "$UPSTREAM" ]] || die "--upstream and --remove-upstream name the same upstream"
  UPSTREAMS="$(printf '%s' ",$UPSTREAMS," | sed "s/,$REMOVE_UPSTREAM,/,/; s/^,//; s/,$//")"
  [[ -n "$UPSTREAMS" ]] || die "a gateway keeps at least one upstream; uninstall it instead"
fi
GATEWAY=0
[[ -z "$UPSTREAMS" ]] || GATEWAY=1
if [[ "$GATEWAY" == "1" ]]; then
  [[ -z "$OPT_SCOPE" ]] || die "--scope is for a relay with one agent; a gateway's scopes are its upstreams' names"
  [[ -z "$TOKEN_HASH" || -n "$UPSTREAM" ]] || die "on a gateway, --agent-token-hash needs --upstream NAME: whose token it is"
  [[ -z "$OPT_START_COMMAND" || -n "$UPSTREAM" ]] || die "on a gateway, --start-command needs --upstream NAME: whose agent it starts"
  [[ "$(printf '%s' "$UPSTREAMS" | tr ',' '\n' | grep -c .)" -le 8 ]] || die "a gateway fronts at most 8 upstreams"
  SCOPE=""
  # Each upstream's label, purpose and start command: given now, stored, the old relay's, or a default.
  UP_ENV_LINES=""
  for u in $(printf '%s' "$UPSTREAMS" | tr ',' ' '); do
    label="$(mmr_setting "$RELAY_ENV_IN" "$(upstream_var "$u" LABEL)")"
    purpose="$(mmr_setting "$RELAY_ENV_IN" "$(upstream_var "$u" PURPOSE)")"
    start="$(mmr_setting "$RELAY_ENV_IN" "$(upstream_var "$u" START_COMMAND)")"
    if [[ "$u" == "$UPSTREAM" ]]; then
      if [[ -n "$IMPORT_FROM" ]]; then
        label="${label:-$(mmr_setting "$MMR_INSTANCES/$IMPORT_FROM/relay.env" MCP_RELAY_SERVICE_NAME)}"
        purpose="${purpose:-$(mmr_setting "$MMR_INSTANCES/$IMPORT_FROM/relay.env" MCP_RELAY_CONSENT_PURPOSE)}"
        start="${start:-$(mmr_setting "$MMR_INSTANCES/$IMPORT_FROM/relay.env" MCP_RELAY_START_COMMAND)}"
      elif [[ "$WAS_GATEWAY" == "0" ]]; then
        # This relay's one agent becomes the upstream.
        start="${start:-$(mmr_setting "$RELAY_ENV_IN" MCP_RELAY_START_COMMAND)}"
      fi
      label="${OPT_UP_LABEL:-$label}"
      purpose="${OPT_UP_PURPOSE:-$purpose}"
      start="${OPT_START_COMMAND:-$start}"
    fi
    for v in "$label" "$purpose"; do [[ "$v" != *$'\n'* ]] || die "settings must fit on one line"; done
    [[ -z "$label" ]] || UP_ENV_LINES+="$(upstream_var "$u" LABEL)=$label"$'\n'
    [[ -z "$purpose" ]] || UP_ENV_LINES+="$(upstream_var "$u" PURPOSE)=$purpose"$'\n'
    [[ -z "$start" ]] || UP_ENV_LINES+="$(upstream_var "$u" START_COMMAND)=$start"$'\n'
  done
else
  [[ -z "$OPT_UP_LABEL$OPT_UP_PURPOSE" && "$UPSTREAM_PASSPHRASE" == "0" ]] \
    || die "--upstream-label, --upstream-purpose and --upstream-passphrase need --upstream NAME"
fi

port_ok() { [[ "$1" =~ ^[0-9]+$ ]] && (( $1 >= 1024 && $1 <= 65535 )); }
port_ok "$PUBLIC_PORT" || die "pass --public-port, a free port from 1024 to 65535 (the first install of a relay needs it)"
port_ok "$AGENT_PORT" || die "pass --agent-port, a free port from 1024 to 65535 (the first install of a relay needs it)"
[[ "$PUBLIC_PORT" != "$AGENT_PORT" ]] || die "--public-port and --agent-port must differ"
[[ "$FUNNEL_PORT" =~ ^(443|8443|10000)$ ]] || die "--funnel-port must be 443, 8443 or 10000 (the ports Funnel serves)"
[[ -z "$TOKEN_HASH" || "$TOKEN_HASH" =~ ^[0-9a-f]{64}$ ]] || die "--agent-token-hash must be a 64-character lowercase hex SHA-256"
# Each value goes on one line of relay.env; the relay checks them in full when it starts.
for v in "$SERVICE_NAME" "$CONSENT_PURPOSE" "$SCOPE" "$REDIRECTS"; do
  [[ "$v" != *$'\n'* ]] || die "settings must fit on one line"
done
export MCP_RELAY_PUBLIC_PORT="$PUBLIC_PORT" MCP_RELAY_AGENT_PORT="$AGENT_PORT"

# Two relays from this checkout must not share a port.
# A relay being taken over gives its ports up.
for other in $(mmr_instances); do
  [[ "$other" == "$NAME" || "$other" == "$IMPORT_FROM" ]] && continue
  f="$MMR_INSTANCES/$other/host.env"
  for p in PUBLIC_PORT AGENT_PORT; do
    used="$(mmr_setting "$f" "$p")"
    [[ "$used" != "$PUBLIC_PORT" && "$used" != "$AGENT_PORT" ]] || die "port $used is relay $other's; choose another"
  done
  [[ "$(mmr_setting "$f" FUNNEL_PORT)" != "$FUNNEL_PORT" ]] || die "Funnel port $FUNNEL_PORT is relay $other's; choose another with --funnel-port"
done

mmr_brew_path
# The VM's LaunchAgent gets a fixed PATH that finds colima and limactl.
AGENT_PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

# ------------------------------------------------------- 0. bundle

# The one file the image copies, built here from this checkout's lockfile and
# before anything that runs is touched.
REPO="$(cd "$HERE/../../../.." && pwd)"
RELAY_PKG="$(cd "$HERE/../.." && pwd)"
BUNDLE_FILE="$RELAY_PKG/dist/mcp-relay.mjs"
UNTOUCHED="nothing that runs was touched"

# pnpm writes node_modules/.modules.yaml when it installs.
packages_stale() {
  [[ ! -d "$RELAY_PKG/node_modules" || ! -f "$REPO/node_modules/.modules.yaml" \
    || "$REPO/pnpm-lock.yaml" -nt "$REPO/node_modules/.modules.yaml" ]]
}
in_repo() { (cd "$REPO" && run "$@"); }

[[ "$DRY_RUN" == "1" ]] || command -v pnpm >/dev/null 2>&1 \
  || die "pnpm is not here; install Node 24, run \"corepack enable\", then run this again ($UNTOUCHED)"
if packages_stale; then
  say "installing this checkout's packages"
  in_repo pnpm install --frozen-lockfile \
    || die "could not install the packages ($UNTOUCHED); see the output above, then run: cd $REPO && pnpm install --frozen-lockfile"
fi
say "building the relay from this checkout"
# Gone first, so that an old bundle can never be what the image is built from.
run rm -f "$BUNDLE_FILE"
in_repo pnpm --filter @eido/relay build \
  || die "the relay did not build ($UNTOUCHED); see the output above, then run: cd $REPO && pnpm --filter @eido/relay build"
BUNDLE_HASH=""
BUILT=""
if [[ "$DRY_RUN" != "1" ]]; then
  [[ -s "$BUNDLE_FILE" ]] || die "the build wrote no $BUNDLE_FILE ($UNTOUCHED)"
  BUNDLE_HASH="$(shasum -a 256 <"$BUNDLE_FILE" | cut -d' ' -f1)"
  BUILT="$(cat "$BUNDLE_FILE" "$HERE/Dockerfile" "$COMPOSE_FILE" | shasum -a 256 | cut -d' ' -f1)"
fi

# A failed move leaves the relay installed where it was: the LaunchAgent goes
# back to that checkout, whose files were never changed.
REPOINTED=0
OLD_PLIST=""
restore_old_agent() {
  [[ "$REPOINTED" == "1" ]] || return 0
  REPOINTED=0
  printf '%s\n' "$OLD_PLIST" >"$COLIMA_PLIST"
  if reload_launch_agent "gui/$(id -u)" "$COLIMA_LABEL" "$COLIMA_PLIST"; then
    say "the relay stays installed from $OLD_HERE, as before"
  else
    say "could not load the old LaunchAgent; run $OLD_HERE/install.sh --instance $NAME"
  fi
}

if [[ -n "$OLD_HERE" ]]; then
  say "moving relay $NAME here from $OLD_HERE: its VM, volumes, sign-ins, tokens, ports and Funnel stay"
  say "that checkout is left as it is; running its installer again goes back"
  if [[ "$DRY_RUN" == "1" ]]; then
    printf '+ read the settings in %s/instances/%s\n' "$OLD_HERE" "$NAME" >&2
    printf '+ point LaunchAgent %s at %s/relay-watchdog.sh\n' "$COLIMA_LABEL" "$HERE" >&2
  else
    OLD_PLIST="$(cat "$COLIMA_PLIST")"
    ( umask 077
      mkdir -p "$INSTANCE_DIR"
      # Its counts, such as that Funnel was on.
      [[ ! -f "$OLD_HERE/instances/$NAME/watchdog.state" ]] \
        || cp "$OLD_HERE/instances/$NAME/watchdog.state" "$INSTANCE_DIR/watchdog.state"
      # The relays this one took over, so that none is taken over again.
      for d in "$OLD_HERE/instances"/*/; do
        [[ -f "$d/taken-over-by" && "$(cat "$d/taken-over-by")" == "$NAME" ]] || continue
        mkdir -p "$MMR_INSTANCES/$(basename "$d")"
        for f in host.env relay.env taken-over-by; do
          [[ ! -f "$d/$f" ]] || cp "$d/$f" "$MMR_INSTANCES/$(basename "$d")/$f"
        done
      done )
  fi
fi

# ------------------------------------------------------- 1. Colima VM

need=()
command -v colima >/dev/null 2>&1 || need+=(colima)
command -v docker >/dev/null 2>&1 || need+=(docker)
if ! docker compose version >/dev/null 2>&1 && ! command -v docker-compose >/dev/null 2>&1; then
  need+=(docker-compose)
fi
if [[ ${#need[@]} -gt 0 ]]; then
  command -v brew >/dev/null 2>&1 || die "missing: ${need[*]}. Install Homebrew (https://brew.sh), then run this again"
  printf '\nThe relay runs in a small Linux VM from Colima. Missing: %s\n' "${need[*]}" >&2
  if ask "Install them with Homebrew now (brew install ${need[*]})?"; then
    run brew install "${need[@]}"
  else
    die "install them with: brew install ${need[*]}"
  fi
fi
COLIMA="$(command -v colima || echo colima)"
DOCKER="$(command -v docker || echo docker)"

# Apple silicon on macOS 13 or later uses Apple's own virtualization
# (vz); anything else gets Colima's default.
VM_TYPE=()
macos_major="$(sw_vers -productVersion 2>/dev/null | cut -d. -f1)"
if [[ "$(uname -m)" == "arm64" && "${macos_major:-0}" -ge 13 ]]; then
  VM_TYPE=(--vm-type vz)
fi

# From here on the relay may be down on purpose: tell the watchdog to leave it.
INSTALLING="$INSTANCE_DIR/installing"
if [[ "$DRY_RUN" != "1" ]]; then
  ( umask 077; mkdir -p "$INSTANCE_DIR"; printf '%s\n' "$$" >"$INSTALLING" )
  trap 'status=$?; rm -f "$INSTALLING"; [[ "$status" == "0" ]] || restore_old_agent' EXIT
fi

if "$COLIMA" status "$PROFILE" >/dev/null 2>&1; then
  say "Colima VM $PROFILE is running"
else
  say "starting Colima VM $PROFILE (the first start downloads a Linux image; a few minutes)"
  # --mount none: Colima shares your home folder into the VM, writable, by
  # default. The relay needs none of it, so nothing is shared.
  # --activate=false: leave your current Docker context alone; this script
  # talks to the VM's own socket.
  run "$COLIMA" start "$PROFILE" --cpus "$VM_CPUS" --memory "$VM_MEMORY" \
    --disk "$VM_DISK" ${VM_TYPE[@]+"${VM_TYPE[@]}"} --mount none --activate=false
fi

say "installing the LaunchAgent that keeps the VM running ($COLIMA_LABEL)"
run mkdir -p "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"
colima_xml="$(sed -e "s|@LABEL@|$COLIMA_LABEL|g" -e "s|@WATCHDOG@|$HERE/relay-watchdog.sh|g" \
  -e "s|@PROFILE@|$PROFILE|g" -e "s|@PATH@|$AGENT_PATH|g" -e "s|@LOG@|$COLIMA_LOG|g" -e "s|@HOME@|$HOME|g" \
  "$HERE/colima.plist")"
if [[ "$DRY_RUN" == "1" ]]; then
  printf '+ write %s\n' "$COLIMA_PLIST" >&2
  printf '+ reload LaunchAgent %s from %s\n' "$COLIMA_LABEL" "$COLIMA_PLIST" >&2
else
  printf '%s\n' "$colima_xml" >"$COLIMA_PLIST"
  chmod 644 "$COLIMA_PLIST"
  [[ -z "$OLD_HERE" ]] || REPOINTED=1
  # The agent only watches the VM, so reloading it leaves a running VM alone.
  reload_launch_agent "gui/$(id -u)" "$COLIMA_LABEL" "$COLIMA_PLIST" \
    || die "could not load the LaunchAgent that keeps the VM running"
  up=0
  for _ in $(seq 1 90); do
    if "$COLIMA" status "$PROFILE" >/dev/null 2>&1; then up=1; break; fi
    sleep 2
  done
  [[ "$up" == "1" ]] || die "the $PROFILE VM is not running; see $COLIMA_LOG"
fi

if [[ "$DRY_RUN" == "1" ]] && ! "$COLIMA" status "$PROFILE" >/dev/null 2>&1; then
  DOCKER_HOST="unix://$HOME/.colima/$PROFILE/docker.sock"
else
  DOCKER_HOST="$(mmr_docker_host "$PROFILE")"
fi
[[ "$DOCKER_HOST" == unix://* ]] || die "Colima did not report a Docker socket for $PROFILE; see: $COLIMA status $PROFILE"
export DOCKER_HOST
[[ "$DRY_RUN" == "1" ]] || "$DOCKER" info >/dev/null 2>&1 || die "Docker in the $PROFILE VM did not answer on $DOCKER_HOST"
mmr_compose_cmd

mmr_tailscale
# --public-url wins; then the stored URL, unless --funnel-port changes it.
if [[ -z "$PUBLIC_URL" && -z "$OPT_FUNNEL_PORT" ]]; then
  PUBLIC_URL="$(mmr_setting "$RELAY_ENV_IN" MCP_RELAY_PUBLIC_URL)"
fi
if [[ -z "$PUBLIC_URL" ]]; then
  [[ -n "$TAILSCALE" ]] || die "Tailscale CLI not found; pass --public-url https://<this-mac>.<tailnet>.ts.net"
  # The DNS name is the first "DNSName" after "Self" in tailscale status --json.
  # awk reads to the end: leaving early would kill tailscale with SIGPIPE.
  DNS_NAME="$("$TAILSCALE" status --json \
    | awk '/"Self"[[:space:]]*:/ { self = 1 } self && !done && /"DNSName"/ { sub(/.*"DNSName"[[:space:]]*:[[:space:]]*"/, ""); sub(/".*/, ""); print; done = 1 }')"
  DNS_NAME="${DNS_NAME%.}"
  [[ -n "$DNS_NAME" ]] || die "Tailscale did not report this Mac's DNS name; is MagicDNS on? Or pass --public-url"
  PUBLIC_URL="https://$DNS_NAME"
  [[ "$FUNNEL_PORT" == "443" ]] || PUBLIC_URL="$PUBLIC_URL:$FUNNEL_PORT"
fi
[[ "$PUBLIC_URL" =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?$ ]] \
  || die "public URL must be a bare https origin, like https://your-mac.tailnet.ts.net (got $PUBLIC_URL)"
PUBLIC_HOST="${PUBLIC_URL#https://}"
PUBLIC_HOST="${PUBLIC_HOST%:*}"

if [[ "$GATEWAY" == "1" ]]; then
  say "relay: $NAME, a gateway for $UPSTREAMS (consent page names \"$SERVICE_NAME\")"
else
  say "relay: $NAME (scope $SCOPE, consent page names \"$SERVICE_NAME\")"
fi
say "public URL: $PUBLIC_URL (Funnel port $FUNNEL_PORT to 127.0.0.1:$PUBLIC_PORT; agent port 127.0.0.1:$AGENT_PORT)"
say "container runtime: Colima VM $PROFILE ($DOCKER_HOST)"
if [[ -n "$ALLOWED_CLIENTS" ]]; then
  say "client allowlist: Anthropic's outbound addresses ($ALLOWED_CLIENTS)"
else
  say "client allowlist: off"
fi

# ------------------------------------------------------- 2. image

say "writing $INSTANCE_DIR/"
if [[ "$DRY_RUN" == "1" ]]; then
  printf '+ write %s and %s\n' "$HOST_ENV" "$RELAY_ENV" >&2
else
  (
    umask 077
    mkdir -p "$INSTANCE_DIR"
    {
      printf 'PUBLIC_PORT=%s\nAGENT_PORT=%s\nFUNNEL_PORT=%s\n' "$PUBLIC_PORT" "$AGENT_PORT" "$FUNNEL_PORT"
      # Still true of the running container until a new one answers.
      [[ -z "$PREV_BUNDLE" ]] || printf 'BUNDLE=%s\n' "$PREV_BUNDLE"
    } >"$HOST_ENV.new"
    {
      printf 'MCP_RELAY_PUBLIC_URL=%s\n' "$PUBLIC_URL"
      printf 'MCP_RELAY_ALLOWED_CLIENTS=%s\n' "$ALLOWED_CLIENTS"
      printf 'MCP_RELAY_SERVICE_NAME=%s\n' "$SERVICE_NAME"
      printf 'MCP_RELAY_ON_MAC=1\n'
      if [[ "$GATEWAY" == "1" ]]; then
        printf 'MCP_RELAY_UPSTREAMS=%s\n' "$UPSTREAMS"
        printf '%s' "$UP_ENV_LINES"
      else
        printf 'MCP_RELAY_SCOPE=%s\n' "$SCOPE"
        [[ -z "$START_COMMAND" ]] || printf 'MCP_RELAY_START_COMMAND=%s\n' "$START_COMMAND"
      fi
      [[ -z "$CONSENT_PURPOSE" ]] || printf 'MCP_RELAY_CONSENT_PURPOSE=%s\n' "$CONSENT_PURPOSE"
      [[ -z "$REDIRECTS" ]] || printf 'MCP_RELAY_REDIRECT_URIS=%s\n' "$REDIRECTS"
    } >"$RELAY_ENV.new"
    mv -f "$HOST_ENV.new" "$HOST_ENV"
    mv -f "$RELAY_ENV.new" "$RELAY_ENV"
  )
  chmod 700 "$INSTANCE_DIR"
  chmod 600 "$HOST_ENV" "$RELAY_ENV"
fi

# Keep what the container runs on now, not whatever was built last: an earlier
# run may have built an image and stopped before starting it.
CAN_GO_BACK=0
if [[ "$DRY_RUN" != "1" && -n "$PREV_RELAY_ENV" ]]; then
  running_image="$("$DOCKER" inspect -f '{{.Image}}' "$CONTAINER" 2>/dev/null || true)"
  if [[ -n "$running_image" ]] && "$DOCKER" tag "$running_image" "$PREVIOUS_IMAGE"; then CAN_GO_BACK=1; fi
fi

if [[ "$DRY_RUN" == "1" || "$BUILT" != "$PREV_BUILT" ]] || ! "$DOCKER" image inspect "$IMAGE" >/dev/null 2>&1; then
  say "building the relay image (a minute or two the first time)"
  run "${COMPOSE_CMD[@]}" build
else
  say "the bundle and the image's files are unchanged; keeping the image"
fi

# ------------------------------------------------ 3. token and passphrase

# compose.yaml marks both volumes external, so they must exist before it runs.
run "$DOCKER" volume create "$STATE_VOLUME"
run "$DOCKER" volume create "$CRED_VOLUME"

# One-shot containers read and write the credential volume. They get no
# network, no capabilities and a read-only root, like the relay itself.
oneshot() {
  "$DOCKER" run --rm -i --network none --cap-drop ALL --security-opt no-new-privileges \
    --read-only --user node -v "$CRED_VOLUME:$CRED_DIR" --entrypoint /bin/sh "$IMAGE" -c "$@"
}
have_cred() {
  [[ "$DRY_RUN" == "1" ]] && return 1
  # shellcheck disable=SC2016 # $1 expands in the container's shell
  oneshot 'test -s "'"$CRED_DIR"'/$1"' sh "$1" </dev/null
}
put_cred() { # name; the value comes on stdin
  if [[ "$DRY_RUN" == "1" ]]; then
    printf '+ write %s into volume %s (mode 400)\n' "$1" "$CRED_VOLUME" >&2
    cat >/dev/null
    return
  fi
  # shellcheck disable=SC2016 # $1 and $f expand in the container's shell
  oneshot 'umask 077; f="'"$CRED_DIR"'/$1"; cat >"$f.new" && chmod 400 "$f.new" && mv -f "$f.new" "$f"' sh "$1"
}

read_cred() { # name; prints the stored value
  # shellcheck disable=SC2016 # $1 expands in the container's shell
  oneshot 'cat <"'"$CRED_DIR"'/$1"' sh "$1" </dev/null
}
drop_cred() { # name
  # shellcheck disable=SC2016 # $1 expands in the container's shell
  run "$DOCKER" run --rm --network none --cap-drop ALL --security-opt no-new-privileges --read-only --user node \
    -v "$CRED_VOLUME:$CRED_DIR" --entrypoint /bin/sh "$IMAGE" -c 'rm -f "'"$CRED_DIR"'/$1"' sh "$1"
}

# Hash a passphrase typed here, with the relay's own hasher; prints the hash.
choose_passphrase() { # prompt
  if [[ "$DRY_RUN" == "1" ]]; then
    printf '+ %s run --rm -i --network none %s hash-passphrase (passphrase on stdin)\n' "$DOCKER" "$IMAGE" >&2
    # shellcheck disable=SC2016 # a literal placeholder hash, not an expansion
    printf '%s\n' 'scrypt$32768$8$1$c2FsdA$aGFzaA'
    return
  fi
  # Read here with echo off, then hand it to the relay's own hasher on stdin
  # (never on a command line). A container with a terminal would mix its
  # prompts into the output.
  [[ -t 0 ]] || die "run this in a terminal to choose a passphrase"
  local pass1="" pass2=""
  read -r -s -p "$1: " pass1; printf '\n' >&2
  read -r -s -p "Again: " pass2; printf '\n' >&2
  [[ "$pass1" == "$pass2" ]] || die "the two entries did not match"
  [[ "${#pass1}" -ge 12 ]] || die "use a passphrase of at least 12 characters"
  printf '%s' "$pass1" | "$DOCKER" run --rm -i --network none --cap-drop ALL \
    --security-opt no-new-privileges --read-only --user node "$IMAGE" hash-passphrase
}

# ---- taking over an earlier relay (--import-from)
#
# The old relay's VM, volumes and image stay on this Mac for a rollback; only
# what keeps it running is stopped, and only once everything else is ready,
# so a run that stops early leaves it running. Its volumes are read by a
# one-shot container in its own VM.
IMPORT_TAR=""
IMPORT_STATE=0
OLD_HOST=""
OLD_IMAGE=""
OLD_STOPPED=0
on_exit() {
  local status=$?
  [[ "$DRY_RUN" == "1" ]] || rm -f "$INSTALLING"
  [[ "$status" == "0" ]] || restore_old_agent
  [[ -z "$IMPORT_TAR" ]] || rm -f "$IMPORT_TAR"
  if [[ "$status" != "0" && "$OLD_STOPPED" == "1" ]]; then
    printf '\ninstall: relay %s is stopped and this relay did not take its place; docs/moving-over.md, "Rolling back the gateway", starts it again\n' "$IMPORT_FROM" >&2
  fi
}
trap on_exit EXIT

# Copy the old relay's two volumes into $IMPORT_TAR (owner-only).
read_old_volumes() { # old relay name
  local old="$1"
  if [[ "$DRY_RUN" == "1" ]]; then
    printf '+ read volumes %s-relay-state and %s-relay-credentials in VM %s-relay\n' "$old" "$old" "$old" >&2
    return
  fi
  IMPORT_TAR="$INSTANCE_DIR/import-$old.tar"
  # Older relays wrote these as another user, so the reader runs as root with
  # the one capability that lets it read them; no network, and the volumes
  # are mounted read-only. It is not the relay container (CLAUDE.md rule 5).
  ( umask 077
    DOCKER_HOST="$OLD_HOST" "$DOCKER" run --rm --network none --cap-drop ALL --cap-add DAC_READ_SEARCH \
      --security-opt no-new-privileges --read-only --user 0 \
      -v "$old-relay-state:/s:ro" -v "$old-relay-credentials:/c:ro" \
      --entrypoint /bin/sh "$OLD_IMAGE" -c 'cd / && tar -cf - s c' >"$IMPORT_TAR" ) \
    || die "could not read relay $old's volumes"
  # Listed first, not piped to grep -q: an early exit would fail the pipe.
  local listing
  listing="$(tar -tf "$IMPORT_TAR" 2>/dev/null || true)"
  IMPORT_STATE=0
  if [[ $'\n'"$listing"$'\n' == *$'\n's/relay-state.json$'\n'* ]]; then IMPORT_STATE=1; fi
}

# Find the old relay and take its agent token and passphrase. It keeps running.
import_relay() { # old relay name
  local old="$1" old_profile="$1-relay"
  say "taking over relay $old (it keeps running until this relay is ready; its volumes stay for a rollback)"
  if ! "$COLIMA" status "$old_profile" >/dev/null 2>&1; then
    run "$COLIMA" start "$old_profile" --activate=false
  fi
  if [[ "$DRY_RUN" == "1" ]] && ! "$COLIMA" status "$old_profile" >/dev/null 2>&1; then
    OLD_HOST="unix://$HOME/.colima/$old_profile/docker.sock"
  else
    OLD_HOST="$(mmr_docker_host "$old_profile")"
  fi
  [[ "$OLD_HOST" == unix://* ]] || die "relay $old: no Colima VM $old_profile on this Mac to take over"
  OLD_IMAGE="$(DOCKER_HOST="$OLD_HOST" "$DOCKER" image ls --format '{{.Repository}}:{{.Tag}}' 2>/dev/null \
    | grep -m1 -E '^(mcp-relay|things-relay|eido-relay):local$' || true)"
  [[ -n "$OLD_IMAGE" || "$DRY_RUN" == "1" ]] || die "relay $old: its VM has no relay image to read its volumes with"
  read_old_volumes "$old"
  [[ -n "$IMPORT_TAR" ]] || return 0

  local token pass main=""
  token="$(tar -xOf "$IMPORT_TAR" c/agent-token-hash 2>/dev/null | tr -d '[:space:]' || true)"
  pass="$(tar -xOf "$IMPORT_TAR" c/owner-passphrase-hash 2>/dev/null | tr -d '[:space:]' || true)"
  if [[ -z "$TOKEN_HASH" ]]; then
    [[ "$token" =~ ^[0-9a-f]{64}$ ]] || die "relay $old has no agent token hash to take over; pass --agent-token-hash"
    TOKEN_HASH="$token"
  fi
  if [[ "$pass" == scrypt\$* ]]; then
    if have_cred owner-passphrase-hash; then main="$(read_cred owner-passphrase-hash | tr -d '[:space:]')"; fi
    if [[ -z "$main" ]]; then
      say "taking over $old's passphrase as this relay's"
      printf '%s\n' "$pass" | put_cred owner-passphrase-hash
    elif [[ "$main" == "$pass" ]]; then
      say "$old's passphrase is already this relay's"
    else
      say "keeping $old's passphrase as a second one for upstream $UPSTREAM"
      printf '%s\n' "$pass" | put_cred "owner-passphrase-hash.$UPSTREAM"
    fi
  fi
}

# Stop the old relay for good, just before this one takes its place: its
# LaunchAgent, its container (then a last read of its sign-ins, so none made
# meanwhile is lost), its VM, and, if it differs, its Funnel port.
stop_old_relay() { # old relay name
  local old="$1" ids label old_funnel
  for label in "com.mac-mcp-relay.$old.colima" "com.thingsmcp.colima" "com.eido.assistant-relay.colima"; do
    case "$label" in
      com.thingsmcp.colima) [[ "$old" == "things" ]] || continue ;;
      com.eido.assistant-relay.colima) [[ "$old" == "eido" ]] || continue ;;
    esac
    if launchctl print "gui/$(id -u)/$label" >/dev/null 2>&1; then run launchctl bootout "gui/$(id -u)/$label"; fi
    run rm -f "$HOME/Library/LaunchAgents/$label.plist"
  done
  OLD_STOPPED=1
  ids="$(DOCKER_HOST="$OLD_HOST" "$DOCKER" ps -q --filter "volume=$old-relay-state" 2>/dev/null || true)"
  if [[ -n "$ids" ]]; then
    # shellcheck disable=SC2086 # one id per word
    run env DOCKER_HOST="$OLD_HOST" "$DOCKER" stop $ids >/dev/null
  fi
  [[ -z "$IMPORT_TAR" ]] || read_old_volumes "$old"
  run "$COLIMA" stop "$old-relay"

  old_funnel="$(mmr_setting "$MMR_INSTANCES/$old/host.env" FUNNEL_PORT)"
  if [[ -z "$old_funnel" ]]; then
    case "$old" in things) old_funnel=443 ;; eido) old_funnel=10000 ;; esac
  fi
  if [[ -n "$old_funnel" && "$old_funnel" != "$FUNNEL_PORT" && -n "$TAILSCALE" ]]; then
    printf '\nRelay %s was public on Funnel port %s, which nothing answers now.\n' "$old" "$old_funnel" >&2
    if ask "Turn off Funnel on port $old_funnel?"; then
      run "$TAILSCALE" funnel --https="$old_funnel" off || say "could not turn it off; run: tailscale funnel --https=$old_funnel off"
    fi
  fi
  if [[ -d "$MMR_INSTANCES/$old" && "$DRY_RUN" != "1" ]]; then
    # The scripts here pass over a relay taken over; a rollback deletes this.
    printf '%s\n' "$NAME" >"$MMR_INSTANCES/$old/taken-over-by"
  fi
}

if [[ "$GATEWAY" == "1" ]]; then
  [[ -z "$IMPORT_FROM" ]] || import_relay "$IMPORT_FROM"
  if [[ -n "$TOKEN_HASH" ]]; then
    say "storing upstream $UPSTREAM's agent token hash (the token itself stays with the agent)"
    printf '%s\n' "$TOKEN_HASH" | put_cred "agent-token-hash.$UPSTREAM"
  elif [[ "$WAS_GATEWAY" == "0" && -n "$UPSTREAM" ]] && have_cred agent-token-hash \
    && ! have_cred "agent-token-hash.$UPSTREAM"; then
    # A one-agent relay becoming a gateway: its agent becomes the first upstream.
    say "this relay's agent becomes upstream $UPSTREAM"
    read_cred agent-token-hash | put_cred "agent-token-hash.$UPSTREAM"
  fi
  if [[ -n "$REMOVE_UPSTREAM" ]]; then
    say "taking upstream $REMOVE_UPSTREAM off; grants drop it when the relay restarts"
    drop_cred "agent-token-hash.$REMOVE_UPSTREAM"
    drop_cred "owner-passphrase-hash.$REMOVE_UPSTREAM"
  fi
  if [[ "$DRY_RUN" != "1" ]]; then
    for u in $(printf '%s' "$UPSTREAMS" | tr ',' ' '); do
      have_cred "agent-token-hash.$u" \
        || die "no agent token hash for upstream $u: pass --upstream $u --agent-token-hash <the SHA-256 its agent printed>"
    done
  fi
  if [[ "$UPSTREAM_PASSPHRASE" == "1" ]]; then
    say "choose a second passphrase the consent page asks for before it grants $UPSTREAM"
    UP_HASH="$(choose_passphrase "$UPSTREAM passphrase")"
    [[ "$UP_HASH" == scrypt\$* ]] || die "hash-passphrase did not print a hash"
    printf '%s\n' "$UP_HASH" | put_cred "owner-passphrase-hash.$UPSTREAM"
  fi
elif [[ -n "$TOKEN_HASH" ]]; then
  say "storing the agent token's hash (the token itself stays with the agent)"
  printf '%s\n' "$TOKEN_HASH" | put_cred agent-token-hash
elif have_cred agent-token-hash; then
  say "agent token hash already stored (pass --agent-token-hash to replace it)"
elif [[ "$DRY_RUN" != "1" ]]; then
  die "no agent token hash stored yet: pass --agent-token-hash with the SHA-256 your agent printed"
fi

if [[ "$CHANGE_PASSPHRASE" == "1" ]] || ! have_cred owner-passphrase-hash; then
  say "choose the passphrase you will type when Claude asks to connect to $SERVICE_NAME (12 characters or more)"
  say "use a different one for each relay"
  PASS_HASH="$(choose_passphrase "$NAME relay passphrase")"
  [[ "$PASS_HASH" == scrypt\$* ]] || die "hash-passphrase did not print a hash"
  printf '%s\n' "$PASS_HASH" | put_cred owner-passphrase-hash
else
  say "owner passphrase already set (use --change-passphrase to choose a new one)"
fi

# ------------------------------------------------------- 4. container

if [[ -n "$IMPORT_FROM" ]]; then
  stop_old_relay "$IMPORT_FROM"
  # The old relay's sign-ins come over only into a relay that has none yet,
  # before it starts, so Claude's connector keeps working at the same address.
  if [[ "$IMPORT_STATE" == "1" ]]; then
    state_cmd() {
      "$DOCKER" run --rm -i --network none --cap-drop ALL --security-opt no-new-privileges --read-only --user node \
        -v "$STATE_VOLUME:/var/lib/mcp-relay/state" --entrypoint /bin/sh "$IMAGE" -c "$@"
    }
    if state_cmd 'test -s /var/lib/mcp-relay/state/relay-state.json' </dev/null; then
      say "this relay already has sign-ins, so $IMPORT_FROM's stay behind: connect its clients again here"
    else
      say "taking over $IMPORT_FROM's sign-ins (registered clients and refresh tokens)"
      tar -xOf "$IMPORT_TAR" s/relay-state.json \
        | state_cmd 'umask 077; f=/var/lib/mcp-relay/state/relay-state.json; cat >"$f.new" && mv -f "$f.new" "$f"'
    fi
  fi
fi

# One digest of what the container runs on: the image, its settings and the
# credential files it reads only when it starts.
fingerprint() {
  {
    "$DOCKER" image inspect --format '{{.Id}}' "$IMAGE" \
      && oneshot 'cd "'"$CRED_DIR"'" && sha256sum *' </dev/null \
      && cat "$RELAY_ENV" "$COMPOSE_FILE" \
      && printf '%s %s %s\n' "$PUBLIC_PORT" "$AGENT_PORT" "$BUILT"
  } | shasum -a 256 | cut -d' ' -f1
}

# Whether both ports answer, looking for about 15 seconds.
relay_answers() {
  local public i
  for ((i = 0; i < 15; i++)); do
    # The public port answers 200, or 403 when the allowlist is on (this check
    # does not come from Anthropic). Either way, it is up.
    public="$(curl -s -o /dev/null -m 5 -w '%{http_code}' -H "Host: $PUBLIC_HOST" \
      "http://127.0.0.1:$PUBLIC_PORT/.well-known/oauth-protected-resource/mcp" || true)"
    if mmr_relay_answers && [[ "$public" == "200" || "$public" == "403" ]]; then return 0; fi
    sleep "$CHECK_WAIT_SECS"
  done
  return 1
}

# Start the container (compose up options follow) and see that it answers.
start_relay() {
  run "${COMPOSE_CMD[@]}" up -d "$@" || return 1
  [[ "$DRY_RUN" == "1" ]] && return 0
  say "checking the relay on 127.0.0.1"
  relay_answers
}

# Go back to the image and settings the relay ran with before this run. The
# credential files are not put back: an upstream just taken off has none, so
# after --remove-upstream the new settings stay.
start_previous() {
  say "starting the version that ran before"
  "$DOCKER" tag "$PREVIOUS_IMAGE" "$IMAGE" || return 1
  if [[ -z "$REMOVE_UPSTREAM" ]]; then
    printf '%s\n' "$PREV_HOST_ENV" >"$HOST_ENV" && printf '%s\n' "$PREV_RELAY_ENV" >"$RELAY_ENV" || return 1
    mmr_load_ports || return 1
    PUBLIC_HOST="$(mmr_setting "$RELAY_ENV" MCP_RELAY_PUBLIC_URL)"
    PUBLIC_HOST="${PUBLIC_HOST#https://}"
    PUBLIC_HOST="${PUBLIC_HOST%:*}"
  fi
  start_relay --force-recreate
}

# Recreating the container drops every access token and MCP session.
DEPLOYED=""
if [[ "$DRY_RUN" != "1" ]]; then
  DEPLOYED="$(fingerprint)" || DEPLOYED=""
fi
if [[ -z "$DEPLOYED" || "$DEPLOYED" != "$PREV_DEPLOYED" || -n "$IMPORT_FROM" ]]; then
  say "starting the relay container"
  up=0
  start_relay --force-recreate && up=1
else
  say "nothing the relay runs on changed; leaving a running container as it is"
  CAN_GO_BACK=0
  up=0
  start_relay && up=1
  if [[ "$up" == "0" ]]; then
    say "it does not answer; restarting it"
    start_relay --force-recreate && up=1
  fi
fi

# ------------------------------------------------------------- 5. checks

if [[ "$up" == "0" ]]; then
  # Going back replaces this container and its log, so show why first.
  say "the relay did not answer. The last lines of its log:"
  "$DOCKER" logs --tail 20 "$CONTAINER" 2>&1 | sed 's/^/    /' >&2 || true
  if [[ "$CAN_GO_BACK" == "1" ]] && start_previous; then
    die "the new version did not answer, so this Mac kept the old version, which is running now. The log above says why; running this again tries the new version again"
  fi
  die "the relay did not answer; see its log: $MMR_SCRIPTS/relay-logs.sh --instance $NAME"
fi
# What the relay now runs on. BUNDLE is also what eido compares with the relay
# its own version ships; none of these is a secret.
if [[ "$DRY_RUN" != "1" ]]; then
  ( umask 077
    { grep -v '^BUNDLE=' "$HOST_ENV"
      printf 'BUNDLE=%s\nBUILT=%s\n' "$BUNDLE_HASH" "$BUILT"
      [[ -z "$DEPLOYED" ]] || printf 'DEPLOYED=%s\n' "$DEPLOYED"
    } >"$HOST_ENV.new"
    mv -f "$HOST_ENV.new" "$HOST_ENV" )
fi
REPOINTED=0
# The relay is up, so the watchdog may look after it while the questions below wait.
if [[ "$DRY_RUN" != "1" ]]; then
  rm -f "$INSTALLING"
  # So that the watchdog says it if this Mac's disk is already nearly full.
  : >"$INSTANCE_DIR/disk-room" || true
fi

# Each build leaves the image it replaces behind with no name, and the VM's
# disk is small: a full one stops the relay saving sign-ins (D-024). Compose
# labels what it builds with its project, so this finds this relay's own
# images only; mcp-relay:local and mcp-relay:previous have names and stay.
old_images="$("$DOCKER" image ls --quiet --no-trunc --filter dangling=true \
  --filter "label=com.docker.compose.project=$PROJECT" --filter label=com.docker.compose.service=relay 2>/dev/null || true)"
if [[ -n "$old_images" ]]; then
  say "removing this relay's older images"
  # shellcheck disable=SC2086 # one id per word
  run "$DOCKER" image rm $old_images >/dev/null || say "could not remove them all; the relay itself is fine"
fi

# ------------------------------------------------------ 6. always on

FUNNEL_ON=0
if mmr_funnel_forwards "$PUBLIC_PORT"; then
  FUNNEL_ON=1
  say "Tailscale Funnel already forwards to this relay"
elif [[ -n "$TAILSCALE" ]]; then
  printf '\nTailscale Funnel makes %s reachable from the internet, so Claude can connect.\n' "$PUBLIC_URL" >&2
  printf '%s\n' "TLS ends on this Mac; Tailscale's servers only pass the encrypted traffic along." >&2
  printf '%s\n' "The first time, Tailscale may print a link to approve Funnel for your tailnet; open it, approve, and the command carries on." >&2
  if ask "Turn on Funnel on port $FUNNEL_PORT now?"; then
    run "$TAILSCALE" funnel --bg --https="$FUNNEL_PORT" "$PUBLIC_PORT"
    FUNNEL_ON=1
  fi
fi

ac_sleep="$(pmset -g custom 2>/dev/null | awk '/^AC Power/{ac=1} ac && $1=="sleep"{print $2; exit}' || true)"
if [[ -n "$ac_sleep" && "$ac_sleep" != "0" ]]; then
  printf '\n%s only answers while this Mac is awake. On power, it now sleeps after %s minutes idle.\n' "$SERVICE_NAME" "$ac_sleep" >&2
  printf '%s\n' "Keeping it awake on power lets Claude reach it any time; the screen can still turn off." >&2
  if ask "Keep this Mac awake while it is on power (sudo pmset -c sleep 0)?"; then
    run sudo pmset -c sleep 0
  fi
fi

# ------------------------------------------------------------- summary

printf '\nRelay %s is running in a container on this Mac, reachable on 127.0.0.1 only.\n' "$NAME" >&2
if [[ "$GATEWAY" == "1" ]]; then
  printf 'It fronts %s. Point each agent at http://127.0.0.1:%s with its own agent token.\n' "$UPSTREAMS" "$AGENT_PORT" >&2
  printf '%s\n' "On the sign-in page, tick which of them each connector may use." >&2
else
  printf 'Point the agent at http://127.0.0.1:%s with its agent token.\n' "$AGENT_PORT" >&2
fi
if [[ "$FUNNEL_ON" == "1" ]]; then
  cat >&2 <<EOF

Add a custom connector in Claude with this URL:

  $PUBLIC_URL/mcp

Claude opens a sign-in page on the relay; type this relay's passphrase there.
EOF
else
  cat >&2 <<EOF

Nothing is public yet. When you want Claude to reach it:

  ${TAILSCALE:-tailscale} funnel --bg --https=$FUNNEL_PORT $PUBLIC_PORT

then add a custom connector in Claude with the URL $PUBLIC_URL/mcp
EOF
fi
cat >&2 <<EOF

The VM and the relay start again by themselves at login. The VM is started
again within a minute if it stops, and the relay is restarted if it has not
answered for about three minutes.

Funnel status:            ${TAILSCALE:-tailscale} funnel status
Turn public access off:   ${TAILSCALE:-tailscale} funnel --https=$FUNNEL_PORT off
Is it all running:        $MMR_SCRIPTS/relay-status.sh --instance $NAME
Relay log:                $MMR_SCRIPTS/relay-logs.sh --instance $NAME
Restarts and why:         $COLIMA_LOG
Remove it:                $MMR_SCRIPTS/uninstall.sh --instance $NAME [--purge]
EOF
