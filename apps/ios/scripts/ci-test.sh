#!/bin/bash
# Runs some of the built tests on one simulated iPhone, for .github/workflows/ios.yml.
#   ./scripts/ci-test.sh <name> <device> <minutes> <tests>...
set -euo pipefail

name=$1 device=$2 minutes=$3
shift 3
only=()
for tests in "$@"; do only+=("-only-testing:$tests"); done

# One simulator at a time: the Macs of GitHub have no room for two.
[[ "$(xcrun simctl list devices booted)" == *" $device ("* ]] || xcrun simctl shutdown all || true
xcrun simctl bootstatus "$device" -b >/dev/null
# The clock and full bars Apple uses in its own pictures.
xcrun simctl status_bar "$device" override --time 9:41 --batteryState charged --batteryLevel 100 \
  --cellularMode active --cellularBars 4 --wifiBars 3
# The tests wait for motion to end, so there is less of it. Nothing depends on it.
xcrun simctl spawn "$device" defaults write com.apple.Accessibility ReduceMotionEnabled -bool true || true

run=
# GitHub ends a step without ending what it started. A second xcodebuild on the same simulator then loses
# its app to the first one, so nothing here outlives this script. Asked nicely, xcodebuild still writes
# down what it has.
stop() {
  [ -n "$run" ] || return 0
  kill -INT "$run" 2>/dev/null || return 0
  for _ in {1..30}; do
    kill -0 "$run" 2>/dev/null || return 0
    sleep 2
  done
  kill -KILL "$run" 2>/dev/null || true
}
trap 'stop; exit 1' INT TERM

# With job control, a command in the background still hears the interrupt.
set -m
xcodebuild test-without-building \
  -project Eido.xcodeproj -scheme Eido "${only[@]}" \
  -destination "platform=iOS Simulator,name=$device" \
  -derivedDataPath build/derived -resultBundlePath "build/$name.xcresult" \
  -parallel-testing-enabled NO -collect-test-diagnostics never \
  -test-timeouts-enabled YES -default-test-execution-time-allowance 2400 -maximum-test-execution-time-allowance 2400 \
  CODE_SIGN_IDENTITY=- \
  > >(tee "build/$name.log" | grep --line-buffered -E "error:|failed|✘|AUDIT|STUCK|Restarting after|\*\* |Executed|Test (Case|run)") 2>&1 &
run=$!
set +m

while kill -0 "$run" 2>/dev/null; do
  if ((SECONDS > minutes * 60)); then
    echo "error: $name did not end within $minutes minutes"
    stop
    exit 1
  fi
  sleep 2
done
if ! wait "$run"; then
  tail -80 "build/$name.log"
  exit 1
fi
