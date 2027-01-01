#!/usr/bin/env bash
# Pick up new code in the relay and the agents behind it, after changes land
# on GitHub. The relay and eido are one checkout: this one. As yourself (not
# with sudo), in it:
#
#   packages/relay/deploy/macos/update.sh        (or: pnpm relay:update)
#
# In order, it
#   1. pulls this checkout and, for a Things upstream, the Things one
#      (git pull --ff-only), and stops before anything restarts if a pull fails;
#   2. updates the relay (install.sh --instance NAME, with the settings,
#      volumes, sign-ins and tokens it already has; it asks nothing), which
#      builds the relay from this checkout first, and restarts it only if its
#      bundle, image files, settings or credentials changed, so a pull with no
#      relay change leaves it and its sessions running;
#   3. updates each upstream's agent it knows:
#        things  <things checkout>/deploy/macos/update-agent.sh
#        eido    pnpm stack:update in this checkout
#   4. runs relay-status.sh, waiting up to a minute for the agents to connect.
#
# Options:
#   --instance NAME   which relay; may be left out when only one is installed
#   --things DIR      the things-mcp-server checkout; default: ../things-mcp-server
#                     (next to this one)
#   --no-pull         use the checkouts as they are
#
# Exits non-zero if any step fails or the status check finds a part down.
# GIT, PNPM, MMR_UPDATE_INSTALL, MMR_UPDATE_STATUS, MMR_STATUS_TRIES and
# MMR_STATUS_WAIT_SECS exist so the tests can use stand-ins.

set -euo pipefail

# Everything runs from main, which bash reads whole before it starts, so a
# pull that changes this file cannot change the commands under a running copy.
main() {
  HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  REPO="$(cd "$HERE/../../../.." && pwd)"
  # shellcheck source=deploy/macos/common.sh
  source "$HERE/common.sh"

  GIT="${GIT:-git}"
  PNPM="${PNPM:-pnpm}"
  INSTALL="${MMR_UPDATE_INSTALL:-$HERE/install.sh}"
  STATUS="${MMR_UPDATE_STATUS:-$HERE/relay-status.sh}"
  STATUS_TRIES="${MMR_STATUS_TRIES:-12}"
  STATUS_WAIT_SECS="${MMR_STATUS_WAIT_SECS:-5}"

  local given="" things_dir="" pull=1 pulled=0
  local -a original=("$@")
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --instance) [[ $# -ge 2 ]] || die "--instance needs a name"; given="$2"; shift 2 ;;
      --things) [[ $# -ge 2 ]] || die "--things needs a directory"; things_dir="$2"; shift 2 ;;
      --eido) die "--eido is gone: eido and the relay are one checkout; run $REPO/packages/relay/deploy/macos/update.sh" ;;
      --no-pull) pull=0; shift ;;
      --pulled) pulled=1; shift ;; # set by the re-run after this checkout was pulled
      -h|--help) awk 'NR > 1 && !/^#/ { exit } NR > 1' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
      *) die "unknown option $1 (see --help)" ;;
    esac
  done

  [[ "$(uname -s)" == "Darwin" ]] || die "macOS only"
  [[ "$(id -u)" != "0" ]] || die "run as yourself, not with sudo"

  mmr_require_checkout update
  local name
  name="$(mmr_pick_instance "$given")" || exit 1
  mmr_use_instance "$name"
  [[ -f "$INSTANCE_DIR/host.env" ]] || die "no relay named $name is installed from this checkout"

  local parent upstreams
  parent="$(dirname "$REPO")"
  things_dir="${things_dir:-$parent/things-mcp-server}"
  upstreams="$(mmr_setting "$INSTANCE_DIR/relay.env" MCP_RELAY_UPSTREAMS | tr ',' ' ')"

  # 1. Pull. This checkout first: when it changed, run the new copy of this
  # script for the rest, so the steps below are the pulled ones.
  if [[ "$pull" == "1" && "$pulled" == "0" ]]; then
    if pull_repo eido "$REPO"; then
      exec bash "$REPO/packages/relay/deploy/macos/update.sh" ${original[@]+"${original[@]}"} --pulled
    fi
  fi
  local u
  if [[ "$pull" == "1" ]]; then
    for u in $upstreams; do
      [[ "$u" != "things" || ! -d "$things_dir" ]] || pull_repo things-mcp-server "$things_dir" || true
    done
  fi

  # 2. The relay. Its stdin is closed, so it asks nothing and keeps settings.
  say "updating relay $name (it restarts only if something changed)"
  "$INSTALL" --instance "$name" </dev/null || die "the relay did not update; see the output above"

  # 3. The agents.
  local failed=0
  for u in $upstreams; do
    case "$u" in
      things)
        if [[ ! -x "$things_dir/deploy/macos/update-agent.sh" ]]; then
          say "things: no update-agent.sh in $things_dir; pass --things DIR"; failed=1
        else
          say "updating the Things agent"
          "$things_dir/deploy/macos/update-agent.sh" || { say "things: the agent did not update"; failed=1; }
        fi ;;
      eido)
        say "updating eido (pnpm stack:update)"
        (cd "$REPO" && "$PNPM" stack:update) || { say "eido: the stack did not update"; failed=1; } ;;
      *) say "$u: update its agent yourself; this script knows things and eido" ;;
    esac
  done

  # 4. Status. The agents reconnect within seconds, so look a few times.
  say "checking the relay"
  local out="" i
  for ((i = 1; i <= STATUS_TRIES; i++)); do
    if out="$("$STATUS" --instance "$name" 2>&1)"; then
      printf '%s\n' "$out"
      [[ "$failed" == "0" ]] || die "the relay is up, but an agent did not update; see above"
      say "updated"
      exit 0
    fi
    [[ "$i" -lt "$STATUS_TRIES" ]] && sleep "$STATUS_WAIT_SECS"
  done
  printf '%s\n' "$out"
  die "the relay status check still finds a part down; see above"
}

die() { printf 'update: %s\n' "$*" >&2; exit 1; }
say() { printf '==> %s\n' "$*" >&2; }

# pull_repo LABEL DIR: fast-forward DIR. True when the commit changed.
pull_repo() {
  local label="$1" dir="$2" before after
  before="$("$GIT" -C "$dir" rev-parse HEAD)" || die "$label: $dir is not a git checkout"
  "$GIT" -C "$dir" pull --ff-only --quiet || die "$label: git pull failed in $dir; nothing was restarted"
  after="$("$GIT" -C "$dir" rev-parse HEAD)"
  if [[ "$before" == "$after" ]]; then
    say "$label: already up to date"
    return 1
  fi
  say "$label: ${before:0:7} -> ${after:0:7}"
  return 0
}

main "$@"
