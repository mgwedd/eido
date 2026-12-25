#!/usr/bin/env bash
# Fails while a place that only the owner can fill in is still marked [[OWNER: what goes there]] in what
# Apple or the people who use the app will read. scripts/archive.sh runs it. CI does not.
set -euo pipefail

cd "$(dirname "$0")/../../.."

# "[[OWNER: ...]]" itself is how the listing explains the mark.
left=$(grep -RnoE '\[\[OWNER: [^].][^]]*\]\]' apps/ios/store docs/privacy.md docs/support.md apps/ios/Eido || true)
if [ -n "$left" ]; then
  {
    echo "Fill in these places first. Each says what goes there:"
    echo "$left"
  } >&2
  exit 1
fi
