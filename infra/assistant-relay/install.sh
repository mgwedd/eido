#!/usr/bin/env bash
# Install the eido relay on this Mac (#1186, ADR 0018): a second copy of the things-mcp-server
# relay, in its own hardened container and its own small Colima VM, so Claude can reach eido's
# gate as a custom connector.
#
# Before you run it:
#   - the gate is running with EIDO_ASSISTANT_RELAY_URL=http://127.0.0.1:23927 in stack.env, and
#     you have run `pnpm stack:gate assistant-link`, which printed a SHA-256;
#   - you have a things-mcp-server checkout whose relay can name its service
#     (THINGS_RELAY_SERVICE_NAME, things-mcp-server PR #19);
#   - Homebrew, Colima, the Docker CLI with Compose, and Tailscale (MagicDNS and HTTPS on).
#
# Then, as yourself (not with sudo):
#
#   infra/assistant-relay/install.sh --relay-src ~/code/things-mcp-server \
#     --agent-token-hash <hash from assistant-link>
#   ... --public-url https://your-mac.tailnet.ts.net:10000
#   ... --change-passphrase    choose a new passphrase
#   ... --no-ip-allowlist      accept any client address
#
# What it does:
#   1. starts a Colima VM just for this relay (profile eido-relay: 1 CPU, 512 MiB, 10 GiB, no
#      folders shared, your Docker context left alone) and a LaunchAgent that starts it at login;
#   2. builds the relay image from your things-mcp-server checkout (no install scripts run);
#   3. stores the agent token's hash, and asks for this relay's own passphrase if none is set;
#      the container mounts both hashes read-only;
#   4. starts the container: non-root, read-only, every capability dropped, ports on 127.0.0.1;
#   5. checks both ports answer, then prints the Funnel command. It does not turn Funnel on.
#
# Funnel allows ports 443, 8443 and 10000 only. The Things relay has 443 and eido's own tailnet
# web app has 8443 (tailnet only, ADR 0004), so this relay goes public on 10000.
#
# DRY_RUN=1 prints every command that would change something instead of running it.

set -euo pipefail

PUBLIC_PORT="${EIDO_RELAY_PUBLIC_PORT:-27491}"
AGENT_PORT="${EIDO_RELAY_AGENT_PORT:-23927}"
export EIDO_RELAY_PUBLIC_PORT="$PUBLIC_PORT" EIDO_RELAY_AGENT_PORT="$AGENT_PORT"
FUNNEL_PORT=10000
IMAGE="eido-relay:local"
CRED_VOLUME="eido-relay-credentials"
CRED_DIR="/var/lib/things-relay/credentials"
COLIMA_PROFILE="eido-relay"
COLIMA_LABEL="com.eido.assistant-relay.colima"
VM_CPUS=1
VM_MEMORY=0.5
VM_DISK=10
# Anthropic's outbound ranges for MCP tool calls, from
# https://platform.claude.com/docs/en/api/ip-addresses
ANTHROPIC_CLIENTS="160.79.104.0/21,153.61.208.0/20"
SERVICE_NAME="eido"
CONSENT_PURPOSE="see what eido shows it and propose changes you approve with your passkey"

DRY_RUN="${DRY_RUN:-0}"
RELAY_SRC=""
TOKEN_HASH=""
PUBLIC_URL=""
CHANGE_PASSPHRASE=0
ALLOWED_CLIENTS="$ANTHROPIC_CLIENTS"

die() { printf 'eido-relay install: %s\n' "$*" >&2; exit 1; }
say() { printf '==> %s\n' "$*" >&2; }
run() {
  if [[ "$DRY_RUN" == "1" ]]; then printf '+ %s\n' "$*" >&2; else "$@"; fi
}
usage() { sed -n '2,34p' "$0" | sed 's/^# \{0,1\}//'; exit "${1:-0}"; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --relay-src) [[ $# -ge 2 ]] || die "--relay-src needs a path"; RELAY_SRC="$2"; shift 2 ;;
    --agent-token-hash) [[ $# -ge 2 ]] || die "--agent-token-hash needs a value"; TOKEN_HASH="$2"; shift 2 ;;
    --public-url) [[ $# -ge 2 ]] || die "--public-url needs a value"; PUBLIC_URL="$2"; shift 2 ;;
    --change-passphrase) CHANGE_PASSPHRASE=1; shift ;;
    --no-ip-allowlist) ALLOWED_CLIENTS=""; shift ;;
    -h|--help) usage 0 ;;
    *) printf 'eido-relay install: unknown argument %s\n' "$1" >&2; usage 2 ;;
  esac
done

[[ "$(uname -s)" == "Darwin" ]] || die "this installs the relay on a Mac"
[[ "$(id -u)" != "0" ]] || die "run this as yourself, not with sudo"
[[ -n "$RELAY_SRC" ]] || die "pass --relay-src <your things-mcp-server checkout>"
RELAY_SRC="$(cd "$RELAY_SRC" && pwd)" || die "--relay-src is not a folder"
[[ -f "$RELAY_SRC/deploy/macos/Dockerfile" ]] || die "$RELAY_SRC has no deploy/macos/Dockerfile; is it things-mcp-server?"
grep -q THINGS_RELAY_SERVICE_NAME "$RELAY_SRC/src/relay/config.ts" 2>/dev/null \
  || die "$RELAY_SRC is too old: update it to a version with THINGS_RELAY_SERVICE_NAME (things-mcp-server PR #19)"
export EIDO_RELAY_SRC="$RELAY_SRC"

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
COMPOSE="$HERE/compose.yaml"

for d in /usr/local/bin /opt/homebrew/bin; do
  if [[ -d "$d" && ":$PATH:" != *":$d:"* ]]; then PATH="$d:$PATH"; fi
done
export PATH
AGENT_PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
NODE="$(command -v node || true)"
[[ -n "$NODE" ]] || die "node not found on PATH"
COLIMA="$(command -v colima || true)"
DOCKER="$(command -v docker || true)"
[[ -n "$COLIMA" && -n "$DOCKER" ]] || die "needs Colima and the Docker CLI: brew install colima docker docker-compose"
if "$DOCKER" compose version >/dev/null 2>&1; then
  COMPOSE_CMD=("$DOCKER" compose)
else
  COMPOSE_CMD=("$(command -v docker-compose || echo docker-compose)")
fi
TAILSCALE="$(command -v tailscale || true)"
if [[ -z "$TAILSCALE" && -x /Applications/Tailscale.app/Contents/MacOS/Tailscale ]]; then
  TAILSCALE=/Applications/Tailscale.app/Contents/MacOS/Tailscale
fi
export TAILSCALE_BE_CLI=1

if [[ -z "$PUBLIC_URL" ]]; then
  [[ -n "$TAILSCALE" ]] || die "Tailscale CLI not found; pass --public-url https://<this-mac>.<tailnet>.ts.net:$FUNNEL_PORT"
  DNS_NAME="$("$TAILSCALE" status --json | "$NODE" -e '
    let s = ""; process.stdin.on("data", (c) => (s += c)).on("end", () => {
      const name = (JSON.parse(s).Self || {}).DNSName || "";
      process.stdout.write(name.replace(/\.$/, ""));
    });')"
  [[ -n "$DNS_NAME" ]] || die "Tailscale did not report this Mac's DNS name; is MagicDNS on? Or pass --public-url"
  PUBLIC_URL="https://$DNS_NAME:$FUNNEL_PORT"
fi
[[ "$PUBLIC_URL" =~ ^https://[A-Za-z0-9.-]+:$FUNNEL_PORT$ ]] \
  || die "public URL must be https://<host>:$FUNNEL_PORT with no path (got $PUBLIC_URL)"
PUBLIC_HOST="${PUBLIC_URL#https://}"
PUBLIC_HOST="${PUBLIC_HOST%:*}"

if [[ -z "$TOKEN_HASH" ]]; then
  say "no --agent-token-hash given; reusing the one already stored, if any"
else
  [[ "$TOKEN_HASH" =~ ^[0-9a-f]{64}$ ]] || die "--agent-token-hash must be the 64-character SHA-256 that assistant-link printed"
fi

say "public URL: $PUBLIC_URL"

# ------------------------------------------------------- 1. Colima VM

VM_TYPE=()
macos_major="$(sw_vers -productVersion 2>/dev/null | cut -d. -f1)"
if [[ "$(uname -m)" == "arm64" && "${macos_major:-0}" -ge 13 ]]; then VM_TYPE=(--vm-type vz); fi

if "$COLIMA" status "$COLIMA_PROFILE" >/dev/null 2>&1; then
  say "Colima VM $COLIMA_PROFILE is running"
else
  say "starting Colima VM $COLIMA_PROFILE (the first start downloads a Linux image)"
  run "$COLIMA" start "$COLIMA_PROFILE" --cpus "$VM_CPUS" --memory "$VM_MEMORY" \
    --disk "$VM_DISK" ${VM_TYPE[@]+"${VM_TYPE[@]}"} --mount none --activate=false
fi
if [[ "$DRY_RUN" == "1" ]] && ! "$COLIMA" status "$COLIMA_PROFILE" >/dev/null 2>&1; then
  DOCKER_HOST="unix://$HOME/.colima/$COLIMA_PROFILE/docker.sock"
else
  DOCKER_HOST="$("$COLIMA" status "$COLIMA_PROFILE" --json | "$NODE" -e '
    let s = ""; process.stdin.on("data", (c) => (s += c)).on("end", () => {
      process.stdout.write(JSON.parse(s).docker_socket || "");
    });')"
fi
[[ "$DOCKER_HOST" == unix://* ]] || die "Colima did not report a Docker socket for $COLIMA_PROFILE"
export DOCKER_HOST

say "installing the LaunchAgent that starts the VM at login"
COLIMA_PLIST="$HOME/Library/LaunchAgents/$COLIMA_LABEL.plist"
colima_xml="$(sed -e "s|@COLIMA@|$COLIMA|g" -e "s|@PATH@|$AGENT_PATH|g" -e "s|@HOME@|$HOME|g" "$HERE/colima.plist")"
if [[ "$DRY_RUN" == "1" ]]; then
  printf '+ write %s\n' "$COLIMA_PLIST" >&2
else
  printf '%s\n' "$colima_xml" >"$COLIMA_PLIST"
  chmod 644 "$COLIMA_PLIST"
fi
if ! launchctl print "gui/$(id -u)/$COLIMA_LABEL" >/dev/null 2>&1; then
  run launchctl bootstrap "gui/$(id -u)" "$COLIMA_PLIST"
fi

# ------------------------------------------------------- 2. image

say "writing $HERE/relay.env"
if [[ "$DRY_RUN" == "1" ]]; then
  printf '+ write %s\n' "$HERE/relay.env" >&2
else
  (
    umask 077
    printf 'THINGS_RELAY_PUBLIC_URL=%s\nTHINGS_RELAY_ALLOWED_CLIENTS=%s\nTHINGS_RELAY_SERVICE_NAME=%s\nTHINGS_RELAY_CONSENT_PURPOSE=%s\n' \
      "$PUBLIC_URL" "$ALLOWED_CLIENTS" "$SERVICE_NAME" "$CONSENT_PURPOSE" >"$HERE/relay.env"
  )
  chmod 600 "$HERE/relay.env"
fi

say "building the relay image from $RELAY_SRC"
run "${COMPOSE_CMD[@]}" -f "$COMPOSE" build

# ------------------------------------------------ 3. token hash and passphrase

run "$DOCKER" volume create "$CRED_VOLUME"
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

if [[ -n "$TOKEN_HASH" ]]; then
  say "storing the gate's agent token hash (the token itself stays in the gate's vault)"
  printf '%s\n' "$TOKEN_HASH" | put_cred agent-token-hash
elif ! have_cred agent-token-hash; then
  die "no agent token hash stored yet: run pnpm stack:gate assistant-link and pass its output as --agent-token-hash"
fi

if [[ "$CHANGE_PASSPHRASE" == "1" ]] || ! have_cred owner-passphrase-hash; then
  say "choose the passphrase you will type when Claude asks to connect to eido (12 characters or more)"
  say "use a different one from the Things relay's"
  if [[ "$DRY_RUN" == "1" ]]; then
    printf '+ %s run --rm -i --network none %s hash-passphrase (passphrase on stdin)\n' "$DOCKER" "$IMAGE" >&2
    # shellcheck disable=SC2016 # a literal placeholder hash
    PASS_HASH='scrypt$32768$8$1$c2FsdA$aGFzaA'
  else
    # Read here with echo off, then hand it to the relay's own hasher on stdin (never on a
    # command line). A container with a terminal would mix its prompts into the output.
    [[ -t 0 ]] || die "run this in a terminal to choose the passphrase"
    pass1="" pass2=""
    read -r -s -p "eido relay passphrase: " pass1; printf '\n' >&2
    read -r -s -p "Again: " pass2; printf '\n' >&2
    [[ "$pass1" == "$pass2" ]] || die "the two entries did not match"
    [[ "${#pass1}" -ge 12 ]] || die "use a passphrase of at least 12 characters"
    PASS_HASH="$(printf '%s' "$pass1" | "$DOCKER" run --rm -i --network none --cap-drop ALL \
      --security-opt no-new-privileges --read-only --user node "$IMAGE" hash-passphrase)"
    unset pass1 pass2
  fi
  [[ "$PASS_HASH" == scrypt\$* ]] || die "hash-passphrase did not print a hash"
  printf '%s\n' "$PASS_HASH" | put_cred owner-passphrase-hash
else
  say "passphrase already set (use --change-passphrase to choose a new one)"
fi

# ------------------------------------------------------- 4. container

say "starting the relay container"
run "${COMPOSE_CMD[@]}" -f "$COMPOSE" up -d --force-recreate

# ------------------------------------------------------- 5. checks

if [[ "$DRY_RUN" != "1" ]]; then
  say "checking the relay on 127.0.0.1"
  ok=0
  for _ in $(seq 1 15); do
    agent="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$AGENT_PORT/agent/poll?wait=0" || true)"
    public="$(curl -s -o /dev/null -w '%{http_code}' -H "Host: $PUBLIC_HOST" \
      "http://127.0.0.1:$PUBLIC_PORT/.well-known/oauth-protected-resource/mcp" || true)"
    if [[ "$agent" == "401" && ( "$public" == "200" || "$public" == "403" ) ]]; then ok=1; break; fi
    sleep 1
  done
  [[ "$ok" == "1" ]] || die "the relay did not answer; see: DOCKER_HOST=$DOCKER_HOST docker compose -f $COMPOSE logs"
fi

cat >&2 <<SUMMARY

The eido relay is running on this Mac, on 127.0.0.1 only. Nothing is public yet.
Within a minute the gate's log should show assistant.connected.

When you want Claude to reach it:

  ${TAILSCALE:-tailscale} funnel --bg --https=$FUNNEL_PORT $PUBLIC_PORT

then add a custom connector in Claude with the URL $PUBLIC_URL/mcp
and sign in with this relay's passphrase.

Funnel status:            ${TAILSCALE:-tailscale} funnel status
Turn public access off:   ${TAILSCALE:-tailscale} funnel --https=$FUNNEL_PORT off
Remove it:                infra/assistant-relay/uninstall.sh [--purge]
SUMMARY
