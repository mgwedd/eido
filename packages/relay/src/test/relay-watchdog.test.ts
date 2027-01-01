/**
 * deploy/macos/relay-watchdog.sh and the LaunchAgent that runs it: the relay's
 * Colima VM is started again when it stops, a relay that stops answering is
 * restarted, only the profile it is given is ever touched, and the reason is
 * kept in the log.
 *
 * Stand-ins for colima, docker and curl record their calls; nothing here runs
 * Colima, Docker or launchd.
 */

import { afterAll as after, describe, it } from "vitest"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const WATCHDOG = resolve("deploy/macos/relay-watchdog.sh")
const PLIST = resolve("deploy/macos/colima.plist")

// "running" in the stub's folder makes status succeed; "fail" makes start fail.
const STUB = `#!/usr/bin/env bash
dir="$(dirname "$0")"
printf '%s\\n' "$*" >>"$dir/calls"
case "$1" in
  status)
    [[ -f "$dir/running" ]] || exit 1
    [[ "\${3:-}" == "--json" ]] && printf '{"docker_socket": "unix://%s/docker.sock"}\\n' "$dir"
    exit 0 ;;
  start)
    [[ -f "$dir/start-hangs" ]] && exec sleep 60
    [[ -f "$dir/fail" ]] && { echo "boom" >&2; exit 7; }
    # Colima's own answer when a VM runs that it cannot look into.
    [[ -f "$dir/blind" ]] && { echo "already running, ignoring" >&2; exit 0; }
    [[ -f "$dir/vm-fixes" ]] && touch "$dir/answers"
    touch "$dir/running"; exit 0 ;;
  stop)
    [[ -f "$dir/stop-fixes" ]] && rm -f "$dir/fail" "$dir/blind" "$dir/start-hangs" && touch "$dir/answers"
    rm -f "$dir/running"; exit 0 ;;
esac
exit 64
`

// "answers" in the stub's folder makes the relay answer; "container-fixes"
// and "vm-fixes" say which restart makes it answer again.
const DOCKER_STUB = `#!/usr/bin/env bash
dir="$(dirname "$0")"
printf 'docker [%s] %s\\n' "\${DOCKER_HOST#unix://$dir/}" "$*" >>"$dir/calls"
[[ -f "$dir/docker-hangs" ]] && exec sleep 60
case "$1" in
  logs) echo "mcp-relay: last words" ;;
  restart) [[ -f "$dir/container-fixes" ]] && touch "$dir/answers" ;;
esac
exit 0
`
const CURL_STUB = `#!/usr/bin/env bash
dir="$(dirname "$0")"
printf '%s\\n' "$*" >>"$dir/curls"
[[ -f "$dir/answers" ]] || { printf 000; exit 7; }
case "$*" in
  *"/agent/poll"*) printf 401 ;;
  *) [[ -f "$dir/public-dead" ]] && { printf 000; exit 56; }; printf 403 ;;
esac
`
// "tailscale" in the stub's folder holds the state it reports (Running when
// there is no such file, not running at all when it is empty); "funnel-off"
// takes the forward away, "funnel-fails" makes the question fail and
// "ts-hangs" leaves every question without an answer.
const TAILSCALE_STUB = `#!/usr/bin/env bash
dir="$(dirname "$0")"
[[ -f "$dir/ts-hangs" ]] && exec sleep 60
[[ "$1" == "funnel" && -f "$dir/funnel-fails" ]] && { echo "error getting serve config" >&2; exit 1; }
state=Running; [[ -f "$dir/ts-state" ]] && state="$(cat "$dir/ts-state")"
[[ -n "$state" ]] || { echo "failed to connect to local Tailscale service" >&2; exit 1; }
case "$1" in
  status) printf '{\n  "Version": "1.90.1",\n  "BackendState": "%s",\n  "AuthURL": ""\n}\n' "$state" ;;
  funnel) if [[ -f "$dir/funnel-off" ]]; then echo "No serve config"; else printf 'https://mac.example.ts.net (Funnel on)\n|-- / proxy http://127.0.0.1:27481\n'; fi ;;
esac
`
const OSASCRIPT_STUB = `#!/usr/bin/env bash
printf '%s\n' "\${@: -1}" >>"$(dirname "$0")/shown"
printf '%s\n' "\${@: -2:1}" >>"$(dirname "$0")/titles"
`
// macOS's df -Pk, with "room" holding the KiB left (plenty when there is no
// such file). "map auto_home" is a name df really prints, with a space in it.
const DF_STUB = `#!/usr/bin/env bash
dir="$(dirname "$0")"
room=90000000; [[ -f "$dir/room" ]] && room="$(cat "$dir/room")"
printf 'Filesystem     1024-blocks      Used Available Capacity  Mounted on\nmap disk3s5      482797652 380000000 %s    81%%    /System/Volumes/Data\n' "$room"
`

interface Setup {
  dir: string
  colimaHome: string
  profileArg?: string
}

function setup(opts: {
  running?: boolean
  profile?: boolean
  fail?: boolean
  limaLog?: string
  serial?: string
}): Setup {
  const dir = mkdtempSync(join(tmpdir(), "watchdog-test-"))
  writeFileSync(join(dir, "colima"), STUB)
  writeFileSync(join(dir, "docker"), DOCKER_STUB)
  writeFileSync(join(dir, "curl"), CURL_STUB)
  writeFileSync(join(dir, "tailscale"), TAILSCALE_STUB)
  writeFileSync(join(dir, "osascript"), OSASCRIPT_STUB)
  writeFileSync(join(dir, "df"), DF_STUB)
  for (const name of [
    "colima",
    "docker",
    "curl",
    "tailscale",
    "osascript",
    "df",
  ])
    chmodSync(join(dir, name), 0o755)
  const colimaHome = join(dir, "colima-home")
  if (opts.profile !== false) {
    mkdirSync(join(colimaHome, "things-relay"), { recursive: true })
    writeFileSync(join(colimaHome, "things-relay", "colima.yaml"), "cpu: 1\n")
  }
  if (opts.limaLog) {
    mkdirSync(join(colimaHome, "_lima", "colima-things-relay"), {
      recursive: true,
    })
    writeFileSync(
      join(colimaHome, "_lima", "colima-things-relay", "ha.stderr.log"),
      opts.limaLog
    )
  }
  if (opts.serial) {
    mkdirSync(join(colimaHome, "_lima", "colima-things-relay"), {
      recursive: true,
    })
    writeFileSync(
      join(colimaHome, "_lima", "colima-things-relay", "serialv.log"),
      opts.serial
    )
  }
  if (opts.running) writeFileSync(join(dir, "running"), "")
  if (opts.fail) writeFileSync(join(dir, "fail"), "")
  return { dir, colimaHome }
}

function run(s: Setup): {
  status: number | null
  out: string
  calls: string[]
} {
  const res = spawnSync("bash", [WATCHDOG, s.profileArg ?? "things-relay"], {
    encoding: "utf8",
    env: {
      PATH: `${s.dir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
      HOME: s.dir,
      COLIMA: join(s.dir, "colima"),
      COLIMA_HOME: s.colimaHome,
      MCP_RELAY_INSTANCES_DIR: join(s.dir, "instances"),
      MMR_WATCHDOG_WAIT_SECS: "0",
      ...(["docker-hangs", "start-hangs", "ts-hangs"].some((f) =>
        existsSync(join(s.dir, f))
      )
        ? { MMR_WATCHDOG_MAX_SECS: "1" }
        : {}),
    },
  })
  const callsFile = join(s.dir, "calls")
  const calls = existsSync(callsFile)
    ? readFileSync(callsFile, "utf8").trim().split("\n")
    : []
  rmSync(callsFile, { force: true })
  return { status: res.status, out: res.stdout + res.stderr, calls }
}

describe("relay-watchdog.sh", () => {
  const dirs: string[] = []
  after(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true })
  })

  it("does nothing and says nothing while the VM runs", () => {
    const s = setup({ running: true })
    dirs.push(s.dir)
    const r = run(s)
    assert.equal(r.status, 0)
    assert.equal(r.out, "")
    assert.deepEqual(r.calls, ["status things-relay"])
  })

  it("starts the stopped VM, and logs when and why", () => {
    const s = setup({
      limaLog: '{"level":"error","msg":"vz: guest stopped"}\n',
      serial: "[ 812.4] Out of memory: Killed process 913 (node)\n",
    })
    dirs.push(s.dir)
    const r = run(s)
    assert.equal(r.status, 0, r.out)
    assert.deepEqual(r.calls, [
      "status things-relay",
      "start things-relay --activate=false",
    ])
    assert.match(
      r.out,
      /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d [+-]\d{4} relay VM things-relay is not running; starting it$/m
    )
    assert.match(r.out, /    \{"level":"error","msg":"vz: guest stopped"\}/)
    assert.match(
      r.out,
      /serialv\.log:\n    \[ 812\.4\] Out of memory: Killed process 913 \(node\)/
    )
    assert.match(r.out, /relay VM things-relay started/)
  })

  it("never creates a VM that the installer did not", () => {
    const s = setup({ profile: false })
    dirs.push(s.dir)
    const r = run(s)
    assert.equal(r.status, 0)
    assert.deepEqual(r.calls, ["status things-relay"])
    assert.match(r.out, /does not exist; run deploy\/macos\/install\.sh/)
  })

  it("refuses a profile that is not a relay's, and starts nothing", () => {
    for (const profile of [
      "",
      "default",
      "things",
      "Things-relay",
      "x;rm -rf ~-relay",
    ]) {
      const s = setup({})
      dirs.push(s.dir)
      const r = run({ ...s, profileArg: profile })
      assert.equal(r.status, 2, profile)
      assert.deepEqual(r.calls, [], profile)
      assert.match(r.out, /pass the relay VM profile/)
    }
  })

  it("watches only the relay it is given", () => {
    const s = setup({})
    dirs.push(s.dir)
    mkdirSync(join(s.colimaHome, "eido-relay"), { recursive: true })
    writeFileSync(join(s.colimaHome, "eido-relay", "colima.yaml"), "cpu: 1\n")
    const r = run({ ...s, profileArg: "eido-relay" })
    assert.equal(r.status, 0)
    assert.deepEqual(r.calls, [
      "status eido-relay",
      "start eido-relay --activate=false",
    ])
  })

  it("reports a failed start with colima's exit code, and tries again in a minute", () => {
    const s = setup({ fail: true })
    dirs.push(s.dir)
    const r = run(s)
    assert.equal(r.status, 7)
    assert.match(
      r.out,
      /could not start relay VM things-relay \(colima exited 7\)$/m
    )
    assert.match(r.out, /trying again in a minute$/m)
  })
})

describe("relay-watchdog.sh, a relay that does not answer while its VM runs", () => {
  const dirs: string[] = []
  after(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true })
  })

  /** An installed relay with its VM up, and the files that steer the stand-ins. */
  function installed(...files: string[]) {
    const s = setup({ running: true })
    dirs.push(s.dir)
    const instance = join(s.dir, "instances", "things")
    mkdirSync(instance, { recursive: true })
    writeFileSync(
      join(instance, "host.env"),
      "PUBLIC_PORT=27481\nAGENT_PORT=23917\n"
    )
    for (const f of files) writeFileSync(join(s.dir, f), "")
    const stateFile = join(instance, "watchdog.state")
    /** Make the watchdog believe its last check and recovery were this long ago. */
    const age = (seconds: number) => {
      const state = readFileSync(stateFile, "utf8").replace(
        /^(CHECKED|RECOVERED|TUNNEL_AT)=(\d+)$/gm,
        (_, k: string, v: string) => `${k}=${Math.max(0, Number(v) - seconds)}`
      )
      writeFileSync(stateFile, state)
    }
    const file = (name: string, text = "") =>
      writeFileSync(join(s.dir, name), text)
    const gone = (name: string) => rmSync(join(s.dir, name), { force: true })
    /** The notifications put on the Mac's screen so far. */
    const lines = (name: string) =>
      existsSync(join(s.dir, name))
        ? readFileSync(join(s.dir, name), "utf8").trim().split("\n")
        : []
    const shown = () => lines("shown")
    const titles = () => lines("titles")
    return {
      s,
      instance,
      stateFile,
      age,
      file,
      gone,
      shown,
      titles,
      again: () => run(s),
    }
  }
  const RESTART = "docker [docker.sock] restart things-relay-relay-1"
  const acted = (calls: string[]) =>
    calls.filter((c) => /restart|^stop|^start/.test(c))

  it("asks on loopback with no token, and does and writes nothing while it answers", () => {
    const r = installed("answers")
    const first = r.again()
    assert.equal(first.status, 0)
    assert.equal(first.out, "")
    assert.deepEqual(first.calls, ["status things-relay"])
    const asked = readFileSync(join(r.s.dir, "curls"), "utf8")
    assert.match(asked, /http:\/\/127\.0\.0\.1:23917\/agent\/poll\?wait=0/)
    assert.doesNotMatch(asked, /uthorization/)
    // The port Funnel forwards to has its own port forward, so it is asked too.
    assert.match(asked, /http:\/\/127\.0\.0\.1:27481\/consent$/m)
    assert.equal(existsSync(join(r.s.dir, "shown")), false)
  })

  it("restarts the container after three failed checks in a row, and says why it acted", () => {
    const r = installed("container-fixes")
    for (let i = 0; i < 2; i++) {
      const early = r.again()
      assert.equal(early.out, "", `check ${i + 1}`)
      assert.deepEqual(acted(early.calls), [])
    }
    const third = r.again()
    assert.equal(third.status, 0, third.out)
    assert.deepEqual(acted(third.calls), [RESTART])
    assert.match(
      third.out,
      /relay things has not answered on 127\.0\.0\.1:23917 and :27481 in 3 checks; restarting its container$/m
    )
    assert.match(third.out, /^    mcp-relay: last words$/m)
    assert.match(
      third.out,
      /relay things answers again after a container restart$/m
    )
  })

  it("restarts the VM when the container restart did not help", () => {
    const r = installed("vm-fixes")
    r.again()
    r.again()
    const third = r.again()
    assert.equal(third.status, 0, third.out)
    assert.deepEqual(acted(third.calls), [
      RESTART,
      "stop things-relay",
      "start things-relay --activate=false",
    ])
    assert.match(third.out, /still does not answer; restarting its VM$/m)
    assert.match(third.out, /answers again after a VM restart$/m)
  })

  it(
    "gives up on a Docker that hangs, and restarts the VM",
    { timeout: 30_000 },
    () => {
      const r = installed("docker-hangs", "vm-fixes")
      r.again()
      r.again()
      const third = r.again()
      assert.equal(third.status, 0, third.out)
      assert.match(third.out, /Docker could not restart things-relay-relay-1$/m)
      assert.match(third.out, /answers again after a VM restart$/m)
    }
  )

  it("acts at most once in 15 minutes, and quietly counts meanwhile", () => {
    const r = installed()
    r.again()
    r.again()
    const third = r.again()
    assert.equal(third.status, 1)
    assert.match(
      third.out,
      /trying again in 15 minutes\. See: deploy\/macos\/relay-status\.sh --instance things$/m
    )
    r.age(60)
    const soon = r.again()
    assert.equal(soon.out, "")
    assert.deepEqual(acted(soon.calls), [])
    // Fifteen minutes on, with a check every minute since.
    r.age(900)
    writeFileSync(
      r.stateFile,
      readFileSync(r.stateFile, "utf8").replace(
        /^CHECKED=.*$/m,
        `CHECKED=${Math.floor(Date.now() / 1000) - 60}`
      )
    )
    assert.equal(acted(r.again().calls)[0], RESTART)
  })

  it("does not add failed checks from before a sleep to the first one after it", () => {
    const r = installed()
    r.again()
    r.again()
    r.age(3600)
    const woken = r.again()
    assert.deepEqual(acted(woken.calls), [])
    assert.match(readFileSync(r.stateFile, "utf8"), /^FAILS=1$/m)
  })

  it("starts counting afresh once the relay has answered", () => {
    const r = installed()
    r.again()
    r.again()
    writeFileSync(join(r.s.dir, "answers"), "")
    assert.equal(r.again().out, "")
    rmSync(join(r.s.dir, "answers"))
    assert.deepEqual(acted(r.again().calls), [])
  })

  it("restarts a relay whose agent port answers when the port Funnel forwards to is dead", () => {
    const r = installed("answers", "public-dead")
    r.again()
    r.again()
    const third = r.again()
    assert.deepEqual(acted(third.calls).slice(0, 2), [
      RESTART,
      "stop things-relay",
    ])
  })

  it("forces a VM to stop that two starts did not bring back, then tries once in 15 minutes", () => {
    const r = installed("fail")
    r.gone("running")
    const start = "start things-relay --activate=false"
    const force = "stop things-relay --force"
    for (let i = 0; i < 2; i++) {
      const early = r.again()
      assert.equal(early.status, 7)
      assert.deepEqual(acted(early.calls), [start], `start ${i + 1}`)
    }
    assert.deepEqual(r.shown(), [])
    const third = r.again()
    assert.deepEqual(acted(third.calls), [force, start])
    assert.match(
      third.out,
      /did not bring the relay back 2 times; forcing what is left of it to stop first$/m
    )
    assert.match(third.out, /trying again in 15 minutes/)
    assert.match(
      r.shown().join("\n"),
      /^The things relay does not come back by itself\. .*relay-status\.sh --instance things$/
    )
    const quiet = r.again()
    assert.deepEqual([quiet.out, acted(quiet.calls)], ["", []])
    // Still down later: it tries, but does not show the notification again.
    r.age(900)
    assert.deepEqual(acted(r.again().calls), [force, start])
    assert.equal(r.shown().length, 1)
    r.age(900)
    r.file("stop-fixes")
    assert.match(r.again().out, /relay VM things-relay started$/m)
    assert.match(readFileSync(r.stateFile, "utf8"), /^STARTS=0$/m)
  })

  it("does not take a start that did nothing for a relay that is back", () => {
    // After a sleep colima can fail to look into a VM that runs: it calls it
    // stopped, and start then says "already running" and does nothing.
    const r = installed("blind", "stop-fixes")
    r.gone("running")
    for (let i = 0; i < 2; i++)
      assert.match(
        r.again().out,
        /started, but the relay in it does not answer yet$/m
      )
    const third = r.again()
    assert.equal(third.status, 0, third.out)
    assert.deepEqual(acted(third.calls), [
      "stop things-relay --force",
      "start things-relay --activate=false",
    ])
    assert.match(third.out, /relay VM things-relay started$/m)
  })

  it("starts nothing while the relay answers, whatever colima says of its VM", () => {
    const r = installed("answers")
    r.gone("running")
    const one = r.again()
    assert.deepEqual([one.status, one.out, acted(one.calls)], [0, "", []])
  })

  it(
    "gives up on a start that hangs, so that the next run can try",
    { timeout: 30_000 },
    () => {
      const r = installed("start-hangs")
      r.gone("running")
      const one = r.again()
      assert.equal(one.status, 124)
      assert.match(
        one.out,
        /could not start relay VM things-relay \(colima exited 124\)$/m
      )
    }
  )

  it("says once on the Mac when the way in from outside is shut, and turns nothing on", () => {
    const cases: [string, (r: ReturnType<typeof installed>) => void, RegExp][] =
      [
        [
          "signed out",
          (r) => r.file("ts-state", "NeedsLogin"),
          /^Tailscale is signed out\. Open Tailscale and sign in\.$/,
        ],
        [
          "off",
          (r) => r.file("ts-state", "Stopped"),
          /^Tailscale is turned off\./,
        ],
        [
          "not running",
          (r) => r.file("ts-state", ""),
          /^Tailscale is not running\./,
        ],
        [
          "Funnel off",
          (r) => r.file("funnel-off"),
          /no longer forwards to the things relay\. .*tailscale funnel --bg --https=8443 27481$/,
        ],
      ]
    for (const [what, breakIt, text] of cases) {
      const r = installed("answers")
      writeFileSync(
        join(r.instance, "host.env"),
        "PUBLIC_PORT=27481\nAGENT_PORT=23917\nFUNNEL_PORT=8443\n"
      )
      const look = () => {
        r.age(300)
        return r.again()
      }
      r.again()
      breakIt(r)
      assert.equal(r.again().out, "", `${what}: looks only every five minutes`)
      assert.equal(look().out, "", `${what}: once may be Tailscale starting`)
      assert.match(look().out, /answers here but not from outside/, what)
      assert.equal(look().out, "", what)
      assert.equal(r.shown().length, 1, what)
      assert.match(r.shown()[0] ?? "", text)
      r.gone("ts-state")
      r.gone("funnel-off")
      assert.match(look().out, /Tailscale and Funnel are back$/m, what)
    }
  })

  it("does not report a Funnel that was never on", () => {
    const r = installed("answers", "funnel-off")
    for (let i = 0; i < 3; i++) {
      assert.equal(r.again().out, "")
      r.age(300)
    }
    assert.deepEqual(r.shown(), [])
  })

  it(
    "says that it could not look when Tailscale cannot be asked, not that Funnel is off",
    { timeout: 60_000 },
    () => {
      const cases = ["funnel-fails", "ts-hangs"]
      for (const how of cases) {
        const r = installed("answers")
        const look = () => {
          r.age(300)
          return r.again()
        }
        r.again()
        r.file(how)
        assert.equal(look().out, "", `${how}: once is no news`)
        const second = look()
        assert.match(
          second.out,
          /answers here; could not look at the way in from outside: Tailscale did not answer/,
          how
        )
        assert.deepEqual(acted(second.calls), [], how)
        assert.equal(look().out, "", how)
        assert.deepEqual(r.titles(), ["Could not check Tailscale"], how)
        assert.match(
          r.shown()[0] ?? "",
          /may or may not be reachable from outside\. .*: tailscale funnel status$/,
          how
        )
        r.gone(how)
        assert.match(
          look().out,
          /could look at Tailscale again: nothing is wrong$/m,
          how
        )
      }
    }
  )

  it("says that it could not look when it cannot keep Tailscale's answer", () => {
    const r = installed("answers")
    r.again()
    // Stands in for a disk with no room: the file for the answer cannot be written.
    mkdirSync(`${r.stateFile}.tailscale`)
    r.age(300)
    r.again()
    r.age(300)
    assert.match(r.again().out, /could not look at the way in/)
  })

  it("neither takes back nor repeats what it said about Funnel when a later look fails", () => {
    const r = installed("answers")
    const look = () => {
      r.age(300)
      return r.again()
    }
    r.again()
    r.file("funnel-off")
    look()
    assert.match(look().out, /no longer forwards to the things relay/)
    r.file("funnel-fails")
    assert.deepEqual([look().out, look().out], ["", ""])
    r.gone("funnel-fails")
    assert.deepEqual([look().out, look().out], ["", ""])
    assert.equal(r.shown().length, 1)
    r.gone("funnel-off")
    assert.match(look().out, /Tailscale and Funnel are back$/m)
  })

  it("does not take Tailscale starting for a Funnel it has seen on", () => {
    const r = installed("answers", "funnel-off")
    r.file("ts-state", "Starting")
    r.again()
    r.gone("ts-state")
    for (let i = 0; i < 3; i++) {
      r.age(300)
      assert.equal(r.again().out, "")
    }
    assert.deepEqual(r.shown(), [])
  })

  it("warns once when the Mac's disk is nearly full, and again only after there was room", () => {
    const GIB = 1024 * 1024
    const r = installed("answers")
    r.again()
    r.file("room", String(4 * GIB))
    const low = r.again()
    assert.match(
      low.out,
      /this Mac has 4\.3 GB of disk space left; the things relay stops working when it is full$/m
    )
    assert.deepEqual(acted(low.calls), [])
    assert.deepEqual(r.titles(), ["This Mac's disk is almost full"])
    assert.match(r.shown()[0] ?? "", /^4\.3 GB left\. .*Free up some space\.$/)
    // Fuller still, then hovering at the edge: the same episode.
    for (const room of [0, 5.5 * GIB, 4 * GIB]) {
      r.file("room", String(room))
      assert.equal(r.again().out, "", `${room} KiB`)
    }
    r.file("room", String(7 * GIB))
    assert.equal(r.again().out, "")
    r.file("room", String(4 * GIB))
    r.again()
    assert.equal(r.shown().length, 2)
  })

  it("warns about the disk when the relay is down too, and says nothing when df does not", () => {
    const r = installed("answers")
    r.again()
    r.gone("answers")
    r.file("room", "none")
    assert.equal(r.again().out, "")
    r.file("room", "1000")
    assert.match(r.again().out, /this Mac has 0\.0 GB of disk space left/)
  })

  it("restarts nothing while it cannot note that it did, and keeps its last count", () => {
    const r = installed("container-fixes")
    r.again()
    r.again()
    const before = readFileSync(r.stateFile, "utf8")
    // Stands in for a disk with no room: the new state cannot be written.
    mkdirSync(`${r.stateFile}.new`)
    const third = r.again()
    assert.deepEqual([third.status, acted(third.calls)], [1, []])
    assert.equal(readFileSync(r.stateFile, "utf8"), before)
    rmSync(`${r.stateFile}.new`, { recursive: true })
    assert.deepEqual(acted(r.again().calls), [RESTART])
  })

  it("leaves the relay alone during an install, but not for a file an install left behind", () => {
    const r = installed("container-fixes")
    r.again()
    r.again()
    const marker = join(r.instance, "installing")
    writeFileSync(marker, `${process.pid}\n`)
    const during = r.again()
    assert.deepEqual([during.status, during.out, during.calls], [0, "", []])
    // Its process is gone (no process has this ID), so it no longer counts.
    writeFileSync(marker, "99999999\n")
    assert.deepEqual(acted(r.again().calls), [RESTART])
    // An old one does not count even if its process ID is in use again.
    writeFileSync(marker, `${process.pid}\n`)
    const old = Date.now() / 1000 - 2 * 3600
    utimesSync(marker, old, old)
    assert.deepEqual(r.again().calls, ["status things-relay"])
  })
})

describe("the per-relay VM LaunchAgent", () => {
  const plist = readFileSync(PLIST, "utf8")
  const key = (name: string): string | undefined =>
    new RegExp(`<key>${name}</key>\\s*<([a-z]+)(?:/>|>([^<]*))`)
      .exec(plist)
      ?.slice(1, 3)
      .map((v) => v ?? "")
      .join(":")

  it("runs the watchdog at login and every minute", () => {
    assert.match(
      plist,
      /<string>@WATCHDOG@<\/string>\s*<string>@PROFILE@<\/string>/
    )
    assert.match(plist, /<key>Label<\/key>\s*<string>@LABEL@<\/string>/)
    assert.equal(key("RunAtLoad"), "true:")
    assert.equal(key("StartInterval"), "integer:60")
  })

  it("lets the VM outlive the script that started it", () => {
    assert.equal(key("AbandonProcessGroup"), "true:")
  })

  it("no longer runs colima itself under KeepAlive", () => {
    assert.equal(key("KeepAlive"), undefined)
    assert.doesNotMatch(plist, /@COLIMA@/)
  })
})
