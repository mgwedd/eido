#!/bin/bash
# Runs some of the built tests on one simulated iPhone, for .github/workflows/ios.yml.
#   ./scripts/ci-test.sh <name> <device> <minutes> <tests>...
# The minutes count from the start of the first test. Getting there may take 15 minutes more: the first
# launch on a fresh Mac has taken 12.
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
# GitHub cuts a step by ending the step's shell. This script hears nothing of that and runs on, beside the
# steps that follow, whose simulator is not its to shut down.
step=$PPID
step_gone() { ! kill -0 "$step" 2>/dev/null; }
# Starts over with a fresh one, which the next tests need as much as these.
restart() {
  ! step_gone || return 0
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

run= watcher= busy_since= told=0
# Ends a look at a busy app that is still under way.
hush() {
  [ -z "$watcher" ] || kill -KILL -- "-$watcher" 2>/dev/null || true
}
# GitHub ends a step without ending what it started. A second xcodebuild on the same simulator then loses
# its app to the first one, so nothing here outlives this script. Asked nicely, xcodebuild still writes
# down what it has.
stop() {
  hush
  [ -n "$run" ] || return 0
  kill -INT "$run" 2>/dev/null || return 0
  for _ in {1..30}; do
    kill -0 "$run" 2>/dev/null || return 0
    sleep 2
  done
  kill -KILL "$run" 2>/dev/null || true
}
trap 'stop; exit 1' INT TERM

# Where a test that did not end stands. Call it before anything is stopped. Each question has its own time
# and its own bound, and nothing here may keep the script waiting or end it.

# The processes that take part, with what they use of the Mac.
processes() {
  within 20 ps -axo pid=,%cpu=,rss=,state=,time=,comm= >"build/$name.ps.txt" 2>/dev/null
  awk '{ path = $0; sub(/^ *([^ ]+ +)([^ ]+ +)([^ ]+ +)([^ ]+ +)([^ ]+ +)/, "", path); sub(/.*\//, "", path) }
    path ~ /^(Eido|EidoUITests-Runner|testmanagerd|ax[a-z]*d)$|[Aa]ccessibility|^AX/ { print $1, $2 "%", $3 "K", $4, $5, path }' \
    "build/$name.ps.txt" | head -30
}
# Where its stack starts and where it goes deepest, when it is too long to print whole.
ends() {
  cut -c1-240 | awk 'NR <= 60 { print; next } { rest[NR] = $0 }
    END { from = NR - 139; if (from > 61) print "  [...]"; else from = 61; for (i = from; i <= NR; i++) print rest[i] }'
}
# The main thread of one process: from sample, and where that gives nothing from whichever else can. With
# `sample` as the third word nothing else is asked, since lldb holds the process still for as long as it takes.
main_thread() {
  local who=$1 pid=$2 how=${3:-} report="build/$name.$1"
  echo "--- the main thread of $who ($pid)"
  local bound=150
  # While tests run it is in nobody's way to wait longer for it.
  [ -z "$how" ] || bound=300
  within "$bound" sample "$pid" 1 10 -mayDie -file "$report.sample.txt" >/dev/null 2>&1
  if [ -s "$report.sample.txt" ]; then
    awk '/Thread_/ { on = /main-thread/ } /^Total number in stack/ { on = 0 } on' "$report.sample.txt" | ends
    sed -n '/^Sort by top of stack/,/^$/p' "$report.sample.txt" | head -25 | cut -c1-240
    return
  fi
  echo "sample gave nothing"
  [ -z "$how" ] || return 0
  # Only where root is to be had without a password.
  if within 5 sudo -n true 2>/dev/null; then
    within 90 sudo -n spindump "$pid" 1 10 -file "$report.spindump.txt" >/dev/null 2>&1
    if [ -s "$report.spindump.txt" ]; then
      awk '/^ *Thread 0x/ { on = /main-thread/ } /^ *Binary Images/ { on = 0 } on' "$report.spindump.txt" | ends
      return
    fi
    echo "spindump gave nothing"
  fi
  within 90 lldb --batch -p "$pid" -o "bt 60" >"$report.lldb.txt" 2>&1
  head -80 "$report.lldb.txt" | cut -c1-240
}
tell() {
  local app runner busy
  echo "--- processes: pid, cpu, memory, state, cpu time"
  processes
  sleep 3
  echo "--- and 3 seconds later"
  processes
  app=$(pgrep -x Eido | head -1)
  runner=$(pgrep -f 'EidoUITests-Runner\.app/EidoUITests-Runner' | head -1)
  if [ -n "$app" ]; then
    busy=$(ps -o %cpu= -p "$app" | tr -d ' ')
    main_thread Eido "$app"
    # An app that does nothing waits for the tests, or they for something else.
    if [ -n "$runner" ] && awk -v cpu="${busy:-0}" 'BEGIN { exit !(cpu < 1) }'; then main_thread Runner "$runner"; fi
  else
    echo "--- the app is not running"
    if [ -n "$runner" ]; then main_thread Runner "$runner"; fi
  fi
  echo "--- the end of build/$name.log"
  tail -60 "build/$name.log" | cut -c1-400
}

# An app that stays busy while tests run is one they end up waiting for. Its main thread is printed once it
# has been above 80% of a processor for 20 seconds, twice at most. It runs beside the tests and holds nothing up.
busy() {
  local app cpu=
  app=$(pgrep -x Eido | head -1) || true
  [ -z "$app" ] || cpu=$(ps -o %cpu= -p "$app" 2>/dev/null) || true
  if ! awk -v cpu="${cpu:-0}" 'BEGIN { exit !(cpu >= 80) }'; then
    busy_since=
    return 0
  fi
  busy_since=${busy_since:-$SECONDS}
  ((SECONDS - busy_since >= 20 && told < 2)) || return 0
  [ -z "$watcher" ] || ! kill -0 "$watcher" 2>/dev/null || return 0
  told=$((told + 1)) busy_since=
  # A group of its own, so that all of it can be ended at once.
  set -m
  main_thread "BUSY-$told" "$app" sample || true &
  watcher=$!
  set +m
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
  > >(tee "build/$name.log" | grep --line-buffered -E "error:|failed|✘|AUDIT|STUCK|Restarting after|\*\* |Executed|Test (Case|run)") 2>&1 &
run=$!
set +m

started=
while kill -0 "$run" 2>/dev/null; do
  if step_gone; then
    stop
    exit 1
  fi
  if [ -z "$started" ] && grep -qE 'Test Case .* started|Test run started' "build/$name.log" 2>/dev/null; then
    started=$SECONDS
  fi
  late=
  if [ -n "$started" ]; then
    ((SECONDS - started <= minutes * 60)) || late="did not end within $minutes minutes"
  else
    ((SECONDS <= (minutes + 15) * 60)) || late="started no test within $((minutes + 15)) minutes"
  fi
  if [ -n "$late" ]; then
    echo "error: $name $late"
    hush
    tell || true
    stop
    restart
    exit 1
  fi
  busy
  sleep 2
done
# A look at a busy app gets a minute to say what it saw.
for _ in {1..30}; do
  [ -n "$watcher" ] && kill -0 "$watcher" 2>/dev/null || break
  sleep 2
done
hush
if ! wait "$run"; then
  tail -80 "build/$name.log"
  # What crashed, since a report is the only place that says where.
  find ~/Library/Logs/DiagnosticReports -name 'Eido*.ips' -newer build.log -print 2>/dev/null | head -1 | while IFS= read -r report; do
    tail -n +2 "$report" | jq -r '.termination, .asi?, (.threads[] | select(.triggered) | .frames[:25][] | .symbol // empty)' || true
  done
  restart
  exit 1
fi
