#!/bin/bash
# Copies the pictures out of every result bundle in build/, for .github/workflows/ios.yml.
set -euo pipefail

mkdir -p build/pictures
for bundle in build/*.xcresult; do
  # Tests that were ended before they were done can leave a bundle nothing can read.
  [ -f "$bundle/Info.plist" ] || continue
  out="build/exported/$(basename "$bundle" .xcresult)"
  xcrun xcresulttool export attachments --path "$bundle" --output-path "$out" || continue
  # Each picture goes by the name its test gave it, not the id the result bundle uses.
  jq -r '.[].attachments[] | select(.exportedFileName | endswith(".png")) | [.exportedFileName, .suggestedHumanReadableName] | @tsv' \
    "$out/manifest.json" | while IFS=$'\t' read -r file name; do
    cp "$out/$file" "build/pictures/${name%%_*}.png"
  done
done
ls build/pictures
