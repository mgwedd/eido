#!/bin/bash
# Runs some of the built tests on one simulated iPhone, for .github/workflows/ios.yml.
#   ./scripts/ci-test.sh <name> <device> <minutes> <tests>...
set -euo pipefail

name=$1 device=$2 minutes=$3
shift 3
only=()
for tests in "$@"; do only+=("-only-testing:$tests"); done

# A simulator that is stuck answers nothing, and would keep whatever asks it waiting for good.
within() {
  local seconds=$1 asked
  shift
  "$@" &
  asked=$!
  for ((; seconds > 0; seconds--)); do
    kill -0 "$asked" 2>/dev/null || { wait "$asked"; return; }
    sleep 1
  done
  kill -KILL "$asked" 2>/dev/null || true
  return 1
}
# Starts over with a fresh one, which the next tests need as much as these.
restart() {
  within 60 xcrun simctl shutdown all || killall -KILL com.apple.CoreSimulator.CoreSimulatorService || true
}

# One simulator at a time: the Macs of GitHub have no room for two.
booted=$(within 60 xcrun simctl list devices booted) || true
[[ "$booted" == *" $device ("* ]] || restart
within 300 xcrun simctl bootstatus "$device" -b >/dev/null || {
  restart
  within 300 xcrun simctl bootstatus "$device" -b >/dev/null
}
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

# Where a test that did not end stands: the main thread of the app, which the log says nothing of, and the
# end of the log. Call it before the app is stopped. Nothing here may keep the script waiting or end it.
tell() {
  local app report="build/$name.sample.txt"
  app=$(pgrep -x Eido | head -1)
  if [ -n "$app" ] && within 60 sample "$app" 5 -file "$report" >/dev/null 2>&1; then
    echo "--- the main thread of the app, over 5 seconds"
    # Where the stack starts and where it goes deepest, when it is too long to print whole.
    awk '/Thread_/ { on = /main-thread/ } /^Total number in stack/ { on = 0 } on' "$report" | cut -c1-240 |
      awk 'NR <= 60 { print; next } { rest[NR] = $0 }
        END { from = NR - 139; if (from > 61) print "  [...]"; else from = 61; for (i = from; i <= NR; i++) print rest[i] }'
    sed -n '/^Sort by top of stack/,/^$/p' "$report" | head -25 | cut -c1-240
  else
    echo "--- no sample of the app: it is not running, or it could not be taken"
  fi
  echo "--- the end of build/$name.log"
  tail -60 "build/$name.log" | cut -c1-400
}

# With job control, a command in the background still hears the interrupt.
set -m
xcodebuild test-without-building \
  -project Eido.xcodeproj -scheme Eido "${only[@]}" \
  -destination "platform=iOS Simulator,name=$device" \
  -derivedDataPath build/derived -resultBundlePath "build/$name.xcresult" \
  -parallel-testing-enabled NO -collect-test-diagnostics never \
  -test-timeouts-enabled YES -default-test-execution-time-allowance 2400 -maximum-test-execution-time-allowance 2400 \
  CODE_SIGN_IDENTITY=- \
  > >(tee "build/$name.log" | grep --line-buffered -E "error:|failed|✘|AUDIT|\*\* |Executed|Test (Case|run)") 2>&1 &
run=$!
set +m

while kill -0 "$run" 2>/dev/null; do
  if ((SECONDS > minutes * 60)); then
    echo "error: $name did not end within $minutes minutes"
    tell || true
    stop
    restart
    exit 1
  fi
  sleep 2
done
if ! wait "$run"; then
  tail -80 "build/$name.log"
  # What crashed, since a report is the only place that says where.
  find ~/Library/Logs/DiagnosticReports -name 'Eido*.ips' -newer build.log -print 2>/dev/null | head -1 | while IFS= read -r report; do
    tail -n +2 "$report" | jq -r '.termination, .asi?, (.threads[] | select(.triggered) | .frames[:25][] | .symbol // empty)' || true
  done
  restart
  exit 1
fi
