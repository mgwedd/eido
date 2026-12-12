#!/usr/bin/env bash
# Install or update the eido relay on this Mac (#1186, ADR 0018), so Claude can reach eido's gate
# as a custom connector. The relay itself lives in mac-mcp-relay; this script runs that repo's
# installer with eido's settings: instance "eido", Funnel port 10000, local ports 27491 (public)
# and 23927 (agent), OAuth scope "eido".
#
# Before you run it:
#   - the gate is running with EIDO_ASSISTANT_RELAY_URL=http://127.0.0.1:23927 in stack.env, and
#     you have run `pnpm stack:gate assistant-link`, which printed a SHA-256;
#   - you have a mac-mcp-relay checkout that installs relays by name (deploy/macos/install.sh
#     --instance);
#   - Homebrew, and Tailscale with MagicDNS and HTTPS on (mac-mcp-relay's docs/setup.md).
#
# Then, as yourself (not with sudo):
#
#   infra/assistant-relay/install.sh --relay-src ~/src/mac-mcp-relay --agent-token-hash <hash>
#
# Later runs need only --relay-src: the relay keeps its settings and its stored hash. Any other
# option goes to mac-mcp-relay's installer, for example --change-passphrase, --no-ip-allowlist
# or --public-url; `--relay-src <dir> --help` lists them.
#
# If an earlier version of this script installed the relay, this one stops that version's
# LaunchAgent (com.eido.assistant-relay.colima). The VM, volumes, clients, tokens and passphrase
# keep their names (eido-relay, eido-relay-state, eido-relay-credentials), so nothing has to be
# set up again, but that version granted the Things relay's default OAuth scope, so remove and add
# the Claude connector once. infra/assistant-relay/relay.env is no longer read and can be deleted.
#
# Funnel allows ports 443, 8443 and 10000 only. The Things relay has 443 and eido's own tailnet
# web app has 8443 (tailnet only, ADR 0004), so this relay goes public on 10000.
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
run() { if [[ "$DRY_RUN" == "1" ]]; then printf '+ %s\n' "$*" >&2; else "$@"; fi; }
usage() { awk 'NR > 1 && !/^#/ { exit } NR > 1' "$0" | sed 's/^# \{0,1\}//'; exit "${1:-0}"; }

RELAY_SRC=""
PASS=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --relay-src) [[ $# -ge 2 ]] || die "--relay-src needs a path"; RELAY_SRC="$2"; shift 2 ;;
    --instance | --public-port | --agent-port | --funnel-port | --service-name | --scope | --consent-purpose)
      die "$1 is fixed for eido; set EIDO_RELAY_PUBLIC_PORT or EIDO_RELAY_AGENT_PORT to move the local ports" ;;
    -h | --help) [[ -n "$RELAY_SRC" ]] || usage 0; PASS+=("$1"); shift ;;
    *) PASS+=("$1"); shift ;;
  esac
done

[[ -n "$RELAY_SRC" ]] || { printf 'eido-relay install: pass --relay-src <mac-mcp-relay checkout>\n' >&2; usage 2; }
INSTALLER="$RELAY_SRC/deploy/macos/install.sh"
[[ -f "$INSTALLER" && -f "$RELAY_SRC/deploy/macos/common.sh" ]] \
  || die "$RELAY_SRC is not a mac-mcp-relay checkout that installs relays by name (no deploy/macos/install.sh and common.sh); clone https://github.com/mgwedd/mac-mcp-relay"
grep -q -- '--instance' "$INSTALLER" || die "$INSTALLER does not take --instance; pull a newer mac-mcp-relay"
grep -q 'MCP_RELAY_SCOPE' "$RELAY_SRC/src/relay/config.ts" || die "$RELAY_SRC's relay cannot set its own OAuth scope; pull a newer mac-mcp-relay"

for p in "$PUBLIC_PORT" "$AGENT_PORT"; do
  [[ "$p" =~ ^[0-9]+$ ]] && ((p >= 1024 && p <= 65535)) || die "ports must be numbers from 1024 to 65535"
done

# The LaunchAgent an earlier version of this script installed starts the same VM; mac-mcp-relay
# installs its own watchdog for it, so stop the old one first.
if [[ "${PASS[*]:-}" != *--help* && -f "$HOME/Library/LaunchAgents/$OLD_LABEL.plist" ]]; then
  printf '==> removing the earlier LaunchAgent %s\n' "$OLD_LABEL" >&2
  run launchctl bootout "gui/$(id -u)/$OLD_LABEL" 2>/dev/null || true
  run rm -f "$HOME/Library/LaunchAgents/$OLD_LABEL.plist"
fi

exec bash "$INSTALLER" --instance eido \
  --public-port "$PUBLIC_PORT" --agent-port "$AGENT_PORT" --funnel-port "$FUNNEL_PORT" \
  --service-name "$SERVICE_NAME" --scope "$SCOPE" --consent-purpose "$CONSENT_PURPOSE" \
  ${PASS[@]+"${PASS[@]}"}
