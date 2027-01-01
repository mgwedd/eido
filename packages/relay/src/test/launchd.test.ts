/**
 * deploy/macos/launchd.sh: loading a relay's VM LaunchAgent again when an
 * earlier install already loaded it. A stand-in launchctl copies what macOS
 * does: bootout returns at once but the service stays listed for a while,
 * and a bootstrap while it is still listed fails with error 5.
 *
 * Nothing here runs launchd or macOS itself.
 */

import { afterAll as after, describe, it } from "vitest"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const HELPER = resolve("deploy/macos/launchd.sh")

// State lives in files next to the stub: "loaded" holds how many more print
// calls still see the service after a bootout (or "yes" while it is loaded);
// "calls" logs every command.
const STUB = `#!/usr/bin/env bash
dir="$(dirname "$0")"
state="$dir/loaded"
printf '%s\\n' "$*" >>"$dir/calls"
listed() {
  [[ -f "$state" ]] || return 1
  local v; v="$(cat "$state")"
  if [[ "$v" == "yes" ]]; then return 0; fi
  if (( v > 0 )); then echo $((v - 1)) >"$state"; return 0; fi
  rm -f "$state"; return 1
}
case "$1" in
  print) listed && exit 0; echo "Could not find service" >&2; exit 113 ;;
  bootout) [[ -f "$state" ]] || exit 3; echo "\${LINGER:-0}" >"$state"; exit 0 ;;
  bootstrap)
    if [[ -f "$dir/broken" ]] || listed; then
      echo "Bootstrap failed: 5: Input/output error" >&2; exit 5
    fi
    echo yes >"$state"; exit 0 ;;
esac
exit 64
`

interface Run {
  status: number | null
  stderr: string
  calls: string[]
  loaded: boolean
}

function setup(opts: { loaded?: boolean; broken?: boolean }): string {
  const dir = mkdtempSync(join(tmpdir(), "launchd-test-"))
  const stub = join(dir, "launchctl")
  writeFileSync(stub, STUB)
  chmodSync(stub, 0o755)
  if (opts.loaded) writeFileSync(join(dir, "loaded"), "yes\n")
  if (opts.broken) writeFileSync(join(dir, "broken"), "")
  return dir
}

function reload(dir: string, linger: number): Run {
  const script = `source "$1"; reload_launch_agent gui/501 com.example.agent /tmp/com.example.agent.plist`
  const res = spawnSync("bash", ["-s", "--", HELPER], {
    input: script,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      LAUNCHCTL: join(dir, "launchctl"),
      LAUNCHD_WAIT_SECS: "0.01",
      LINGER: String(linger),
    },
  })
  const callsFile = join(dir, "calls")
  const calls = existsSync(callsFile)
    ? readFileSync(callsFile, "utf8").trim().split("\n")
    : []
  return {
    status: res.status,
    stderr: res.stderr,
    calls,
    loaded: existsSync(join(dir, "loaded")),
  }
}

describe("reload_launch_agent", () => {
  const dirs: string[] = []
  after(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true })
  })

  it("loads an agent that is not loaded yet", () => {
    const dir = setup({})
    dirs.push(dir)
    const run = reload(dir, 0)
    assert.equal(run.status, 0, run.stderr)
    assert.ok(run.loaded)
    assert.deepEqual(
      run.calls.filter((c) => !c.startsWith("print")),
      ["bootstrap gui/501 /tmp/com.example.agent.plist"]
    )
  })

  it("replaces a loaded agent even when launchd is slow to let go of it", () => {
    const dir = setup({ loaded: true })
    dirs.push(dir)
    // The old copy stays listed for three more looks after bootout, which is
    // what made the second install fail with error 5.
    const run = reload(dir, 3)
    assert.equal(run.status, 0, run.stderr)
    assert.ok(run.loaded)
    const acts = run.calls.filter((c) => !c.startsWith("print"))
    assert.deepEqual(acts, [
      "bootout gui/501/com.example.agent",
      "bootstrap gui/501 /tmp/com.example.agent.plist",
    ])
  })

  it("gives up with launchctl's error and where to look when the file will not load", () => {
    const dir = setup({ broken: true })
    dirs.push(dir)
    const run = reload(dir, 0)
    assert.notEqual(run.status, 0)
    assert.match(
      run.stderr,
      /could not load com\.example\.agent: Bootstrap failed: 5/
    )
    assert.match(run.stderr, /plutil -lint \/tmp\/com\.example\.agent\.plist/)
    assert.equal(run.calls.filter((c) => c.startsWith("bootstrap")).length, 3)
  })
})
