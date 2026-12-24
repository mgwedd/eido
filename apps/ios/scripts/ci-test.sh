#!/bin/bash
# Runs some of the built tests on one simulated iPhone, for .github/workflows/ios.yml.
#   ./scripts/ci-test.sh <name> <device> <tests>
set -euo pipefail

name=$1 device=$2 tests=$3
xcrun simctl bootstatus "$device" -b >/dev/null
# The clock and full bars Apple uses in its own pictures.
xcrun simctl status_bar "$device" override --time 9:41 --batteryState charged --batteryLevel 100 \
  --cellularMode active --cellularBars 4 --wifiBars 3
xcodebuild test-without-building \
  -project Eido.xcodeproj -scheme Eido "-only-testing:$tests" \
  -destination "platform=iOS Simulator,name=$device" \
  -derivedDataPath build/derived -resultBundlePath "build/$name.xcresult" CODE_SIGN_IDENTITY=- 2>&1 \
  | tee "build/$name.log" | grep --line-buffered -E "error:|failed|✘|AUDIT|\*\* |Executed|Test (Case|run)" \
  || { tail -80 "build/$name.log"; exit 1; }
