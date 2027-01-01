#!/usr/bin/env bash
# Add eido to this Mac's relay gateway (#1186, ADR 0018), so Claude reaches eido's gate through
# the same connector as Things. The gateway is a relay instance (named "mac" unless you say
# otherwise) that fronts several agents: each has its own token, queue and OAuth scope, and
# Claude sees eido's tools as eido__*. This script runs the installer in packages/relay, of this
# checkout, with eido's settings: upstream "eido", its label and what the consent page says it
# may do.
#
# Before you run it:
#   - the gateway is installed: packages/relay/docs/moving-over.md, step 2;
#   - the gate is running with EIDO_ASSISTANT_RELAY_URL set to the gateway's agent port
#     (http://127.0.0.1:23917 for the "mac" gateway on Things' ports) in stack.env.
#
# Then, as yourself (not with sudo):
#
#   infra/assistant-relay/install.sh
#
# If eido had a relay of its own on this Mac (VM eido-relay), the gateway takes it over: it
# stops it and keeps its agent token and passphrase, so the gate needs no new link. Otherwise run
# `pnpm stack:gate assistant-link` first and add --agent-token-hash <the SHA-256 it printed>.
# Later runs need no option. Any other option goes to the relay's installer, for example
# --upstream-passphrase or --change-passphrase; `packages/relay/deploy/macos/install.sh --help`
# lists them.
#
#   --gateway NAME   the gateway instance to join (default: mac)
#   --own-relay      install eido's own relay instead (instance "eido", Funnel port 10000, local
#                    ports 27491 and 23927, OAuth scope "eido"), as before the gateway. This is
#                    the rollback in packages/relay/docs/moving-over.md; point
#                    EIDO_ASSISTANT_RELAY_URL at http://127.0.0.1:23927 again first.
#
# With --own-relay, this stops the LaunchAgent an even earlier version of this script installed
# (com.eido.assistant-relay.colima); a gateway takeover stops it itself.
#
# DRY_RUN=1 prints every command that would change something instead of running it.

set -euo pipefail

PUBLIC_PORT="${EIDO_RELAY_PUBLIC_PORT:-27491}"
AGENT_PORT="${EIDO_RELAY_AGENT_PORT:-23927}"
FUNNEL_PORT=10000
SERVICE_NAME="eido"
SCOPE="eido"
CONSENT_PURPOSE="see what eido shows it and propose changes you approve with your passkey"
OLD_LABEL="com.eido.assistant-relay.colima"

DRY_RUN="${DRY_RUN:-0}"
export DRY_RUN
die() { printf 'eido-relay install: %s\n' "$*" >&2; exit 1; }
say() { printf '==> %s\n' "$*" >&2; }
run() { if [[ "$DRY_RUN" == "1" ]]; then printf '+ %s\n' "$*" >&2; else "$@"; fi; }
usage() { awk 'NR > 1 && !/^#/ { exit } NR > 1' "$0" | sed 's/^# \{0,1\}//'; exit "${1:-0}"; }

RELAY_SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)/packages/relay"
GATEWAY="mac"
OWN_RELAY=0
NEW_GATEWAY=0
PASS=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --relay-src | --relay-src=*)
      die "--relay-src is gone: the relay is in this checkout; run infra/assistant-relay/install.sh without it" ;;
    --gateway) [[ $# -ge 2 ]] || die "--gateway needs a name"; GATEWAY="$2"; shift 2 ;;
    --own-relay) OWN_RELAY=1; shift ;;
    --instance | --scope | --consent-purpose | --upstream | --upstream-label | --upstream-purpose | --import-from | --remove-upstream)
      die "$1 is set by this script; use --gateway NAME to choose the gateway, or uninstall.sh to take eido off" ;;
    --public-port | --agent-port | --funnel-port | --service-name)
      NEW_GATEWAY=1
      [[ $# -ge 2 ]] || die "$1 needs a value"
      PASS+=("$1" "$2"); shift 2 ;;
    -h | --help) usage 0 ;;
    *) PASS+=("$1"); shift ;;
  esac
done

INSTALLER="$RELAY_SRC/deploy/macos/install.sh"
[[ "$GATEWAY" =~ ^[a-z][a-z0-9-]{0,30}$ ]] || die "--gateway: \"$GATEWAY\" is not a relay name"
INSTANCES="${MCP_RELAY_INSTANCES_DIR:-$RELAY_SRC/deploy/macos/instances}"

if [[ "$OWN_RELAY" == "1" ]]; then
  ((NEW_GATEWAY == 0)) || die "--own-relay uses eido's fixed ports; set EIDO_RELAY_PUBLIC_PORT or EIDO_RELAY_AGENT_PORT to move the local ones"
  for p in "$PUBLIC_PORT" "$AGENT_PORT"; do
    [[ "$p" =~ ^[0-9]+$ ]] && ((p >= 1024 && p <= 65535)) || die "ports must be numbers from 1024 to 65535"
  done
  if [[ -f "$INSTANCES/eido/taken-over-by" ]]; then
    say "instance eido was taken over by gateway $(cat "$INSTANCES/eido/taken-over-by"); starting it on its own again"
    run rm -f "$INSTANCES/eido/taken-over-by"
  fi
  # The LaunchAgent an earlier version of this script installed starts the same VM; the relay
  # installs its own watchdog for it, so stop the old one first.
  if [[ -f "$HOME/Library/LaunchAgents/$OLD_LABEL.plist" ]]; then
    say "removing the earlier LaunchAgent $OLD_LABEL"
    run launchctl bootout "gui/$(id -u)/$OLD_LABEL" 2>/dev/null || true
    run rm -f "$HOME/Library/LaunchAgents/$OLD_LABEL.plist"
  fi
  exec bash "$INSTALLER" --instance eido \
    --public-port "$PUBLIC_PORT" --agent-port "$AGENT_PORT" --funnel-port "$FUNNEL_PORT" \
    --service-name "$SERVICE_NAME" --scope "$SCOPE" --consent-purpose "$CONSENT_PURPOSE" \
    ${PASS[@]+"${PASS[@]}"}
fi

[[ "$GATEWAY" != "eido" ]] || die "--gateway eido names eido's own relay; pass --own-relay for that"

GATEWAY_ENV="$INSTANCES/$GATEWAY/relay.env"
if [[ ! -f "$GATEWAY_ENV" && "$NEW_GATEWAY" == "0" ]]; then
  if [[ -f "$HOME/Library/LaunchAgents/com.mac-mcp-relay.$GATEWAY.colima.plist" ]]; then
    die "gateway \"$GATEWAY\" is installed from another checkout. Move it here first: packages/relay/deploy/macos/install.sh --instance $GATEWAY (packages/relay/docs/moving-over.md)"
  fi
  die "there is no gateway \"$GATEWAY\" on this Mac yet. Install it first (packages/relay/docs/moving-over.md, step 2), or pass --public-port, --agent-port and --funnel-port to start a new one with eido alone"
fi

# Take over eido's own relay once: when its VM is still on this Mac, no gateway has taken it,
# and this gateway doesn't front eido yet. The gateway's installer stops it only after
# everything else is ready, and keeps its VM and volumes for a rollback.
IMPORT=()
upstreams="$(sed -n 's/^MCP_RELAY_UPSTREAMS=//p' "$GATEWAY_ENV" 2>/dev/null | tail -n 1 || true)"
if [[ -d "$HOME/.colima/eido-relay" && ! -f "$INSTANCES/eido/taken-over-by" \
  && ",$upstreams," != *",eido,"* ]]; then
  say "taking over eido's own relay (VM eido-relay): its agent token and passphrase move to gateway $GATEWAY"
  IMPORT=(--import-from eido)
fi

exec bash "$INSTALLER" --instance "$GATEWAY" ${IMPORT[@]+"${IMPORT[@]}"} \
  --upstream eido --upstream-label "$SERVICE_NAME" --upstream-purpose "$CONSENT_PURPOSE" \
  ${PASS[@]+"${PASS[@]}"}
