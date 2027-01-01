/**
 * deploy/macos/install.sh against stand-in commands: each relay gets its own
 * VM, compose project, volumes, LaunchAgent and settings, named after it, so
 * a relay installed earlier under the same name (things-relay, eido-relay)
 * keeps its volumes, and two relays never share a port.
 *
 * Nothing here runs macOS, Colima, Docker, launchd or Tailscale: small
 * scripts stand in for them and record how they were called.
 */

import { afterAll as after, describe, it } from "vitest"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const MACOS = resolve("deploy/macos")
const STATUS = resolve("deploy/macos/relay-status.sh")
const UNINSTALL = resolve("deploy/macos/uninstall.sh")
const COMPOSE = resolve("deploy/macos/compose.yaml")
const HASH = "a".repeat(64)

const STUBS: Record<string, string> = {
  // "Installs" the packages, and "builds" a bundle holding the version checked out.
  pnpm: `printf 'pnpm %s in %s\\n' "$*" "$PWD" >>"$STATE/calls"
case "$*" in
  "install --frozen-lockfile")
    mkdir -p node_modules packages/relay/node_modules
    touch node_modules/.modules.yaml ;;
  "--filter @eido/relay build")
    [[ -f "$STATE/build-fails" ]] && { echo "error TS2304" >&2; exit 1; }
    [[ -f "$STATE/build-writes-nothing" ]] && exit 0
    mkdir -p packages/relay/dist
    cat "$STATE/checkout-version" >packages/relay/dist/mcp-relay.mjs 2>/dev/null || echo v1 >packages/relay/dist/mcp-relay.mjs ;;
esac`,
  uname: `case "$1" in -s) echo Darwin ;; -m) echo arm64 ;; *) echo Darwin ;; esac`,
  id: `[[ "$1" == "-u" ]] && echo 501 || /usr/bin/id "$@"`,
  sw_vers: `echo 14.5`,
  // Plenty of room, unless a test says otherwise, whatever this machine has.
  df: `printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\\n/dev/disk3s5 482797652 1 %s 81%% /\\n' "$(cat "$STATE/room" 2>/dev/null || echo 90000000)"`,
  pmset: `[[ "$*" == "-g" ]] && echo " sleep                10"; exit 0`,
  colima: `printf 'colima %s\\n' "$*" >>"$STATE/calls"
case "$1" in
  status)
    [[ -f "$STATE/vm-$2" ]] || exit 1
    [[ "\${3:-}" == "--json" ]] && printf '{"name":"%s","docker_socket": "unix://%s/%s.sock"}\\n' "$2" "$STATE" "$2"
    exit 0 ;;
  start) touch "$STATE/vm-$2" ;;
esac`,
  docker: `printf 'docker [%s %s %s %s] %s\\n' "\${MCP_RELAY_INSTANCE:-}" "\${MCP_RELAY_PUBLIC_PORT:-}" "\${MCP_RELAY_AGENT_PORT:-}" "\${DOCKER_HOST:-}" "$*" >>"$STATE/calls"
case "$1" in
  run)
    vol=""; prev=""
    for a in "$@"; do [[ "$prev" == "-v" ]] && vol="\${a%%:*}"; prev="$a"; done
    name="\${!#}"
    case "$*" in
      # The installer's digest of the credential files.
      *sha256sum*) cat "$STATE/cred-$vol-"*; exit 0 ;;
      # A relay's state volume (sign-ins), kept as one file.
      *"test -s /var/lib/mcp-relay/state/relay-state.json"*) [[ -s "$STATE/statevol-$vol" ]]; exit ;;
      *"f=/var/lib/mcp-relay/state/relay-state.json"*) cat >"$STATE/statevol-$vol"; exit 0 ;;
      # An old relay's two volumes, read as a tar of s/ and c/.
      *"tar -cf"*)
        vols=(); prev=""
        for a in "$@"; do [[ "$prev" == "-v" ]] && vols+=("\${a%%:*}"); prev="$a"; done
        t="$(mktemp -d)"; mkdir -p "$t/s" "$t/c"
        [[ -f "$STATE/statevol-\${vols[0]}" ]] && cp "$STATE/statevol-\${vols[0]}" "$t/s/relay-state.json"
        for f in "$STATE/cred-\${vols[1]}-"*; do [[ -f "$f" ]] && cp "$f" "$t/c/\${f##*/cred-\${vols[1]}-}"; done
        tar -C "$t" -cf - s c; rm -rf "$t"; exit 0 ;;
      *"test -s"*) [[ -s "$STATE/cred-$vol-$name" ]]; exit ;;
      *"cat <"*) cat "$STATE/cred-$vol-$name"; exit ;;
      *"cat >"*) cat >"$STATE/cred-$vol-$name"; exit 0 ;;
      *"rm -f"*) rm -f "$STATE/cred-$vol-$name"; exit 0 ;;
    esac ;;
  image)
    case "$*" in
      *" inspect "*) cat "$STATE/image-local" ;;
      # Images with no name, one "<id> <project> <service>" a line, filtered as Docker does.
      *"--filter dangling=true"*)
        while read -r image project service; do
          [[ "$*" == *"label=com.docker.compose.project=$project "* && "$*" == *"label=com.docker.compose.service=$service"* ]] && echo "$image"
        done < <(cat "$STATE/unnamed-images" 2>/dev/null) ;;
      *" rm "*) : ;;
      *) echo "things-relay:local" ;;
    esac ;;
  ps) echo "c0ffee" ;;
  # The image tags and the running container, each a file holding a version.
  tag) v="\${2#sha256:}"; [[ -f "$STATE/image-\${v#mcp-relay:}" ]] && v="$(cat "$STATE/image-\${v#mcp-relay:}")"; echo "$v" >"$STATE/image-\${3#mcp-relay:}" ;;
  compose)
    case "$*" in
      *" build")
        cat "$STATE/checkout-version" 2>/dev/null >"$STATE/image-local" || echo v1 >"$STATE/image-local"
        [[ -f "$MCP_RELAY_INSTANCES_DIR/$MCP_RELAY_INSTANCE/installing" ]] && touch "$STATE/marked-at-build" ;;
      *" up "*) cp "$STATE/image-local" "$STATE/running-$MCP_RELAY_INSTANCE" ;;
    esac ;;
  inspect)
    [[ "$*" == *"{{.Image}}"* && -f "$STATE/running-$MCP_RELAY_INSTANCE" ]] && echo "sha256:$(cat "$STATE/running-$MCP_RELAY_INSTANCE")"
    [[ "$*" == *"{{.State.Status}}"* ]] && echo "running since 2026-12-12T22:21:18Z, 0 restarts" ;;
  # "relay-log-lately" is what --since leaves of the log.
  logs) f="$STATE/relay-log"; [[ "$*" == *" --since "* ]] && f="$STATE/relay-log-lately"; [[ -f "$f" ]] && cat "$f" ;;
esac
exit 0`,
  // The relay answers, unless the version its container runs is the broken one.
  curl: `if [[ -f "$STATE/broken" ]] && cmp -s "$STATE/broken" "$STATE/running-$MCP_RELAY_INSTANCE"; then printf 000; exit 7; fi
case "$*" in *agent/poll*) printf 401 ;; *) printf 200 ;; esac`,
  launchctl: `printf 'launchctl %s\\n' "$*" >>"$STATE/calls"; [[ "$1" == "print" ]] && exit 1; exit 0`,
  tailscale: `case "$1" in
  # Line by line, as the real CLI writes it: a reader that leaves at the name
  # it wants makes the next write fail.
  status)
    for l in '{' '  "Self": {' '    "DNSName": "macbook.tail1234.ts.net.",' '    "HostName": "macbook"' '  }' '}'; do
      printf '%s\\n' "$l"; sleep 0.05
    done ;;
  funnel)
    # Like the real CLI, which is written in Go and writes each line as it
    # goes: one write per line, so a reader that stops early (grep -q) makes
    # the next write fail and this process die of SIGPIPE.
    [[ -f "$STATE/funnel-fails" ]] && { echo "failed to connect to local Tailscale service" >&2; exit 1; }
    if [[ "\${2:-}" == "status" && -f "$STATE/funnel" ]]; then
      while IFS= read -r l; do printf '%s\n' "$l"; sleep 0.05; done <"$STATE/funnel"
    fi
    exit 0 ;;
esac`,
}

interface Env {
  root: string
  /** A stand-in eido checkout with a copy of the Mac scripts. */
  repo: string
  state: string
  instances: string
  home: string
  bin: string
}

const roots: string[] = []
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true })
})

function setup(): Env {
  const root = mkdtempSync(join(tmpdir(), "mmr-install-"))
  roots.push(root)
  const env: Env = {
    root,
    repo: join(root, "eido"),
    state: join(root, "state"),
    instances: join(root, "instances"),
    home: join(root, "home"),
    bin: join(root, "bin"),
  }
  for (const d of [env.state, env.home, env.bin])
    mkdirSync(d, { recursive: true })
  checkout(env.repo)
  for (const [name, body] of Object.entries(STUBS)) {
    writeFileSync(join(env.bin, name), `#!/usr/bin/env bash\n${body}\n`)
    chmodSync(join(env.bin, name), 0o755)
  }
  return env
}

/** The Mac scripts of this checkout, without anything installed or built, in `repo`. */
function checkout(repo: string): void {
  cpSync(MACOS, scripts(repo), {
    recursive: true,
    filter: (source) => !source.endsWith("/instances"),
  })
  writeFileSync(join(repo, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n")
}

function scripts(repo: string): string {
  return join(repo, "packages", "relay", "deploy", "macos")
}

/** A passphrase hash already stored, so the installer does not ask for one. */
function seedPassphrase(env: Env, instance: string): void {
  writeFileSync(
    join(env.state, `cred-${instance}-relay-credentials-owner-passphrase-hash`),
    "scrypt$x\n"
  )
}

function install(
  env: Env,
  args: string[],
  { repo = env.repo, dryRun = false } = {}
): { status: number | null; out: string; calls: string[] } {
  const script = join(scripts(repo), "install.sh")
  const res = spawnSync("bash", [script, ...args], {
    encoding: "utf8",
    input: "",
    env: {
      DRY_RUN: dryRun ? "1" : "0",
      PATH: `${env.bin}:/usr/bin:/bin`,
      HOME: env.home,
      STATE: env.state,
      MCP_RELAY_INSTANCES_DIR: env.instances,
      LAUNCHD_WAIT_SECS: "0",
      MMR_CHECK_WAIT_SECS: "0",
    },
  })
  const callsFile = join(env.state, "calls")
  const calls = existsSync(callsFile)
    ? readFileSync(callsFile, "utf8").trim().split("\n")
    : []
  rmSync(callsFile, { force: true })
  return { status: res.status, out: res.stdout + res.stderr, calls }
}

function cred(env: Env, instance: string, name: string): string | undefined {
  const f = join(env.state, `cred-${instance}-relay-credentials-${name}`)
  return existsSync(f) ? readFileSync(f, "utf8") : undefined
}

const THINGS = [
  "--instance",
  "things",
  "--public-port",
  "27481",
  "--agent-port",
  "23917",
  "--service-name",
  "Things",
  "--consent-purpose",
  "read and change your Things to-dos",
  "--scope",
  "things",
]

describe("deploy/macos/install.sh", () => {
  it("names every part of a relay after it, and writes its settings owner-only", () => {
    const env = setup()
    seedPassphrase(env, "things")
    const r = install(env, [...THINGS, "--agent-token-hash", HASH])
    assert.equal(r.status, 0, r.out)

    assert.ok(
      r.calls.some(
        (c) =>
          c.startsWith("colima start things-relay ") &&
          c.includes("--mount none")
      ),
      r.calls.join("\n")
    )
    const compose = r.calls.filter((c) => c.includes(" compose -p "))
    assert.ok(compose.length >= 2)
    for (const c of compose) {
      assert.match(
        c,
        /^docker \[things 27481 23917 unix:\/\/.*things-relay\.sock\] compose -p things-relay -f .*compose\.yaml /
      )
    }
    assert.ok(
      r.calls.some((c) => c.endsWith("volume create things-relay-credentials"))
    )
    assert.equal(
      readFileSync(
        join(env.state, "cred-things-relay-credentials-agent-token-hash"),
        "utf8"
      ),
      `${HASH}\n`
    )

    const plist = readFileSync(
      join(
        env.home,
        "Library/LaunchAgents/com.mac-mcp-relay.things.colima.plist"
      ),
      "utf8"
    )
    assert.match(plist, /<string>com\.mac-mcp-relay\.things\.colima<\/string>/)
    assert.match(
      plist,
      /relay-watchdog\.sh<\/string>\s*<string>things-relay<\/string>/
    )
    assert.match(plist, /mac-mcp-relay-things-colima\.log/)
    assert.doesNotMatch(plist, /@[A-Z]+@/)

    const dir = join(env.instances, "things")
    assert.equal(statSync(dir).mode & 0o777, 0o700)
    // The watchdog warns about a full disk once this is there, also on a Mac that is nearly full now.
    assert.equal(existsSync(join(dir, "disk-room")), true)
    assert.equal(statSync(join(dir, "relay.env")).mode & 0o777, 0o600)
    assert.match(
      readFileSync(join(dir, "host.env"), "utf8"),
      /^PUBLIC_PORT=27481\nAGENT_PORT=23917\nFUNNEL_PORT=443\nBUNDLE=[0-9a-f]{64}\nBUILT=[0-9a-f]{64}\nDEPLOYED=[0-9a-f]{64}\n$/
    )
    assert.equal(
      readFileSync(join(dir, "relay.env"), "utf8"),
      [
        "MCP_RELAY_PUBLIC_URL=https://macbook.tail1234.ts.net",
        "MCP_RELAY_ALLOWED_CLIENTS=160.79.104.0/21,153.61.208.0/20",
        "MCP_RELAY_SERVICE_NAME=Things",
        "MCP_RELAY_ON_MAC=1",
        "MCP_RELAY_SCOPE=things",
        "MCP_RELAY_CONSENT_PURPOSE=read and change your Things to-dos",
        "",
      ].join("\n")
    )
  })

  it("keeps a relay's settings and stored token when run again with just its name", () => {
    const env = setup()
    seedPassphrase(env, "things")
    assert.equal(
      install(env, [...THINGS, "--agent-token-hash", HASH]).status,
      0
    )
    const before = readFileSync(
      join(env.instances, "things", "relay.env"),
      "utf8"
    )

    const r = install(env, ["--instance", "things"])
    assert.equal(r.status, 0, r.out)
    assert.match(r.out, /agent token hash already stored/)
    assert.equal(
      readFileSync(join(env.instances, "things", "relay.env"), "utf8"),
      before
    )
    assert.ok(
      r.calls.some(
        (c) => c.includes("compose -p things-relay") && c.endsWith(" up -d")
      ),
      r.calls.join("\n")
    )
  })

  it("recreates the container only when what it runs on changed", () => {
    const env = setup()
    seedPassphrase(env, "things")
    const first = install(env, [...THINGS, "--agent-token-hash", HASH])
    assert.ok(
      first.calls.some((c) => c.endsWith(" up -d --force-recreate")),
      first.out
    )

    const token = install(env, [
      "--instance",
      "things",
      "--agent-token-hash",
      "b".repeat(64),
    ])
    assert.ok(
      token.calls.some((c) => c.endsWith(" up -d --force-recreate")),
      token.out
    )

    const setting = install(env, [
      "--instance",
      "things",
      "--service-name",
      "Other",
    ])
    assert.ok(
      setting.calls.some((c) => c.endsWith(" up -d --force-recreate")),
      setting.out
    )

    const same = install(env, ["--instance", "things"])
    assert.ok(
      same.calls.some((c) => c.endsWith(" up -d")),
      same.out
    )
  })

  it("removes this relay's superseded images once the new version answers, and no other image", () => {
    const env = setup()
    seedPassphrase(env, "things")
    const removed = (calls: string[]) =>
      calls
        .filter((c) => / (image (rm|prune)|rmi|system prune) /.test(c))
        .map((c) => c.slice(c.indexOf("image ")))
    assert.deepEqual(
      removed(install(env, [...THINGS, "--agent-token-hash", HASH]).calls),
      [],
      "nothing to remove yet"
    )

    writeFileSync(
      join(env.state, "unnamed-images"),
      [
        "sha256:old1 things-relay relay",
        "sha256:old2 things-relay relay",
        "sha256:theirs other-app relay",
        "sha256:db things-relay db",
        "",
      ].join("\n")
    )
    writeFileSync(join(env.state, "checkout-version"), "v2\n")
    writeFileSync(join(env.state, "broken"), "v2\n")
    const failed = install(env, ["--instance", "things"])
    assert.notEqual(failed.status, 0)
    assert.deepEqual(
      removed(failed.calls),
      [],
      "an install that did not come up healthy removes nothing"
    )

    rmSync(join(env.state, "broken"))
    const r = install(env, ["--instance", "things"])
    assert.equal(r.status, 0, r.out)
    assert.deepEqual(removed(r.calls), ["image rm sha256:old1 sha256:old2"])
    assert.equal(
      readFileSync(join(env.state, "image-previous"), "utf8"),
      "v1\n",
      "the version to go back to keeps its name"
    )
  })

  describe("when the new version does not answer", () => {
    /** Things installed on v1, with a v2 checked out that does not answer. */
    function broken(): {
      env: Env
      before: { host: string; relay: string }
      read: () => { host: string; relay: string }
    } {
      const env = setup()
      seedPassphrase(env, "things")
      assert.equal(
        install(env, [...THINGS, "--agent-token-hash", HASH]).status,
        0
      )
      const read = () => ({
        host: readFileSync(join(env.instances, "things", "host.env"), "utf8"),
        relay: readFileSync(join(env.instances, "things", "relay.env"), "utf8"),
      })
      writeFileSync(join(env.state, "checkout-version"), "v2\n")
      writeFileSync(join(env.state, "broken"), "v2\n")
      writeFileSync(
        join(env.state, "relay-log"),
        "mcp-relay: could not start\n"
      )
      return { env, before: read(), read }
    }
    const running = (env: Env) =>
      readFileSync(join(env.state, "running-things"), "utf8").trim()

    it("starts the old version again with its settings and ports, says why, and fails", () => {
      const { env, before, read } = broken()
      const r = install(env, [
        "--instance",
        "things",
        "--service-name",
        "Other",
        "--agent-port",
        "23918",
      ])
      assert.notEqual(r.status, 0)
      assert.match(r.out, /kept the old version, which is running now/)
      assert.match(r.out, /^    mcp-relay: could not start$/m)
      assert.equal(running(env), "v1")
      assert.deepEqual(read(), before)
      const ups = r.calls.filter((c) => / up -d/.test(c))
      assert.deepEqual(
        ups.map((c) => /^docker \[things \d+ (\d+) /.exec(c)?.[1]),
        ["23918", "23917"],
        r.calls.join("\n")
      )

      // The next run tries the new version again, and takes it once it works.
      rmSync(join(env.state, "broken"))
      const next = install(env, ["--instance", "things"])
      assert.equal(next.status, 0, next.out)
      assert.equal(running(env), "v2")
    })

    it("goes back to what was running, not to an image that was built and never started", () => {
      const { env } = broken()
      writeFileSync(join(env.state, "image-local"), "never-started\n")
      assert.match(
        install(env, ["--instance", "things"]).out,
        /kept the old version/
      )
      assert.equal(running(env), "v1")
    })

    it("does not put back settings for an upstream whose token it has just removed", () => {
      const { env } = broken()
      rmSync(join(env.state, "broken"))
      assert.equal(
        install(env, ["--instance", "things", "--upstream", "things"]).status,
        0
      )
      assert.equal(
        install(env, [
          "--instance",
          "things",
          "--upstream",
          "eido",
          "--agent-token-hash",
          "c".repeat(64),
        ]).status,
        0
      )
      writeFileSync(join(env.state, "checkout-version"), "v3\n")
      writeFileSync(join(env.state, "broken"), "v3\n")
      const r = install(env, [
        "--instance",
        "things",
        "--remove-upstream",
        "eido",
      ])
      assert.match(r.out, /kept the old version/)
      assert.equal(running(env), "v2")
      assert.match(
        readFileSync(join(env.instances, "things", "relay.env"), "utf8"),
        /^MCP_RELAY_UPSTREAMS=things$/m
      )
    })

    it("says only that it did not answer when there is nothing to go back to", () => {
      const first = setup()
      seedPassphrase(first, "things")
      writeFileSync(join(first.state, "broken"), "v1\n")
      const r = install(first, [...THINGS, "--agent-token-hash", HASH])
      assert.notEqual(r.status, 0)
      assert.match(r.out, /the relay did not answer; see its log/)
      assert.doesNotMatch(r.out, /old version/)
    })

    it("restarts an unchanged relay that does not answer", () => {
      const env = setup()
      seedPassphrase(env, "things")
      assert.equal(
        install(env, [...THINGS, "--agent-token-hash", HASH]).status,
        0
      )
      writeFileSync(join(env.state, "broken"), "v1\n")
      const r = install(env, ["--instance", "things"])
      assert.deepEqual(
        r.calls
          .filter((c) => / up -d/.test(c))
          .map((c) => c.slice(c.indexOf(" up "))),
        [" up -d", " up -d --force-recreate"]
      )
      assert.doesNotMatch(r.out, /old version/)
    })
  })

  it("tells the watchdog it is working, and stops telling it when it ends, however it ends", () => {
    const env = setup()
    seedPassphrase(env, "things")
    const marker = join(env.instances, "things", "installing")
    assert.notEqual(install(env, THINGS).status, 0)
    assert.ok(existsSync(join(env.state, "marked-at-build")))
    assert.equal(existsSync(marker), false)
    assert.equal(
      install(env, [...THINGS, "--agent-token-hash", HASH]).status,
      0
    )
    assert.equal(existsSync(marker), false)
  })

  it("puts a second relay on its own Funnel port, VM and volumes", () => {
    const env = setup()
    seedPassphrase(env, "things")
    seedPassphrase(env, "eido")
    assert.equal(
      install(env, [...THINGS, "--agent-token-hash", HASH]).status,
      0
    )
    const r = install(env, [
      "--instance",
      "eido",
      "--public-port",
      "27491",
      "--agent-port",
      "23927",
      "--funnel-port",
      "10000",
      "--service-name",
      "eido",
      "--agent-token-hash",
      "b".repeat(64),
    ])
    assert.equal(r.status, 0, r.out)
    assert.ok(r.calls.some((c) => c.startsWith("colima start eido-relay ")))
    assert.ok(
      r.calls.every((c) => !c.includes("things-relay")),
      r.calls.join("\n")
    )
    const relayEnv = readFileSync(
      join(env.instances, "eido", "relay.env"),
      "utf8"
    )
    assert.match(
      relayEnv,
      /^MCP_RELAY_PUBLIC_URL=https:\/\/macbook\.tail1234\.ts\.net:10000$/m
    )
    assert.match(relayEnv, /^MCP_RELAY_SCOPE=eido$/m)
    assert.equal(
      readFileSync(
        join(env.state, "cred-eido-relay-credentials-agent-token-hash"),
        "utf8"
      ),
      `${"b".repeat(64)}\n`
    )
  })

  it("refuses a second relay on a port or Funnel port another relay has", () => {
    const env = setup()
    seedPassphrase(env, "things")
    assert.equal(
      install(env, [...THINGS, "--agent-token-hash", HASH]).status,
      0
    )
    const port = install(env, [
      "--instance",
      "eido",
      "--public-port",
      "27491",
      "--agent-port",
      "23917",
      "--funnel-port",
      "10000",
    ])
    assert.notEqual(port.status, 0)
    assert.match(port.out, /port 23917 is relay things's/)
    const funnel = install(env, [
      "--instance",
      "eido",
      "--public-port",
      "27491",
      "--agent-port",
      "23927",
    ])
    assert.notEqual(funnel.status, 0)
    assert.match(funnel.out, /Funnel port 443 is relay things's/)
    assert.equal(existsSync(join(env.instances, "eido")), false)
  })

  it("stops before starting anything when the first install has no agent token hash", () => {
    const env = setup()
    seedPassphrase(env, "things")
    const r = install(env, THINGS)
    assert.notEqual(r.status, 0)
    assert.match(r.out, /no agent token hash stored yet/)
    assert.ok(r.calls.every((c) => !c.endsWith(" up -d --force-recreate")))
  })

  it("refuses a bad relay name, port or hash before touching anything", () => {
    const env = setup()
    const cases: [string[], RegExp][] = [
      [[], /pass --instance/],
      [["--instance", "Things"], /--instance: use a lowercase letter/],
      [["--instance", "../x"], /--instance: use a lowercase letter/],
      [["--instance", "things"], /pass --public-port/],
      [
        [
          "--instance",
          "things",
          "--public-port",
          "80",
          "--agent-port",
          "23917",
        ],
        /pass --public-port/,
      ],
      [
        [
          "--instance",
          "things",
          "--public-port",
          "27481",
          "--agent-port",
          "27481",
        ],
        /must differ/,
      ],
      [
        [...THINGS, "--funnel-port", "8080"],
        /--funnel-port must be 443, 8443 or 10000/,
      ],
      [[...THINGS, "--agent-token-hash", "XYZ"], /64-character lowercase hex/],
      [
        [...THINGS, "--start-command", "echo $HOME"],
        /--start-command: use letters, digits/,
      ],
      [
        [...THINGS, "--start-command", "run-it\n"],
        /--start-command: use letters, digits/,
      ],
    ]
    for (const [args, message] of cases) {
      const r = install(env, args)
      assert.notEqual(r.status, 0, args.join(" "))
      assert.match(r.out, message, args.join(" "))
      assert.deepEqual(r.calls, [], args.join(" "))
    }
  })
})

describe("deploy/macos/install.sh, a gateway", () => {
  const GATEWAY = [
    "--instance",
    "mac",
    "--public-port",
    "27481",
    "--agent-port",
    "23917",
    "--service-name",
    "this Mac",
  ]

  /** The Things relay as things-mcp-server left it: its own VM and volumes, no settings here. */
  function oldThingsRelay(env: Env): void {
    writeFileSync(join(env.state, "vm-things-relay"), "")
    writeFileSync(
      join(env.state, "statevol-things-relay-state"),
      '{"clients":{"c1":{}}}'
    )
    writeFileSync(
      join(env.state, "cred-things-relay-credentials-agent-token-hash"),
      `${HASH}\n`
    )
    writeFileSync(
      join(env.state, "cred-things-relay-credentials-owner-passphrase-hash"),
      "scrypt$things\n"
    )
    const agents = join(env.home, "Library/LaunchAgents")
    mkdirSync(agents, { recursive: true })
    writeFileSync(join(agents, "com.thingsmcp.colima.plist"), "vm")
    writeFileSync(join(agents, "com.thingsmcp.relay.plist"), "the Things agent")
  }

  it("takes over the Things relay: its sign-ins, passphrase and agent token, on the same ports", () => {
    const env = setup()
    oldThingsRelay(env)
    const r = install(env, [
      ...GATEWAY,
      "--import-from",
      "things",
      "--upstream-label",
      "Things",
      "--upstream-purpose",
      "read and change your Things to-dos",
    ])
    assert.equal(r.status, 0, r.out)

    const relayEnv = readFileSync(
      join(env.instances, "mac", "relay.env"),
      "utf8"
    )
    assert.match(relayEnv, /^MCP_RELAY_UPSTREAMS=things$/m)
    assert.match(relayEnv, /^MCP_RELAY_UPSTREAM_THINGS_LABEL=Things$/m)
    assert.match(
      relayEnv,
      /^MCP_RELAY_UPSTREAM_THINGS_PURPOSE=read and change your Things to-dos$/m
    )
    assert.match(
      relayEnv,
      /^MCP_RELAY_PUBLIC_URL=https:\/\/macbook\.tail1234\.ts\.net$/m
    )
    assert.doesNotMatch(relayEnv, /MCP_RELAY_SCOPE/)

    assert.equal(cred(env, "mac", "agent-token-hash.things"), `${HASH}\n`)
    assert.equal(cred(env, "mac", "owner-passphrase-hash"), "scrypt$things\n")
    assert.equal(cred(env, "mac", "owner-passphrase-hash.things"), undefined)
    assert.equal(
      readFileSync(join(env.state, "statevol-mac-relay-state"), "utf8"),
      '{"clients":{"c1":{}}}'
    )

    // The old relay stops, its LaunchAgent goes, and its volumes stay for a rollback.
    assert.ok(r.calls.includes("colima stop things-relay"), r.calls.join("\n"))
    assert.ok(
      r.calls.some(
        (c) => c.includes("things-relay.sock") && c.endsWith("stop c0ffee")
      )
    )
    assert.ok(
      r.calls.every(
        (c) => !/volume rm|rm -f .*things-relay-(state|credentials)/.test(c)
      )
    )
    assert.ok(existsSync(join(env.state, "statevol-things-relay-state")))
    const agents = join(env.home, "Library/LaunchAgents")
    assert.equal(existsSync(join(agents, "com.thingsmcp.colima.plist")), false)
    assert.equal(
      readFileSync(join(agents, "com.thingsmcp.relay.plist"), "utf8"),
      "the Things agent"
    )
    // The old relay stops only just before the gateway starts, and its sign-ins
    // are read again once it has stopped and written before the gateway starts.
    const stop = r.calls.indexOf("colima stop things-relay")
    const up = r.calls.findIndex((c) => c.endsWith(" up -d --force-recreate"))
    const reads = r.calls
      .map((c, i) => (c.includes("tar -cf") ? i : -1))
      .filter((i) => i >= 0)
    const write = r.calls.findIndex((c) =>
      c.includes("f=/var/lib/mcp-relay/state/relay-state.json")
    )
    assert.equal(reads.length, 2, r.calls.join("\n"))
    assert.ok(
      reads[1]! < stop && stop < write && write < up,
      r.calls.join("\n")
    )
    assert.ok(r.calls.every((c) => !c.endsWith(" restart")))
  })

  it("leaves the old relay running when the takeover stops early", () => {
    const env = setup()
    oldThingsRelay(env)
    // No terminal to choose an upstream passphrase in, so the run stops.
    const r = install(env, [
      ...GATEWAY,
      "--import-from",
      "things",
      "--upstream-passphrase",
    ])
    assert.notEqual(r.status, 0)
    assert.match(r.out, /run this in a terminal/)
    assert.ok(
      r.calls.every(
        (c) => !c.startsWith("colima stop") && !c.includes(" stop c0ffee")
      ),
      r.calls.join("\n")
    )
    assert.ok(
      existsSync(
        join(env.home, "Library/LaunchAgents/com.thingsmcp.colima.plist")
      )
    )
    assert.doesNotMatch(r.out, /is stopped and this relay did not come up/)
  })

  it("takes over the same relay twice without asking for its passphrase twice", () => {
    const env = setup()
    oldThingsRelay(env)
    assert.equal(
      install(env, [...GATEWAY, "--import-from", "things"]).status,
      0
    )
    const r = install(env, ["--instance", "mac", "--import-from", "things"])
    assert.equal(r.status, 0, r.out)
    assert.match(r.out, /things's passphrase is already this relay's/)
    assert.equal(cred(env, "mac", "owner-passphrase-hash.things"), undefined)
  })

  it("adds eido as a second upstream, keeping eido's passphrase as a second one and the gateway's sign-ins", () => {
    const env = setup()
    oldThingsRelay(env)
    seedPassphrase(env, "eido")
    assert.equal(
      install(env, [
        "--instance",
        "eido",
        "--public-port",
        "27491",
        "--agent-port",
        "23927",
        "--funnel-port",
        "10000",
        "--service-name",
        "eido",
        "--consent-purpose",
        "use your eido assistant",
        "--agent-token-hash",
        "b".repeat(64),
      ]).status,
      0
    )
    assert.equal(
      install(env, [
        ...GATEWAY,
        "--import-from",
        "things",
        "--upstream-label",
        "Things",
      ]).status,
      0
    )
    writeFileSync(
      join(env.state, "statevol-eido-relay-state"),
      '{"clients":{"e1":{}}}'
    )

    const r = install(env, ["--instance", "mac", "--import-from", "eido"])
    assert.equal(r.status, 0, r.out)
    const relayEnv = readFileSync(
      join(env.instances, "mac", "relay.env"),
      "utf8"
    )
    assert.match(relayEnv, /^MCP_RELAY_UPSTREAMS=things,eido$/m)
    assert.match(relayEnv, /^MCP_RELAY_UPSTREAM_THINGS_LABEL=Things$/m)
    assert.match(relayEnv, /^MCP_RELAY_UPSTREAM_EIDO_LABEL=eido$/m)
    assert.match(
      relayEnv,
      /^MCP_RELAY_UPSTREAM_EIDO_PURPOSE=use your eido assistant$/m
    )
    assert.equal(
      cred(env, "mac", "agent-token-hash.eido"),
      `${"b".repeat(64)}\n`
    )
    assert.equal(cred(env, "mac", "owner-passphrase-hash"), "scrypt$things\n")
    assert.equal(cred(env, "mac", "owner-passphrase-hash.eido"), "scrypt$x\n")
    assert.equal(
      readFileSync(join(env.state, "statevol-mac-relay-state"), "utf8"),
      '{"clients":{"c1":{}}}'
    )
    assert.match(r.out, /already has sign-ins, so eido's stay behind/)
    assert.match(r.out, /Turn off Funnel on port 10000\?/)
    assert.ok(r.calls.includes("colima stop eido-relay"))
    assert.equal(
      readFileSync(join(env.instances, "eido", "taken-over-by"), "utf8"),
      "mac\n"
    )
    // The eido relay no longer counts as installed, so its ports are free again.
    const again = install(env, [
      "--instance",
      "spare",
      "--public-port",
      "27491",
      "--agent-port",
      "23927",
      "--funnel-port",
      "10000",
      "--agent-token-hash",
      HASH,
    ])
    assert.doesNotMatch(again.out, /is relay eido's/)
  })

  it("turns a one-agent relay into a gateway, adds an upstream and takes it off again", () => {
    const env = setup()
    seedPassphrase(env, "things")
    assert.equal(
      install(env, [...THINGS, "--agent-token-hash", HASH]).status,
      0
    )

    const toGateway = install(env, [
      "--instance",
      "things",
      "--upstream",
      "things",
      "--upstream-label",
      "Things",
    ])
    assert.equal(toGateway.status, 0, toGateway.out)
    assert.equal(cred(env, "things", "agent-token-hash.things"), `${HASH}\n`)
    let relayEnv = readFileSync(
      join(env.instances, "things", "relay.env"),
      "utf8"
    )
    assert.match(relayEnv, /^MCP_RELAY_UPSTREAMS=things$/m)
    assert.doesNotMatch(relayEnv, /MCP_RELAY_SCOPE/)

    const add = install(env, [
      "--instance",
      "things",
      "--upstream",
      "eido",
      "--agent-token-hash",
      "c".repeat(64),
    ])
    assert.equal(add.status, 0, add.out)
    assert.equal(
      cred(env, "things", "agent-token-hash.eido"),
      `${"c".repeat(64)}\n`
    )
    assert.match(
      readFileSync(join(env.instances, "things", "relay.env"), "utf8"),
      /^MCP_RELAY_UPSTREAMS=things,eido$/m
    )

    const remove = install(env, [
      "--instance",
      "things",
      "--remove-upstream",
      "eido",
    ])
    assert.equal(remove.status, 0, remove.out)
    assert.equal(cred(env, "things", "agent-token-hash.eido"), undefined)
    relayEnv = readFileSync(join(env.instances, "things", "relay.env"), "utf8")
    assert.match(relayEnv, /^MCP_RELAY_UPSTREAMS=things$/m)
    assert.doesNotMatch(relayEnv, /EIDO/)
  })

  it("keeps the command that starts each agent, from a one-agent relay to a gateway", () => {
    const env = setup()
    seedPassphrase(env, "things")
    const command = "launchctl kickstart gui/501/com.example.things"
    const relayEnv = () =>
      readFileSync(join(env.instances, "things", "relay.env"), "utf8")
    assert.equal(
      install(env, [
        ...THINGS,
        "--agent-token-hash",
        HASH,
        "--start-command",
        command,
      ]).status,
      0
    )
    assert.match(
      relayEnv(),
      new RegExp(`^MCP_RELAY_START_COMMAND=${command}$`, "m")
    )
    assert.equal(install(env, ["--instance", "things"]).status, 0)
    assert.match(
      relayEnv(),
      new RegExp(`^MCP_RELAY_START_COMMAND=${command}$`, "m")
    )

    assert.equal(
      install(env, ["--instance", "things", "--upstream", "things"]).status,
      0
    )
    assert.equal(
      install(env, [
        "--instance",
        "things",
        "--upstream",
        "eido",
        "--agent-token-hash",
        "c".repeat(64),
        "--start-command",
        "cd ~/dev/eido && pnpm stack:update",
      ]).status,
      0
    )
    assert.match(
      relayEnv(),
      new RegExp(`^MCP_RELAY_UPSTREAM_THINGS_START_COMMAND=${command}$`, "m")
    )
    assert.match(
      relayEnv(),
      /^MCP_RELAY_UPSTREAM_EIDO_START_COMMAND=cd ~\/dev\/eido && pnpm stack:update$/m
    )
    assert.doesNotMatch(relayEnv(), /^MCP_RELAY_START_COMMAND/m)
    const whose = install(env, ["--instance", "things", "--start-command", "x"])
    assert.match(whose.out, /--start-command needs --upstream NAME/)
  })

  it("refuses a gateway it cannot run, before starting anything", () => {
    const env = setup()
    const cases: [string[], RegExp][] = [
      [
        [...GATEWAY, "--upstream", "things", "--scope", "things"],
        /--scope is for a relay with one agent/,
      ],
      [
        [...GATEWAY, "--upstream", "Things"],
        /--upstream: use a lowercase letter/,
      ],
      [
        [...GATEWAY, "--upstream", "a--b"],
        /--upstream: use a lowercase letter/,
      ],
      [[...GATEWAY, "--upstream-label", "Things"], /need --upstream NAME/],
      [[...GATEWAY, "--upstream", "relay"], /prefix of the relay's own tools/],
      [
        [...GATEWAY, "--remove-upstream", "eido"],
        /not one of this relay's upstreams/,
      ],
      [
        [
          ...GATEWAY,
          "--upstream",
          "things",
          "--remove-upstream",
          "things,eido",
        ],
        /is not an upstream name/,
      ],
      [[...GATEWAY, "--import-from", "mac"], /names this relay itself/],
    ]
    for (const [args, message] of cases) {
      const r = install(env, args)
      assert.notEqual(r.status, 0, args.join(" "))
      assert.match(r.out, message, args.join(" "))
      assert.deepEqual(r.calls, [], args.join(" "))
    }
    // An upstream with no token: stops before the container starts.
    seedPassphrase(env, "mac")
    const r = install(env, [...GATEWAY, "--upstream", "things"])
    assert.notEqual(r.status, 0)
    assert.match(r.out, /no agent token hash for upstream things/)
    assert.ok(r.calls.every((c) => !c.endsWith(" up -d --force-recreate")))
  })
})

/** What `tailscale funnel status` prints with Things on 443 and eido still on 10000. */
const FUNNEL_STATUS = [
  "# Funnel on:",
  "#     - https://macbook.tail1234.ts.net",
  "#     - https://macbook.tail1234.ts.net:10000",
  "",
  "https://macbook.tail1234.ts.net (Funnel on)",
  "|-- / proxy http://127.0.0.1:27481",
  "",
  "https://macbook.tail1234.ts.net:10000 (Funnel on)",
  "|-- / proxy http://127.0.0.1:27491",
  "",
].join("\n")

describe("deploy/macos Funnel checks", () => {
  it("install.sh sees Funnel on when more lines follow the relay's", () => {
    const env = setup()
    seedPassphrase(env, "things")
    writeFileSync(join(env.state, "funnel"), FUNNEL_STATUS)
    const r = install(env, [...THINGS, "--agent-token-hash", HASH])
    assert.equal(r.status, 0, r.out)
    assert.match(r.out, /Tailscale Funnel already forwards to this relay/)
  })

  it("relay-status.sh sees Funnel on when more lines follow the relay's", () => {
    const env = setup()
    seedPassphrase(env, "things")
    assert.equal(
      install(env, [...THINGS, "--agent-token-hash", HASH]).status,
      0
    )
    writeFileSync(join(env.state, "funnel"), FUNNEL_STATUS)
    const res = spawnSync("bash", [STATUS, "--instance", "things"], {
      encoding: "utf8",
      env: {
        PATH: `${env.bin}:/usr/bin:/bin`,
        HOME: env.home,
        STATE: env.state,
        MCP_RELAY_INSTANCES_DIR: env.instances,
      },
    })
    assert.match(
      res.stdout,
      /Tailscale Funnel +on, port 443 to 127\.0\.0\.1:27481/,
      res.stdout + res.stderr
    )
  })

  it("relay-status.sh says when only the port Funnel forwards to is dead", () => {
    const env = setup()
    seedPassphrase(env, "things")
    assert.equal(
      install(env, [...THINGS, "--agent-token-hash", HASH]).status,
      0
    )
    writeFileSync(join(env.state, "funnel"), FUNNEL_STATUS)
    writeFileSync(
      join(env.bin, "curl"),
      '#!/usr/bin/env bash\ncase "$*" in *:23917/*) printf 401 ;; *) printf 000; exit 56 ;; esac\n'
    )
    const res = spawnSync("bash", [STATUS, "--instance", "things"], {
      encoding: "utf8",
      env: {
        PATH: `${env.bin}:/usr/bin:/bin`,
        HOME: env.home,
        STATE: env.state,
        MCP_RELAY_INSTANCES_DIR: env.instances,
      },
    })
    assert.equal(res.status, 1)
    assert.match(
      res.stdout,
      /relay on 127\.0\.0\.1 +answering/,
      res.stdout + res.stderr
    )
    assert.match(
      res.stdout,
      /Funnel's port +no answer on port 27481, so Claude gets Bad Gateway/
    )
  })
})

describe("deploy/macos/uninstall.sh and Funnel", () => {
  it("says when it could not ask whether Funnel is still on, instead of saying nothing", () => {
    const env = setup()
    seedPassphrase(env, "things")
    assert.equal(
      install(env, [...THINGS, "--agent-token-hash", HASH]).status,
      0
    )
    const uninstall = () =>
      spawnSync("bash", [UNINSTALL, "--instance", "things"], {
        encoding: "utf8",
        input: "",
        env: {
          PATH: `${env.bin}:/usr/bin:/bin`,
          HOME: env.home,
          STATE: env.state,
          MCP_RELAY_INSTANCES_DIR: env.instances,
        },
      }).stderr
    assert.doesNotMatch(uninstall(), /could not ask Tailscale/)
    writeFileSync(join(env.state, "funnel-fails"), "")
    assert.match(
      uninstall(),
      /could not ask Tailscale whether Funnel is on for relay things; look with: .*tailscale funnel status$/m
    )
  })
})

describe("deploy/macos volumes", () => {
  /** The `volumes:` entry for one volume in compose.yaml, up to the next entry. */
  function volumeEntry(name: string): string {
    const yaml = readFileSync(COMPOSE, "utf8")
    const top = yaml.slice(yaml.search(/^volumes:/m))
    const m = new RegExp(`^  ${name}:\\n((?:    .*\\n)+)`, "m").exec(top)
    assert.ok(m, `no volume ${name} in compose.yaml`)
    return m[1] ?? ""
  }

  it("compose.yaml treats both volumes as external, since install.sh makes and fills them", () => {
    assert.match(volumeEntry("state"), /^    external: true$/m)
    assert.match(volumeEntry("credentials"), /^    external: true$/m)
  })

  it("install.sh creates the state volume before anything writes to it or compose starts", () => {
    const env = setup()
    seedPassphrase(env, "things")
    const r = install(env, [...THINGS, "--agent-token-hash", HASH])
    assert.equal(r.status, 0, r.out)
    const create = r.calls.findIndex((c) =>
      c.endsWith("volume create things-relay-state")
    )
    const firstUse = r.calls.findIndex(
      (c) => c.includes("things-relay-state:") || / compose .* up /.test(c)
    )
    assert.ok(create >= 0, r.calls.join("\n"))
    assert.ok(firstUse > create, r.calls.join("\n"))
  })

  it("uninstall.sh --purge removes both volumes itself", () => {
    const env = setup()
    seedPassphrase(env, "things")
    assert.equal(
      install(env, [...THINGS, "--agent-token-hash", HASH]).status,
      0
    )
    rmSync(join(env.state, "calls"), { force: true })
    const res = spawnSync(
      "bash",
      [UNINSTALL, "--instance", "things", "--purge"],
      {
        encoding: "utf8",
        input: "n\n",
        env: {
          PATH: `${env.bin}:/usr/bin:/bin`,
          HOME: env.home,
          STATE: env.state,
          MCP_RELAY_INSTANCES_DIR: env.instances,
        },
      }
    )
    const callsFile = join(env.state, "calls")
    const calls = existsSync(callsFile) ? readFileSync(callsFile, "utf8") : ""
    assert.match(
      calls,
      /volume rm things-relay-state$/m,
      res.stdout + res.stderr + calls
    )
    assert.match(
      calls,
      /volume rm things-relay-credentials$/m,
      res.stdout + res.stderr + calls
    )
  })
})

describe("deploy/macos/relay-status.sh, what the relay's log says", () => {
  function status(
    env: Env,
    instance: string
  ): { status: number | null; out: string } {
    const res = spawnSync("bash", [STATUS, "--instance", instance], {
      encoding: "utf8",
      env: {
        PATH: `${env.bin}:/usr/bin:/bin`,
        HOME: env.home,
        STATE: env.state,
        MCP_RELAY_INSTANCES_DIR: env.instances,
      },
    })
    return { status: res.status, out: res.stdout + res.stderr }
  }

  it("reports each upstream from the gateway's own log, the last word winning", () => {
    const env = setup()
    seedPassphrase(env, "things")
    assert.equal(
      install(env, [...THINGS, "--agent-token-hash", HASH]).status,
      0
    )
    assert.equal(
      install(env, ["--instance", "things", "--upstream", "things"]).status,
      0
    )
    assert.equal(
      install(env, [
        "--instance",
        "things",
        "--upstream",
        "eido",
        "--agent-token-hash",
        "c".repeat(64),
      ]).status,
      0
    )
    writeFileSync(join(env.state, "funnel"), FUNNEL_STATUS)

    writeFileSync(
      join(env.state, "relay-log"),
      [
        "mcp-relay: upstream things: connected",
        "mcp-relay: upstream eido: connected",
        "mcp-relay: upstream eido: disconnected",
        "",
      ].join("\n")
    )
    let r = status(env, "things")
    assert.equal(r.status, 1, r.out)
    assert.match(r.out, /^upstream things +connected$/m)
    assert.match(
      r.out,
      /^upstream eido +disconnected: its agent stopped polling/m
    )

    writeFileSync(
      join(env.state, "relay-log"),
      "mcp-relay: upstream eido: connected\n"
    )
    r = status(env, "things")
    assert.equal(r.status, 1, r.out)
    assert.match(
      r.out,
      /^upstream things +not connected since the relay started/m
    )
    assert.match(r.out, /^upstream eido +connected$/m)

    writeFileSync(
      join(env.state, "relay-log"),
      "mcp-relay: upstream things: connected\nmcp-relay: upstream eido: disconnected\nmcp-relay: upstream eido: connected\n"
    )
    r = status(env, "things")
    assert.match(r.out, /^upstream things +connected$/m)
    assert.match(r.out, /^upstream eido +connected$/m)
  })

  it("ends with the one command to run, for the first part that is down", () => {
    const env = setup()
    seedPassphrase(env, "things")
    assert.equal(
      install(env, [...THINGS, "--agent-token-hash", HASH]).status,
      0
    )
    assert.equal(
      install(env, ["--instance", "things", "--upstream", "things"]).status,
      0
    )
    const last = () =>
      status(env, "things")
        .out.trimEnd()
        .split("\n")
        .filter((l) => l.startsWith("Next:") || !l)
        .join("|")
    // The stand-in launchctl knows no agent, which comes first.
    assert.equal(last(), "Next: deploy/macos/install.sh --instance things")
    writeFileSync(join(env.bin, "launchctl"), "#!/usr/bin/env bash\nexit 0\n")
    rmSync(join(env.state, "vm-things-relay"))
    assert.equal(last(), "Next: colima start things-relay --activate=false")
    writeFileSync(join(env.state, "vm-things-relay"), "")
    assert.equal(last(), "Next: tailscale funnel --bg --https=443 27481")
    writeFileSync(join(env.state, "funnel"), FUNNEL_STATUS)
    assert.equal(
      last(),
      "Next: deploy/macos/update.sh --instance things --no-pull"
    )
    writeFileSync(
      join(env.state, "relay-log"),
      "mcp-relay: upstream things: connected\n"
    )
    const well = status(env, "things")
    assert.equal(well.status, 0, well.out)
    assert.doesNotMatch(well.out, /Next:/)
  })

  it("says when the relay lost its sign-ins, until a client signs in again", () => {
    const env = setup()
    seedPassphrase(env, "things")
    assert.equal(
      install(env, [...THINGS, "--agent-token-hash", HASH]).status,
      0
    )
    writeFileSync(join(env.state, "funnel"), FUNNEL_STATUS)
    writeFileSync(join(env.bin, "launchctl"), "#!/usr/bin/env bash\nexit 0\n")
    const at = "mcp-relay: 2026-01-02T00:00:00.000Z"
    const lost = `${at} sign-ins lost: the state file was damaged\n${at} client registered abc (1 of 20)\n`
    writeFileSync(join(env.state, "relay-log"), lost)
    const r = status(env, "things")
    assert.equal(r.status, 1, r.out)
    assert.match(r.out, /^sign-ins +lost: the relay's state file was damaged/m)
    assert.match(
      r.out,
      /^Next: in Claude, open this relay's connector, connect it again/m
    )

    writeFileSync(
      join(env.state, "relay-log"),
      `${lost}${at} client signed in abc\n`
    )
    const well = status(env, "things")
    assert.equal(well.status, 0, well.out)
    assert.doesNotMatch(well.out, /sign-ins/)
  })

  /** A gateway with things and eido behind it and every part of it up. */
  function gateway(): {
    env: Env
    look: (
      log: string[],
      lately?: string[]
    ) => { status: number | null; out: string }
  } {
    const env = setup()
    seedPassphrase(env, "things")
    assert.equal(
      install(env, [...THINGS, "--agent-token-hash", HASH]).status,
      0
    )
    assert.equal(
      install(env, ["--instance", "things", "--upstream", "things"]).status,
      0
    )
    assert.equal(
      install(env, [
        "--instance",
        "things",
        "--upstream",
        "eido",
        "--agent-token-hash",
        "c".repeat(64),
      ]).status,
      0
    )
    writeFileSync(join(env.state, "funnel"), FUNNEL_STATUS)
    writeFileSync(join(env.bin, "launchctl"), "#!/usr/bin/env bash\nexit 0\n")
    const text = (lines: string[]) =>
      lines
        .map((l, i) => `2026-01-02T00:00:0${i}.000Z mcp-relay: ${l}\n`)
        .join("")
    return {
      env,
      look: (log, lately = []) => {
        writeFileSync(join(env.state, "relay-log"), text(log))
        writeFileSync(join(env.state, "relay-log-lately"), text(lately))
        return status(env, "things")
      },
    }
  }
  const RESTART_AGENTS =
    /^Next: deploy\/macos\/update\.sh --instance things --no-pull$/m
  const REFUSED = "agent: rejected a request whose token is not accepted"

  it("names the script to run by its whole path when it is not run from packages/relay", () => {
    const { env, look } = gateway()
    assert.match(look([]).out, /^Next: deploy\/macos\/update\.sh /m)
    const away = spawnSync("bash", [STATUS, "--instance", "things"], {
      cwd: resolve("../.."),
      encoding: "utf8",
      env: {
        PATH: `${env.bin}:/usr/bin:/bin`,
        HOME: env.home,
        STATE: env.state,
        MCP_RELAY_INSTANCES_DIR: env.instances,
      },
    })
    assert.equal(
      /^Next: (.*)$/m.exec(away.stdout)?.[1],
      `${resolve("deploy/macos/update.sh")} --instance things --no-pull`
    )
  })

  it("says that an agent is stuck when it polls but does not answer, until it does", () => {
    const { look } = gateway()
    const well = [
      "upstream eido: connected",
      "upstream eido: 3 tools",
      "upstream things: connected",
      "upstream things: 9 tools",
    ]
    const stuck = [...well, "upstream things: tools/list failed (-32001)"]
    let r = look(stuck)
    assert.equal(r.status, 1, r.out)
    assert.match(
      r.out,
      /^upstream things +stuck: its agent is connected but did not answer the relay, last at 2026-01-02T00:00:04\.000Z; restart the things agent$/m
    )
    assert.match(r.out, /^upstream eido +connected$/m)
    assert.match(r.out, RESTART_AGENTS)

    r = look([...stuck, "upstream things: 9 tools"])
    assert.equal(r.status, 0, r.out)
    assert.match(r.out, /^upstream things +connected$/m)

    r = look([...well, "upstream things: initialize failed (-32603)"])
    assert.match(
      r.out,
      /^upstream things +connected, but its agent answered the relay with an error \(-32603\)/m
    )

    // A listing begun before the agent left ends after it: it is gone, not stuck.
    r = look([
      ...well,
      "upstream things: disconnected",
      "upstream things: tools/list failed (-32001)",
    ])
    assert.match(
      r.out,
      /^upstream things +disconnected: its agent stopped polling/m
    )
  })

  it("says that an agent was refused, and which hash to store, when only one is missing", () => {
    const { look } = gateway()
    const eido = ["upstream eido: connected", "upstream eido: 3 tools"]
    let r = look([...eido, REFUSED], [REFUSED])
    assert.equal(r.status, 1, r.out)
    assert.match(
      r.out,
      /^upstream things +refused: an agent is running, but the relay does not accept its token/m
    )
    assert.match(
      r.out,
      /^Next: deploy\/macos\/install\.sh --instance things --upstream things --agent-token-hash <the SHA-256 the things agent prints>$/m
    )

    // The log does not say whose token it was, so with two missing neither does this.
    r = look([REFUSED], [REFUSED])
    assert.match(
      r.out,
      /^upstream things +not connected, and the relay refused an agent's token .*maybe this one's/m
    )
    assert.match(
      r.out,
      /^upstream eido +not connected, and the relay refused an agent's token/m
    )
    assert.match(r.out, RESTART_AGENTS)

    // Refused long ago, and quiet since: not running.
    r = look([...eido, REFUSED])
    assert.match(
      r.out,
      /^upstream things +not connected since the relay started/m
    )
  })

  it("says that the one agent of a plain relay was refused", () => {
    const env = setup()
    seedPassphrase(env, "things")
    assert.equal(
      install(env, [...THINGS, "--agent-token-hash", HASH]).status,
      0
    )
    writeFileSync(
      join(env.state, "relay-log-lately"),
      `2026-01-02T00:00:00.000Z mcp-relay: ${REFUSED}\n`
    )
    const r = status(env, "things")
    assert.match(
      r.out,
      /^agent +refused: the relay did not accept an agent's token/m
    )
  })

  it("says that it could not look at Funnel when Tailscale fails, and leaves the public URL to decide", () => {
    const { env, look } = gateway()
    writeFileSync(join(env.state, "funnel-fails"), "")
    const r = look(["upstream things: connected", "upstream eido: connected"])
    assert.match(
      r.out,
      /^Tailscale Funnel +could not look; see: tailscale funnel status$/m
    )
    assert.doesNotMatch(r.out, /Next:/)
    assert.equal(r.status, 0, r.out)
  })

  it("puts a disk with no room before any other command, without calling the relay down", () => {
    const { env, look } = gateway()
    const well = ["upstream things: connected", "upstream eido: connected"]
    writeFileSync(join(env.state, "room"), "2000000")
    const r = look(well)
    assert.match(r.out, /^Mac disk +only 2\.0 GB left/m)
    assert.match(r.out, /^Next: free up some disk space on this Mac$/m)
    assert.equal(r.status, 0, r.out)
    assert.match(look([]).out, /^Next: free up some disk space on this Mac$/m)
    rmSync(join(env.state, "room"))
    assert.doesNotMatch(look(well).out, /Mac disk/)
  })

  it("lists no upstreams for a relay with one agent", () => {
    const env = setup()
    seedPassphrase(env, "things")
    assert.equal(
      install(env, [...THINGS, "--agent-token-hash", HASH]).status,
      0
    )
    writeFileSync(join(env.state, "funnel"), FUNNEL_STATUS)
    const r = status(env, "things")
    assert.doesNotMatch(r.out, /upstream/)
  })
})

const sha256 = (text: string): string =>
  createHash("sha256").update(text).digest("hex")

/** What the calls did with the image and the container, without their prefixes. */
const composed = (calls: string[]): string[] =>
  calls
    .filter((c) => / compose .* (build|up -d.*)$/.test(c))
    .map((c) => c.replace(/^.*compose\.yaml /, ""))

/** Things installed and running from `env.repo`. */
function installed(): Env {
  const env = setup()
  seedPassphrase(env, "things")
  const r = install(env, [...THINGS, "--agent-token-hash", HASH])
  assert.equal(r.status, 0, r.out)
  return env
}

const text = (...path: string[]): string => readFileSync(join(...path), "utf8")
const plistOf = (env: Env, instance: string): string =>
  join(
    env.home,
    `Library/LaunchAgents/com.mac-mcp-relay.${instance}.colima.plist`
  )

describe("deploy/macos/install.sh, the bundle", () => {
  it("installs the packages only when missing or older than the lockfile, and builds before anything else", () => {
    const env = setup()
    seedPassphrase(env, "things")
    const first = install(env, [...THINGS, "--agent-token-hash", HASH])
    assert.deepEqual(first.calls.slice(0, 2), [
      `pnpm install --frozen-lockfile in ${env.repo}`,
      `pnpm --filter @eido/relay build in ${env.repo}`,
    ])
    const pnpm = (calls: string[]) => calls.filter((c) => c.startsWith("pnpm "))
    assert.deepEqual(pnpm(install(env, ["--instance", "things"]).calls), [
      `pnpm --filter @eido/relay build in ${env.repo}`,
    ])
    const later = new Date(Date.now() + 60_000)
    utimesSync(join(env.repo, "pnpm-lock.yaml"), later, later)
    const pulled = install(env, ["--instance", "things"])
    assert.equal(pnpm(pulled.calls).length, 2, pulled.calls.join("\n"))
    // A lockfile change that leaves the bundle alone restarts nothing.
    assert.deepEqual(composed(pulled.calls), ["up -d"])
  })

  it("leaves the running relay untouched when the bundle does not build", () => {
    for (const how of ["build-fails", "build-writes-nothing"]) {
      const env = installed()
      const files = () => [
        text(env.instances, "things", "host.env"),
        text(env.instances, "things", "relay.env"),
        text(plistOf(env, "things")),
        text(env.state, "running-things"),
      ]
      const before = files()
      writeFileSync(join(env.state, how), "")
      const r = install(env, [
        "--instance",
        "things",
        "--service-name",
        "Other",
      ])
      assert.notEqual(r.status, 0, how)
      assert.match(r.out, /nothing that runs was touched/, how)
      // The bundle of the last build is still there to be picked up; it must not be.
      assert.deepEqual(
        r.calls,
        [`pnpm --filter @eido/relay build in ${env.repo}`],
        how
      )
      assert.deepEqual(files(), before, how)
    }
  })

  it("builds the image and restarts only when the bundle, an image file or a setting changed", () => {
    const env = installed()
    const again = () => composed(install(env, ["--instance", "things"]).calls)
    assert.deepEqual(again(), ["up -d"])

    writeFileSync(join(env.state, "checkout-version"), "v2\n")
    assert.deepEqual(again(), ["build", "up -d --force-recreate"])

    for (const file of ["Dockerfile", "compose.yaml"]) {
      const path = join(scripts(env.repo), file)
      writeFileSync(path, `${text(path)}# changed\n`)
      assert.deepEqual(again(), ["build", "up -d --force-recreate"], file)
    }

    assert.deepEqual(
      composed(
        install(env, ["--instance", "things", "--service-name", "Other"]).calls
      ),
      ["up -d --force-recreate"]
    )
  })

  it("records the hash of the bundle that runs, also after going back", () => {
    const env = installed()
    const recorded = () =>
      /^BUNDLE=(.*)$/m.exec(text(env.instances, "things", "host.env"))?.[1]
    assert.equal(recorded(), sha256("v1\n"))

    writeFileSync(join(env.state, "checkout-version"), "v2\n")
    writeFileSync(join(env.state, "broken"), "v2\n")
    assert.notEqual(install(env, ["--instance", "things"]).status, 0)
    assert.equal(recorded(), sha256("v1\n"))

    rmSync(join(env.state, "broken"))
    assert.equal(install(env, ["--instance", "things"]).status, 0)
    assert.equal(recorded(), sha256("v2\n"))
  })

  it("is what update.sh builds from, never the bundle left from before", () => {
    const env = installed()
    writeFileSync(join(env.state, "checkout-version"), "v2\n")
    const res = spawnSync(
      "bash",
      [join(scripts(env.repo), "update.sh"), "--no-pull"],
      {
        encoding: "utf8",
        env: {
          PATH: `${env.bin}:/usr/bin:/bin`,
          HOME: env.home,
          STATE: env.state,
          MCP_RELAY_INSTANCES_DIR: env.instances,
          MMR_CHECK_WAIT_SECS: "0",
          MMR_UPDATE_STATUS: "/usr/bin/true",
        },
      }
    )
    assert.equal(res.status, 0, res.stdout + res.stderr)
    assert.equal(text(env.state, "running-things"), "v2\n")
  })
})

describe("deploy/macos/install.sh and eido's own versions", () => {
  it("refuses to run from a version eido installed, by either of its paths", () => {
    const env = setup()
    seedPassphrase(env, "things")
    const app = join(env.root, "app")
    const version = join(app, "versions", "a".repeat(40))
    checkout(version)
    symlinkSync(`versions/${"a".repeat(40)}`, join(app, "current"))
    for (const repo of [version, join(app, "current")]) {
      const r = install(env, [...THINGS, "--agent-token-hash", HASH], { repo })
      assert.notEqual(r.status, 0, repo)
      assert.match(r.out, /run this from your eido checkout/, repo)
      assert.deepEqual(r.calls, [], repo)
    }
    assert.equal(existsSync(plistOf(env, "things")), false)
  })

  it("keeps the LaunchAgent's path valid while eido switches versions and removes old ones", () => {
    const env = installed()
    const app = join(env.root, "app")
    const [old, next] = ["a".repeat(40), "b".repeat(40)]
    for (const v of [old, next]) checkout(join(app, "versions", v))
    symlinkSync(`versions/${old}`, join(app, "current"))
    rmSync(join(app, "current"))
    symlinkSync(`versions/${next}`, join(app, "current"))
    rmSync(join(app, "versions", old), { recursive: true })

    const watchdog = /<string>([^<]*relay-watchdog\.sh)<\/string>/.exec(
      text(plistOf(env, "things"))
    )?.[1]
    assert.equal(watchdog, join(scripts(env.repo), "relay-watchdog.sh"))
    assert.ok(existsSync(watchdog))
  })
})

describe("deploy/macos/install.sh, moving over from another checkout", () => {
  const RELAY_ENV = [
    "MCP_RELAY_PUBLIC_URL=https://macbook.tail1234.ts.net",
    // Turned off by the owner: a move must not turn it on again.
    "MCP_RELAY_ALLOWED_CLIENTS=",
    "MCP_RELAY_SERVICE_NAME=this Mac",
    "MCP_RELAY_ON_MAC=1",
    "MCP_RELAY_UPSTREAMS=things,eido",
    "MCP_RELAY_UPSTREAM_THINGS_LABEL=Things",
    "MCP_RELAY_UPSTREAM_EIDO_LABEL=eido",
    "",
  ].join("\n")
  const HOST_ENV =
    "PUBLIC_PORT=27481\nAGENT_PORT=23917\nFUNNEL_PORT=443\nDEPLOYED=0ld\n"

  /** A gateway as the old mac-mcp-relay checkout installed it, running. */
  function oldInstall(): { env: Env; old: string; snapshot: () => string[] } {
    const env = setup()
    const old = join(env.root, "mac-mcp-relay", "deploy", "macos")
    mkdirSync(join(old, "instances", "mac"), { recursive: true })
    mkdirSync(join(old, "instances", "eido"), { recursive: true })
    const files: [string, string][] = [
      ["mac/host.env", HOST_ENV],
      ["mac/relay.env", RELAY_ENV],
      ["mac/watchdog.state", "FUNNEL=1\n"],
      ["eido/host.env", "PUBLIC_PORT=27491\nAGENT_PORT=23927\n"],
      ["eido/taken-over-by", "mac\n"],
    ]
    for (const [file, body] of files)
      writeFileSync(join(old, "instances", file), body)
    mkdirSync(join(env.home, "Library/LaunchAgents"), { recursive: true })
    writeFileSync(
      plistOf(env, "mac"),
      `<array>\n\t<string>/bin/bash</string>\n\t<string>${old}/relay-watchdog.sh</string>\n</array>\n`
    )
    writeFileSync(join(env.state, "vm-mac-relay"), "")
    writeFileSync(join(env.state, "running-mac"), "old\n")
    seedPassphrase(env, "mac")
    for (const u of ["things", "eido"])
      writeFileSync(
        join(env.state, `cred-mac-relay-credentials-agent-token-hash.${u}`),
        `${HASH}\n`
      )
    const snapshot = () => [
      ...files.map(([file]) => text(old, "instances", file)),
      text(plistOf(env, "mac")),
    ]
    return { env, old, snapshot }
  }

  const harmless = (calls: string[]): void =>
    assert.deepEqual(
      calls.filter((c) =>
        /colima (start|stop|delete)|volume rm| down|cat >|rm -f \/var/.test(c)
      ),
      []
    )

  it("keeps the VM, volumes, credentials and settings, repoints the LaunchAgent and leaves the old checkout", () => {
    const { env, old, snapshot } = oldInstall()
    const before = snapshot()
    const r = install(env, ["--instance", "mac"])
    assert.equal(r.status, 0, r.out)
    assert.match(r.out, /moving relay mac here from/)
    harmless(r.calls)
    assert.equal(text(env.instances, "mac", "relay.env"), RELAY_ENV)
    assert.match(
      text(env.instances, "mac", "host.env"),
      /^PUBLIC_PORT=27481\nAGENT_PORT=23917\nFUNNEL_PORT=443\nBUNDLE=/
    )
    assert.equal(text(env.instances, "mac", "watchdog.state"), "FUNNEL=1\n")
    assert.equal(text(env.instances, "eido", "taken-over-by"), "mac\n")
    assert.ok(
      text(plistOf(env, "mac")).includes(
        `<string>${scripts(env.repo)}/relay-watchdog.sh</string>`
      )
    )
    assert.deepEqual(snapshot().slice(0, -1), before.slice(0, -1))
    assert.ok(existsSync(join(old, "instances", "mac", "host.env")))
    // The old image holds the old build, so the container is replaced once.
    assert.deepEqual(composed(r.calls), ["build", "up -d --force-recreate"])
    assert.deepEqual(composed(install(env, ["--instance", "mac"]).calls), [
      "up -d",
    ])
  })

  it("shows the whole move with DRY_RUN=1 and changes nothing", () => {
    const { env, old, snapshot } = oldInstall()
    const before = snapshot()
    const r = install(env, ["--instance", "mac"], { dryRun: true })
    assert.equal(r.status, 0, r.out)
    for (const line of [
      "+ pnpm --filter @eido/relay build",
      `moving relay mac here from ${old}`,
      `+ read the settings in ${old}/instances/mac`,
      `+ point LaunchAgent com.mac-mcp-relay.mac.colima at ${scripts(env.repo)}/relay-watchdog.sh`,
      "a gateway for things,eido",
      "compose.yaml build",
    ])
      assert.ok(r.out.includes(line), `${line}\n${r.out}`)
    assert.deepEqual(snapshot(), before)
    assert.equal(existsSync(join(env.instances, "mac")), false)
    assert.deepEqual(
      r.calls.filter((c) => c.startsWith("pnpm ")),
      []
    )
  })

  it("goes back to the old version and the old LaunchAgent when the new one does not answer", () => {
    const { env, snapshot } = oldInstall()
    const before = snapshot()
    writeFileSync(join(env.state, "broken"), "v1\n")
    const r = install(env, ["--instance", "mac"])
    assert.notEqual(r.status, 0)
    assert.match(r.out, /kept the old version, which is running now/)
    assert.match(r.out, /stays installed from .*mac-mcp-relay/)
    assert.equal(text(env.state, "running-mac"), "old\n")
    assert.deepEqual(snapshot(), before)
  })

  it("puts the old LaunchAgent back when the move stops for any other reason", () => {
    const { env, snapshot } = oldInstall()
    const before = snapshot()
    rmSync(join(env.state, "cred-mac-relay-credentials-agent-token-hash.eido"))
    const r = install(env, ["--instance", "mac"])
    assert.notEqual(r.status, 0)
    assert.match(r.out, /no agent token hash for upstream eido/)
    assert.deepEqual(snapshot(), before)
  })
})
