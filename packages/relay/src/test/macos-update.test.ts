/**
 * deploy/macos/update.sh: one command that pulls the relay and its agents'
 * checkouts, rebuilds the relay and updates each agent. Stand-ins replace git,
 * pnpm, install.sh, relay-status.sh, uname and id; nothing here touches macOS.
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
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const UPDATE = resolve("deploy/macos/update.sh")
const REPO = resolve("../..")

// Every stand-in logs to $STATE/calls. git keeps a HEAD per checkout in
// $STATE/head-<n>, and a pull moves it on when $STATE/moves-<n> exists.
const STUBS: Record<string, string> = {
  git: `#!/usr/bin/env bash
dir="$2"; key="$(printf '%s' "$dir" | cksum | cut -d' ' -f1)"
printf 'git %s %s\\n' "$dir" "$3" >>"$STATE/calls"
case "$3" in
  rev-parse) cat "$STATE/head-$key" 2>/dev/null || echo aaaaaaaaaaaa ;;
  pull)
    [[ -f "$STATE/fail-pull" ]] && grep -qx "$dir" "$STATE/fail-pull" && exit 1
    if [[ -f "$STATE/moves" ]] && grep -qx "$dir" "$STATE/moves"; then echo bbbbbbbbbbbb >"$STATE/head-$key"; fi ;;
esac
exit 0
`,
  pnpm: `#!/usr/bin/env bash
printf 'pnpm %s in %s\\n' "$*" "$PWD" >>"$STATE/calls"
`,
  install: `#!/usr/bin/env bash
printf 'install %s\\n' "$*" >>"$STATE/calls"
[[ -t 0 ]] && echo "install: stdin is a terminal" >>"$STATE/calls"
exit 0
`,
  status: `#!/usr/bin/env bash
printf 'status %s\\n' "$*" >>"$STATE/calls"
n="$(cat "$STATE/status-fails" 2>/dev/null || echo 0)"
if (( n > 0 )); then echo $((n - 1)) >"$STATE/status-fails"; echo "upstream eido  not connected"; exit 1; fi
echo "upstream eido  connected"
`,
  uname: "#!/usr/bin/env bash\necho Darwin\n",
  id: "#!/usr/bin/env bash\necho 501\n",
}

const UPDATE_AGENT = `#!/usr/bin/env bash
printf 'update-agent\\n' >>"$STATE/calls"
`

interface Env {
  root: string
  state: string
  bin: string
  things: string
  instances: string
}

const roots: string[] = []
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true })
})

function setup(upstreams = "things,eido"): Env {
  const root = mkdtempSync(join(tmpdir(), "mmr-update-"))
  roots.push(root)
  const env: Env = {
    root,
    state: join(root, "state"),
    bin: join(root, "bin"),
    things: join(root, "things-mcp-server"),
    instances: join(root, "instances"),
  }
  for (const d of [
    env.state,
    env.bin,
    join(env.things, "deploy", "macos"),
    join(env.instances, "mac"),
  ])
    mkdirSync(d, { recursive: true })
  for (const [name, body] of Object.entries(STUBS)) {
    writeFileSync(join(env.bin, name), body)
    chmodSync(join(env.bin, name), 0o755)
  }
  const agent = join(env.things, "deploy", "macos", "update-agent.sh")
  writeFileSync(agent, UPDATE_AGENT)
  chmodSync(agent, 0o755)
  writeFileSync(
    join(env.instances, "mac", "host.env"),
    "PUBLIC_PORT=27481\nAGENT_PORT=23917\n"
  )
  writeFileSync(
    join(env.instances, "mac", "relay.env"),
    `MCP_RELAY_UPSTREAMS=${upstreams}\n`
  )
  return env
}

function update(
  env: Env,
  args: string[] = []
): { status: number | null; out: string; calls: string[] } {
  const res = spawnSync("bash", [UPDATE, "--things", env.things, ...args], {
    encoding: "utf8",
    env: {
      PATH: `${env.bin}:/usr/bin:/bin`,
      HOME: env.root,
      STATE: env.state,
      MCP_RELAY_INSTANCES_DIR: env.instances,
      GIT: join(env.bin, "git"),
      PNPM: join(env.bin, "pnpm"),
      MMR_UPDATE_INSTALL: join(env.bin, "install"),
      MMR_UPDATE_STATUS: join(env.bin, "status"),
      MMR_STATUS_WAIT_SECS: "0",
    },
  })
  const file = join(env.state, "calls")
  const calls = existsSync(file)
    ? readFileSync(file, "utf8").trim().split("\n")
    : []
  return { status: res.status, out: res.stdout + res.stderr, calls }
}

const verbs = (calls: string[]): string[] =>
  calls.map((c) =>
    c.startsWith("git ")
      ? `git ${c.split(" ").at(-1)} ${c.split(" ")[1]}`
      : (c.split(" ")[0] ?? "")
  )

describe("deploy/macos/update.sh", () => {
  it("pulls every checkout, then rebuilds the relay, then updates each agent, then checks", () => {
    const env = setup()
    const r = update(env)
    assert.equal(r.status, 0, r.out)
    const v = verbs(r.calls)
    const pulls = v.filter((c) => c.startsWith("git pull"))
    assert.deepEqual(pulls, [`git pull ${REPO}`, `git pull ${env.things}`])
    const lastPull = v.lastIndexOf(`git pull ${env.things}`)
    const install = v.indexOf("install")
    const agent = v.indexOf("update-agent")
    const pnpm = v.indexOf("pnpm")
    const status = v.indexOf("status")
    assert.ok(
      lastPull < install && install < agent && agent < pnpm && pnpm < status,
      v.join("\n")
    )
    assert.ok(r.calls.includes("install --instance mac"), r.calls.join("\n"))
    assert.ok(
      r.calls.includes(`pnpm stack:update in ${REPO}`),
      r.calls.join("\n")
    )
    assert.ok(!r.calls.some((c) => c.includes("stdin is a terminal")))
  })

  it("restarts nothing when a pull fails", () => {
    const env = setup()
    writeFileSync(join(env.state, "fail-pull"), `${env.things}\n`)
    const r = update(env)
    assert.notEqual(r.status, 0)
    assert.match(
      r.out,
      /things-mcp-server: git pull failed .*nothing was restarted/
    )
    assert.ok(
      !r.calls.some((c) => /^(install|update-agent|pnpm|status)/.test(c)),
      r.calls.join("\n")
    )
  })

  it("runs the pulled copy of itself when the relay checkout changed, pulling it once", () => {
    const env = setup()
    writeFileSync(join(env.state, "moves"), `${REPO}\n`)
    const r = update(env)
    assert.equal(r.status, 0, r.out)
    const pulls = verbs(r.calls).filter((c) => c.startsWith("git pull"))
    assert.deepEqual(pulls, [`git pull ${REPO}`, `git pull ${env.things}`])
    assert.match(r.out, /eido: aaaaaaa -> bbbbbbb/)
  })

  it("with --no-pull, rebuilds and restarts without touching git", () => {
    const env = setup()
    const r = update(env, ["--no-pull"])
    assert.equal(r.status, 0, r.out)
    assert.ok(!r.calls.some((c) => c.startsWith("git ")), r.calls.join("\n"))
    assert.ok(r.calls.includes("install --instance mac"))
  })

  it("waits for the agents to reconnect before it reports", () => {
    const env = setup()
    writeFileSync(join(env.state, "status-fails"), "2\n")
    const r = update(env, ["--no-pull"])
    assert.equal(r.status, 0, r.out)
    assert.equal(r.calls.filter((c) => c.startsWith("status")).length, 3)
    assert.match(r.out, /upstream eido +connected/)
  })

  it("fails when an agent's checkout is missing, after updating the rest", () => {
    const env = setup()
    rmSync(env.things, { recursive: true })
    const r = update(env, ["--no-pull"])
    assert.notEqual(r.status, 0)
    assert.match(r.out, /things: no update-agent\.sh in/)
    assert.ok(r.calls.includes(`pnpm stack:update in ${REPO}`))
  })

  it("has no --eido any more, and says what to run instead", () => {
    const env = setup()
    const r = update(env, ["--eido", "/somewhere"])
    assert.notEqual(r.status, 0)
    assert.equal(
      r.out,
      `update: --eido is gone: eido and the relay are one checkout; run ${REPO}/packages/relay/deploy/macos/update.sh\n`
    )
    assert.deepEqual(r.calls, [])
  })

  it("only updates the agents the relay fronts", () => {
    const env = setup("things")
    const r = update(env, ["--no-pull"])
    assert.equal(r.status, 0, r.out)
    assert.ok(r.calls.includes("update-agent"))
    assert.ok(!r.calls.some((c) => c.startsWith("pnpm")))
  })
})
