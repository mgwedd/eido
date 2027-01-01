#!/usr/bin/env bash
# Builds the release archive for TestFlight. The team id comes from
# Config/Local.xcconfig (ignored by git); nothing here carries a team, key or profile. It says what the
# store text still needs from the owner, which TestFlight does not wait for.
#
#   scripts/archive.sh            archive to build/Eido.xcarchive
#   scripts/archive.sh --upload   archive, then send it to App Store Connect
set -euo pipefail

cd "$(dirname "$0")/.."

upload=0
case "${1:-}" in
  "") ;;
  --upload) upload=1 ;;
  *) echo "usage: scripts/archive.sh [--upload]" >&2; exit 2 ;;
esac

scripts/store-ready.sh || echo "TestFlight does not need these. Fill them in before you submit to the App Store." >&2

local_config=Config/Local.xcconfig
if [ ! -f "$local_config" ]; then
  echo "Missing $local_config. Copy Config/Local.xcconfig.example and put your team id in it." >&2
  exit 1
fi
team=$(sed -n 's/^[[:space:]]*DEVELOPMENT_TEAM[[:space:]]*=[[:space:]]*\([A-Z0-9]\{10\}\)[[:space:]]*$/\1/p' "$local_config" | head -n 1)
if [ -z "$team" ] || [ "$team" = "ABCDE12345" ]; then
  echo "Set DEVELOPMENT_TEAM to your 10 character Apple team id in $local_config." >&2
  exit 1
fi

command -v xcodegen >/dev/null || { echo "Install xcodegen first: brew install xcodegen" >&2; exit 1; }

xcodegen
mkdir -p build

xcodebuild archive \
  -project Eido.xcodeproj -scheme Eido -configuration Release \
  -destination 'generic/platform=iOS' \
  -archivePath build/Eido.xcarchive \
  -allowProvisioningUpdates

echo "Archive written to apps/ios/build/Eido.xcarchive"

if [ "$upload" -eq 0 ]; then
  echo "Open it in Xcode (Window > Organizer) and choose Distribute App, or rerun with --upload."
  exit 0
fi

cat > build/ExportOptions.plist <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>method</key><string>app-store-connect</string>
  <key>destination</key><string>upload</string>
  <key>teamID</key><string>${team}</string>
  <key>signingStyle</key><string>automatic</string>
</dict>
</plist>
PLIST

xcodebuild -exportArchive \
  -archivePath build/Eido.xcarchive \
  -exportOptionsPlist build/ExportOptions.plist \
  -exportPath build/export \
  -allowProvisioningUpdates

echo "Uploaded. The build appears in TestFlight after App Store Connect finishes processing it."
