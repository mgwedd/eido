#!/usr/bin/env bash
# CI's check of the container: build the image from the bundle, start it with
# the shipped compose file and made-up credentials, and see the agent port
# refuse a request with no token. Run "pnpm --filter @eido/relay build" first.
#
# It tags the image the installer uses and removes the volumes it makes, so it
# runs only where CI=true, never on a Mac that has a relay.
set -euo pipefail

[[ "${CI:-}" == "true" ]] || {
  echo "container-check.sh is for CI; on a Mac run deploy/macos/install.sh, which checks the relay it installs" >&2
  exit 2
}

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
work="$(mktemp -d)"
cred_dir=/var/lib/mcp-relay/credentials
token="made-up-agent-token-for-ci"

export MCP_RELAY_INSTANCE=ci-check
export MCP_RELAY_INSTANCES_DIR="$work"
export MCP_RELAY_PUBLIC_PORT=18787
export MCP_RELAY_AGENT_PORT=18788
compose=(docker compose -p "$MCP_RELAY_INSTANCE-relay" -f "$here/macos/compose.yaml")

mkdir -p "$work/$MCP_RELAY_INSTANCE"
echo "MCP_RELAY_PUBLIC_URL=https://relay.example.com" >"$work/$MCP_RELAY_INSTANCE/relay.env"

cleanup() {
  local status=$?
  [[ $status -eq 0 ]] || "${compose[@]}" logs --no-color || true
  "${compose[@]}" down --timeout 5 || true
  docker volume rm -f "$MCP_RELAY_INSTANCE-relay-state" "$MCP_RELAY_INSTANCE-relay-credentials" >/dev/null || true
  rm -rf "$work"
}
trap cleanup EXIT

"${compose[@]}" build
docker volume create "$MCP_RELAY_INSTANCE-relay-state" >/dev/null
docker volume create "$MCP_RELAY_INSTANCE-relay-credentials" >/dev/null

# As install.sh does: one-shot containers, no network, fill the credential volume.
put_cred() { # name; the value comes on stdin
  docker run --rm -i --network none --cap-drop ALL --security-opt no-new-privileges --read-only --user node \
    -v "$MCP_RELAY_INSTANCE-relay-credentials:$cred_dir" --entrypoint /bin/sh mcp-relay:local \
    -c 'umask 077; cat >"$1" && chmod 400 "$1"' sh "$cred_dir/$1"
}
printf 'made-up passphrase for ci' |
  docker run --rm -i --network none --cap-drop ALL --security-opt no-new-privileges --read-only --user node \
    mcp-relay:local hash-passphrase |
  put_cred owner-passphrase-hash
printf '%s' "$token" | sha256sum | cut -d' ' -f1 | put_cred agent-token-hash

"${compose[@]}" up -d

poll() { # curl options
  curl -s -o /dev/null -m 5 -w '%{http_code}' "$@" "http://127.0.0.1:$MCP_RELAY_AGENT_PORT/agent/poll?wait=0" || true
}
code=""
for _ in $(seq 30); do
  code="$(poll)"
  [[ "$code" == "401" ]] && break
  sleep 1
done
[[ "$code" == "401" ]] || {
  echo "the agent port answered \"$code\" to a request with no token, not 401" >&2
  exit 1
}
# The credentials were read: the right token is let in.
code="$(poll -H "Authorization: Bearer $token")"
[[ "$code" == "204" ]] || {
  echo "the agent port answered \"$code\" to the right token, not 204" >&2
  exit 1
}
echo "ok: the relay's container starts, refuses no token and takes the right one"
