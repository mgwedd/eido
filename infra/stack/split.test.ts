// Split mode (#779): the owner's stack runs web and the supervisor; the gate and core are the
// plane's LaunchDaemons (infra/host/plane.ts), reported but never started or stopped from here.
import { describe, expect, it } from "vitest"

import { validateStackJobStatus, validateStackError } from "@eido/schemas"

import { main } from "./cli.ts"
import { buildStackConfig, planeOf, type ConfigInput } from "./config.ts"
import {
  describePlaneDaemon,
  planeDaemon,
  planeHealth,
  planePlistPath,
} from "./plane-status.ts"
import type { RunResult } from "./ports.ts"
import { apiSettingProblem } from "./settings.ts"
import { createSupervisor, type SupervisorDeps } from "./supervisor.ts"
import { harness } from "../llama/test-support.ts"
import { KEYCHAIN, RUN, SETTINGS, STACK, world } from "./test-support.ts"

const HOST = "node.example.ts.net"
const SPLIT = { EIDO_GATE_KEYCHAIN_PATH: KEYCHAIN, EIDO_STACK_PLANE: "split" }
const LOGS = "see the log under /Library/Logs/Eido"

const input = (overrides: Partial<ConfigInput> = {}): ConfigInput => ({
  mode: "prod",
  platform: "darwin",
  env: {},
  home: "/home/u",
  repoRoot: "/repo",
  nodePath: "/bin/node",
  tailnetHost: HOST,
  ...overrides,
})

const names = (config: ReturnType<typeof buildStackConfig>) =>
  config.processes.map((spec) => spec.name)

describe("planeOf", () => {
  it("is single when unset or empty, split when asked, and refuses anything else", () => {
    expect(planeOf({})).toBe("single")
    expect(planeOf({ EIDO_STACK_PLANE: "" })).toBe("single")
    expect(planeOf({ EIDO_STACK_PLANE: "split" })).toBe("split")
    expect(() => planeOf({ EIDO_STACK_PLANE: "both" })).toThrow(
      'EIDO_STACK_PLANE must be single or split, not "both"'
    )
  })
})

describe("buildStackConfig in split mode", () => {
  it("returns web and no gate or core process", () => {
    const config = buildStackConfig(input({ plane: "split" }))
    expect(config.plane).toBe("split")
    expect(names(config)).toEqual(["web"])
  })

  it("keeps the gate and core ports, and points web at the gate's", () => {
    const config = buildStackConfig(
      input({ plane: "split", env: { EIDO_GATE_PHONE_PORT: "9100" } })
    )
    expect(config.ports).toEqual({ web: 3000, core: 8789, gate: 9100 })
    expect(config.processes[0]?.env).toEqual({
      EIDO_TAILNET_HOST: HOST,
      EIDO_WEB_DIST_DIR: ".next-live",
      EIDO_GATE_PHONE_HOST: "127.0.0.1",
      EIDO_GATE_PHONE_PORT: "9100",
    })
  })

  it("makes no data dir for the plane's gate and core", () => {
    const split = buildStackConfig(input({ plane: "split" }))
    const single = buildStackConfig(input())
    expect(single.privateDirs).toContain(`${STACK}/gate`)
    expect(split.privateDirs).toEqual([
      split.stackDir,
      split.runDir,
      split.logDir,
    ])
  })

  it("refuses off macOS, where there is no plane", () => {
    expect(() =>
      buildStackConfig(input({ plane: "split", platform: "linux" }))
    ).toThrow(
      "EIDO_STACK_PLANE=split needs the macOS plane split (#70); there is none on this platform"
    )
  })

  it("leaves single mode with all three, and gives web no gate address", () => {
    const config = buildStackConfig(input())
    expect(config.plane).toBe("single")
    expect(names(config)).toEqual(["gate", "core", "web"])
    expect(config.processes[2]?.env).toEqual({
      EIDO_TAILNET_HOST: HOST,
      EIDO_WEB_DIST_DIR: ".next-live",
    })
  })

  it("ignores EIDO_STACK_PLANE in its env: the plane generator still gets the gate and core", () => {
    const config = buildStackConfig(
      input({ env: { EIDO_STACK_PLANE: "split" } })
    )
    expect(names(config)).toEqual(["gate", "core", "web"])
  })
})

describe("EIDO_STACK_PLANE as a setting", () => {
  it("is refused by the settings endpoint, which cannot move the gate", () => {
    expect(apiSettingProblem("EIDO_STACK_PLANE", "split")).toBe(
      "EIDO_STACK_PLANE cannot be changed through the settings endpoint; run the setup command on this machine"
    )
  })

  it("fails the file load on a value that is neither single nor split", async () => {
    const w = world({ settings: { text: "EIDO_STACK_PLANE=both\n" } })
    expect(await main(["status", "--no-serve"], w.deps)).toBe(1)
    expect(w.err).toEqual([
      `FAIL: ${SETTINGS}: EIDO_STACK_PLANE must be single or split, not "both"`,
    ])
  })
})

const run = (code: number, stdout = ""): RunResult => ({
  code,
  stdout,
  stderr: "",
})

describe("planeDaemon", () => {
  const gone = run(113)

  it("asks launchd for the system domain's label", async () => {
    const asked: (readonly string[])[] = []
    await planeDaemon("gate", {
      exec: (_command, args) => {
        asked.push(args)
        return Promise.resolve(gone)
      },
      exists: () => false,
    })
    expect(asked).toEqual([["print", "system/com.eido.plane.gate"]])
  })

  it("reads a running job's pid", async () => {
    const daemon = await planeDaemon("core", {
      exec: () => Promise.resolve(run(0, "\tstate = running\n\tpid = 612\n")),
      exists: () => false,
    })
    expect(daemon).toEqual({ state: "running", pid: 612 })
    expect(describePlaneDaemon("core", daemon)).toBe(
      "com.eido.plane.core is running (pid 612)"
    )
  })

  it("reports a loaded job that is not running with its state and last exit", async () => {
    const daemon = await planeDaemon("gate", {
      exec: () =>
        Promise.resolve(
          run(0, "\tstate = spawn scheduled\n\tlast exit code = 78\n")
        ),
      exists: () => false,
    })
    expect(describePlaneDaemon("gate", daemon)).toBe(
      `com.eido.plane.gate is loaded but not running (state spawn scheduled, last exit code 78); ${LOGS}`
    )
  })

  it("tells a plist that launchd does not know from no plist at all", async () => {
    const probe = (installed: boolean) => ({
      exec: () => Promise.resolve(gone),
      exists: (path: string) =>
        installed &&
        path === "/Library/LaunchDaemons/com.eido.plane.gate.plist",
    })
    expect(planePlistPath("gate")).toBe(
      "/Library/LaunchDaemons/com.eido.plane.gate.plist"
    )
    expect(await planeDaemon("gate", probe(true))).toEqual({
      state: "not-loaded",
    })
    expect(await planeDaemon("gate", probe(false))).toEqual({
      state: "missing",
    })
  })
})

describe("planeHealth", () => {
  const config = buildStackConfig(input({ plane: "split" }))

  it("asks the daemon's health URL on its port and returns the status", async () => {
    const asked: string[] = []
    const status = await planeHealth("core", config, (url) => {
      asked.push(url)
      return Promise.resolve({ status: 503, text: () => Promise.resolve("") })
    })
    expect(asked).toEqual(["http://127.0.0.1:8789/connectors/health"])
    expect(status).toBe(503)
  })

  it("is undefined when nothing answers", async () => {
    expect(
      await planeHealth("gate", config, () =>
        Promise.reject(new Error("ECONNREFUSED"))
      )
    ).toBeUndefined()
  })
})

describe("stack commands in split mode", () => {
  it("prod starts web alone, with the gate's address, and makes no gate or core dir", async () => {
    const w = world({
      env: SPLIT,
      plane: { gate: "running", core: "running" },
    })
    expect(await main(["prod", "--background", "--no-serve"], w.deps)).toBe(0)
    expect(w.procs.map((p) => p.spec.name)).toEqual(["web"])
    expect(w.procs[0]?.spec.env["EIDO_GATE_PHONE_PORT"]).toBe("8791")
    expect(w.dirs).toContain(RUN)
    expect(w.dirs).not.toContain(`${STACK}/gate`)
    expect(w.dirs).not.toContain(`${STACK}/core`)
  })

  it("takes split from stack.env as well as from the environment", async () => {
    const w = world({
      settings: { text: "EIDO_STACK_PLANE=split\n" },
      plane: { gate: "running", core: "running" },
    })
    await main(["prod", "--background", "--no-serve"], w.deps)
    expect(w.procs.map((p) => p.spec.name)).toEqual(["web"])
  })

  it("status reports each plane daemon, its port and health, and exits 1 when one is down", async () => {
    const w = world({
      env: SPLIT,
      plane: { gate: "running", core: "waiting", parser: "running" },
    })
    await main(["prod", "--background", "--no-serve"], w.deps)
    w.out.length = 0
    expect(await main(["status", "--no-serve"], w.deps)).toBe(1)
    expect(w.out.slice(0, 4)).toEqual([
      "gate: com.eido.plane.gate is running (pid 4242); 127.0.0.1:8791 health answers 200",
      `core: com.eido.plane.core is loaded but not running (state waiting, last exit code 78); ${LOGS}; 127.0.0.1:8789 health no answer`,
      "parser: com.eido.plane.parser is running (pid 4242)",
      "web: running (pid 1000, prod); 127.0.0.1:3000 listener pid 1000 (node); health answers 204",
    ])
  })

  it("status exits 0 when the three daemons are running and web answers", async () => {
    const w = world({
      env: SPLIT,
      plane: { gate: "running", core: "running", parser: "running" },
    })
    await main(["prod", "--background", "--no-serve"], w.deps)
    expect(await main(["status", "--no-serve"], w.deps)).toBe(0)
  })

  it("status says a daemon that is not installed is missing", async () => {
    const w = world({ env: SPLIT, plane: { core: "not-loaded" } })
    await main(["status", "--no-serve"], w.deps)
    expect(w.out[0]).toBe(
      "gate: com.eido.plane.gate is not installed; apply the plane script first (infra/plane-split.md); 127.0.0.1:8791 health no answer"
    )
    expect(w.out[1]).toBe(
      "core: com.eido.plane.core is installed but not loaded; run the plane script again (infra/plane-split.md); 127.0.0.1:8789 health no answer"
    )
  })

  it.each([
    [
      "not installed",
      undefined,
      "parser: com.eido.plane.parser is not installed; apply the plane script first (infra/plane-split.md)",
    ],
    [
      "installed but not loaded",
      "not-loaded",
      "parser: com.eido.plane.parser is installed but not loaded; run the plane script again (infra/plane-split.md)",
    ],
    [
      "loaded but stopped",
      "waiting",
      `parser: com.eido.plane.parser is loaded but not running (state waiting, last exit code 78); ${LOGS}`,
    ],
  ] as const)(
    "status names the parser daemon when it is %s, and exits 1",
    async (_case, parser, line) => {
      const w = world({
        env: SPLIT,
        plane: { gate: "running", core: "running", parser },
      })
      await main(["prod", "--background", "--no-serve"], w.deps)
      w.out.length = 0
      expect(await main(["status", "--no-serve"], w.deps)).toBe(1)
      expect(w.out).toContain(line)
    }
  )

  it("stop ends web, leaves the plane's daemons alone and says so", async () => {
    const w = world({
      env: SPLIT,
      plane: { gate: "running", core: "running" },
    })
    await main(["prod", "--background", "--no-serve"], w.deps)
    w.out.length = 0
    expect(await main(["stop"], w.deps)).toBe(0)
    expect(w.procs.every((p) => !p.alive)).toBe(true)
    expect(w.out).toContain(
      "Split mode: the plane's gate, core and parser (com.eido.plane.gate, com.eido.plane.core, com.eido.plane.parser) are not stopped by this command."
    )
    expect(w.launchctlCalls.every((call) => call.startsWith("print"))).toBe(
      true
    )
  })

  it("stop also ends a gate and core left running from single mode, which would hold the plane's ports", async () => {
    const w = world({ plane: { gate: "running", core: "running" } })
    await main(["prod", "--background", "--no-serve"], w.deps)
    expect(w.procs.map((p) => p.spec.name)).toEqual(["gate", "core", "web"])
    w.out.length = 0
    const split = { ...w.deps, env: { ...w.deps.env, ...SPLIT } }
    expect(await main(["stop"], split)).toBe(0)
    expect(w.out.slice(0, 3)).toEqual([
      "web: stopped (pid 1002)",
      "core: stopped (pid 1001)",
      "gate: stopped (pid 1000)",
    ])
    expect(w.procs.every((p) => !p.alive)).toBe(true)
    expect([...w.files.keys()].filter((k) => k.endsWith(".pid"))).toEqual([])
  })

  const MARKER = "/Library/Application Support/Eido/app/.plane-commit"

  const restarted = async (head: string | undefined, applied?: string) => {
    const w = world({
      env: { ...SPLIT, USER: "owner" },
      plane: { gate: "running", core: "running" },
      ...(head === undefined ? {} : { head }),
    })
    if (applied !== undefined) w.files.set(MARKER, applied)
    await main(["prod", "--background", "--no-serve"], w.deps)
    const code = await main(["restart"], w.deps)
    const alive = w.procs.filter((p) => p.alive).map((p) => p.spec.name)
    return { code, alive, err: w.err }
  }

  it("restart exits 0 when the plane was applied from the checkout's commit", async () => {
    expect(await restarted("abc123", "abc123\n")).toEqual({
      code: 0,
      alive: ["web"],
      err: [],
    })
  })

  it.each([
    ["was applied from another commit", "abc123", "def456\n"],
    ["has no commit marker", "abc123", undefined],
    ["cannot be compared, git failing", undefined, "abc123\n"],
  ])(
    "restart exits 1 naming the plane update when the plane %s",
    async (_case, head, applied) => {
      const result = await restarted(head, applied)
      expect(result.code).toBe(1)
      expect(result.alive).toEqual(["web"])
      expect(result.err).toEqual([
        expect.stringMatching(
          /^NOT updated: the plane's gate and core .* infra\/host\/bin\.ts plane plan > ~\/eido-plane\.sh, read it, then sudo sh ~\/eido-plane\.sh/
        ),
      ])
    }
  )

  it("refuses bootstrap, which installs a stack under the owner's own account", async () => {
    const w = world({ env: SPLIT })
    expect(await main(["bootstrap"], w.deps)).toBe(1)
    expect(w.err).toEqual([
      "stack:bootstrap installs and starts a gate and core under your own account, and EIDO_STACK_PLANE=split runs them as LaunchDaemons under _eidogate and _eidodata. Follow infra/plane-split.md, then run pnpm stack:setup and pnpm stack:gate enrol-code.",
    ])
    expect(w.interactive).toEqual([])
  })
})

describe("stack:gate in split mode", () => {
  const OWNER = { ...SPLIT, USER: "owner" }
  const GATE_DIR = "/Library/Application Support/Eido/app/packages/gate"
  const NODE_ARGS = [
    "--disable-warning=ExperimentalWarning",
    "--import",
    "./src/ts-hooks.ts",
  ]
  const asGate = (env: string[], script: string, ...rest: string[]) => [
    "-u",
    "_eidogate",
    "--",
    "/bin/sh",
    "-c",
    'cd "$1" && shift && exec /usr/bin/env -i "$@"',
    "sh",
    GATE_DIR,
    ...env,
    "/bin/node",
    ...NODE_ARGS,
    script,
    ...rest,
  ]

  it("issues the enrolment code from the plane's gate: sudo as _eidogate, its control socket, a cleared environment", async () => {
    const w = world({ env: OWNER })
    expect(await main(["gate", "enrol-code"], w.deps)).toBe(0)
    expect(w.interactive).toEqual([
      {
        command: "/usr/bin/sudo",
        args: asGate(
          [
            "EIDO_GATE_DATA_DIR=/Library/Application Support/Eido/gate",
            "EIDO_GATE_CONTROL_SOCKET=/Library/Application Support/Eido/run/gate-control.sock",
            "HOME=/Library/Application Support/Eido/home/gate",
            "PATH=/usr/bin:/bin:/usr/sbin:/sbin",
          ],
          "./src/enrol-code.ts"
        ),
        options: undefined,
      },
    ])
    expect(w.out).toEqual([
      "$ /usr/bin/sudo -u _eidogate -- /bin/sh -c 'cd \"$1\" && shift && exec /usr/bin/env -i \"$@\"' sh '/Library/Application Support/Eido/app/packages/gate' 'EIDO_GATE_DATA_DIR=/Library/Application Support/Eido/gate' 'EIDO_GATE_CONTROL_SOCKET=/Library/Application Support/Eido/run/gate-control.sock' 'HOME=/Library/Application Support/Eido/home/gate' PATH=/usr/bin:/bin:/usr/sbin:/sbin /bin/node --disable-warning=ExperimentalWarning --import ./src/ts-hooks.ts ./src/enrol-code.ts",
    ])
  })

  it("links the assistant relay through the control socket alone, with no keychain path (#1186)", async () => {
    const w = world({ env: OWNER })
    expect(await main(["gate", "assistant-link"], w.deps)).toBe(0)
    expect(w.interactive).toEqual([
      {
        command: "/usr/bin/sudo",
        args: asGate(
          [
            "EIDO_GATE_DATA_DIR=/Library/Application Support/Eido/gate",
            "EIDO_GATE_CONTROL_SOCKET=/Library/Application Support/Eido/run/gate-control.sock",
            "HOME=/Library/Application Support/Eido/home/gate",
            "PATH=/usr/bin:/bin:/usr/sbin:/sbin",
          ],
          "./src/assistant-link.ts"
        ),
        options: undefined,
      },
    ])
  })

  it("gives connect the plane's keychain path and passes its arguments through", async () => {
    const w = world({ env: OWNER })
    expect(await main(["gate", "connect", "gmail"], w.deps)).toBe(0)
    expect(w.interactive).toEqual([
      {
        command: "/usr/bin/sudo",
        args: asGate(
          [
            "EIDO_GATE_DATA_DIR=/Library/Application Support/Eido/gate",
            "EIDO_GATE_CONTROL_SOCKET=/Library/Application Support/Eido/run/gate-control.sock",
            "EIDO_GATE_KEYCHAIN_PATH=/Library/Application Support/Eido/home/gate/Library/Keychains/eido/eido.keychain-db",
            "HOME=/Library/Application Support/Eido/home/gate",
            "PATH=/usr/bin:/bin:/usr/sbin:/sbin",
          ],
          "./src/connect.ts",
          "gmail"
        ),
        options: undefined,
      },
    ])
  })

  it("never names the owner's keychain, home or tokens, and does not read the plane's vault", async () => {
    const w = world({
      env: { ...OWNER, EIDO_GATE_KEYCHAIN_PATH: KEYCHAIN, GH_TOKEN: "secret" },
    })
    expect(await main(["gate", "passkeys", "list"], w.deps)).toBe(0)
    const call = JSON.stringify(w.interactive)
    expect(call).not.toContain(KEYCHAIN)
    expect(call).not.toContain("/home/u")
    expect(call).not.toContain("secret")
    expect(w.interactive[0]?.args.slice(-6)).toEqual([
      "/bin/node",
      ...NODE_ARGS,
      "./src/passkeys.ts",
      "list",
    ])
  })

  it("returns the tool's exit code", async () => {
    const w = world({ env: OWNER })
    const failing = {
      ...w.deps,
      interactive: () => Promise.resolve(3),
    }
    expect(await main(["gate", "enrol-code"], failing)).toBe(3)
  })

  it("refuses a node inside /Users, which the gate user cannot read", async () => {
    const w = world({ env: OWNER })
    const deps = { ...w.deps, nodePath: "/Users/owner/.nvm/bin/node" }
    expect(await main(["gate", "enrol-code"], deps)).toBe(1)
    expect(w.err).toEqual([
      "FAIL: node is at /Users/owner/.nvm/bin/node, inside a home the gate user cannot read; run this with the node the plane was installed with, outside /Users",
    ])
    expect(w.interactive).toEqual([])
  })

  it("fails when the plane's app copy has no gate script, rather than guessing one", async () => {
    const w = world({ env: OWNER })
    w.files.delete(
      "/Library/Application Support/Eido/app/packages/gate/package.json"
    )
    expect(await main(["gate", "enrol-code"], w.deps)).toBe(1)
    expect(w.err).toEqual([
      'FAIL: packages/gate/package.json has no plain "node ..." script named enrol-code',
    ])
    expect(w.interactive).toEqual([])
  })

  it("refuses without a login user, since the plane's owner must be named", async () => {
    const w = world({ env: SPLIT })
    expect(await main(["gate", "enrol-code"], w.deps)).toBe(1)
    expect(w.err).toEqual(['FAIL: "" is not a user name'])
    expect(w.interactive).toEqual([])
  })
})

describe("stack:setup in split mode", () => {
  const OWNER = { EIDO_STACK_PLANE: "split", USER: "owner" }
  const RUNNING = {
    gate: "running",
    core: "running",
    parser: "running",
  } as const

  it("writes settings only: no keychain is created, named or checked under the owner's account", async () => {
    const w = world({ env: OWNER, plane: RUNNING })
    w.stats.delete(KEYCHAIN)
    expect(await main(["setup"], w.deps)).toBe(0)
    expect(w.interactive).toEqual([])
    expect(w.files.has(KEYCHAIN)).toBe(false)
    expect(w.stats.has(KEYCHAIN)).toBe(false)
    expect(w.files.get(SETTINGS)).not.toMatch(/KEYCHAIN|VAULT/)
    expect(w.out).toContain(
      "keychain: the plane's gate keychain is created by `host keychain set`; none was created under your account (infra/plane-split.md)"
    )
    expect(w.out).toContain(`wrote ${SETTINGS}`)
  })

  it("ends with how to get the first enrolment code and issues none", async () => {
    const w = world({ env: OWNER, plane: RUNNING })
    expect(await main(["setup"], w.deps)).toBe(0)
    expect(w.out.at(-1)).toBe(
      `To enrol your phone: with the plane running (pnpm stack:status), run pnpm stack:gate enrol-code and enter the code at https://${HOST}:8443/enroll`
    )
    expect(w.interactive).toEqual([])
  })

  it("gives no enrolment hint when doctor fails", async () => {
    const w = world({ env: OWNER, plane: { gate: "missing" } })
    expect(await main(["setup"], w.deps)).toBe(1)
    expect(w.out.join("\n")).not.toMatch(/enrol/)
  })
})

describe("doctor in split mode", () => {
  it("passes the three daemons on their state, the gate and core also on their health URL, and skips the owner's keychain", async () => {
    const w = world({
      env: SPLIT,
      plane: { gate: "running", core: "running", parser: "running" },
    })
    expect(await main(["doctor", "--no-serve"], w.deps)).toBe(0)
    expect(w.out).toContain(
      "OK   ports: com.eido.plane.gate is running (pid 4242); http://127.0.0.1:8791/passkey/status answers 200"
    )
    expect(w.out).toContain(
      "OK   ports: com.eido.plane.core is running (pid 4242); http://127.0.0.1:8789/connectors/health answers 200"
    )
    expect(w.out).toContain(
      "OK   ports: com.eido.plane.parser is running (pid 4242)"
    )
    expect(w.out.some((line) => line.includes(" keychain:"))).toBe(false)
  })

  it("flags a stopped parser daemon", async () => {
    const w = world({
      env: SPLIT,
      plane: { gate: "running", core: "running", parser: "waiting" },
    })
    expect(await main(["doctor", "--no-serve"], w.deps)).toBe(1)
    expect(w.out).toContain(
      `FAIL ports: com.eido.plane.parser is loaded but not running (state waiting, last exit code 78); ${LOGS}`
    )
  })

  it("names a parser daemon that is not installed", async () => {
    const w = world({
      env: SPLIT,
      plane: { gate: "running", core: "running" },
    })
    expect(await main(["doctor", "--no-serve"], w.deps)).toBe(1)
    expect(w.out).toContain(
      "FAIL ports: com.eido.plane.parser is not installed; apply the plane script first (infra/plane-split.md)"
    )
  })

  it("names a daemon that is not installed", async () => {
    const w = world({ env: SPLIT, plane: { core: "running" } })
    expect(await main(["doctor", "--no-serve"], w.deps)).toBe(1)
    expect(w.out).toContain(
      "FAIL ports: com.eido.plane.gate is not installed; apply the plane script first (infra/plane-split.md)"
    )
  })

  it("names a daemon that is loaded but stopped", async () => {
    const w = world({ env: SPLIT, plane: { gate: "running", core: "waiting" } })
    expect(await main(["doctor", "--no-serve"], w.deps)).toBe(1)
    expect(w.out).toContain(
      `FAIL ports: com.eido.plane.core is loaded but not running (state waiting, last exit code 78); ${LOGS}`
    )
  })

  it("names a running daemon whose health URL fails, with the status", async () => {
    const w = world({
      env: SPLIT,
      plane: { gate: "running", core: "running" },
      planeHealth: { gate: 503 },
    })
    expect(await main(["doctor", "--no-serve"], w.deps)).toBe(1)
    expect(w.out).toContain(
      "FAIL ports: com.eido.plane.gate is running (pid 4242); http://127.0.0.1:8791/passkey/status answers 503"
    )
  })

  it("does not stop web from starting when a daemon is down", async () => {
    const w = world({ env: SPLIT, plane: { gate: "running" } })
    expect(await main(["prod", "--background", "--no-serve"], w.deps)).toBe(0)
    expect(w.procs.map((p) => p.spec.name)).toEqual(["web"])
  })

  it("reports no plane checks in single mode", async () => {
    const w = world()
    await main(["doctor", "--no-serve"], w.deps)
    expect(w.out.some((line) => line.includes("com.eido.plane"))).toBe(false)
    expect(w.out.some((line) => line.includes(" keychain:"))).toBe(true)
  })
})

describe("supervisor in split mode", () => {
  function supervise(stack: Parameters<typeof world>[0]) {
    const w = world(stack)
    const h = harness()
    const deps: SupervisorDeps = {
      stack: w.deps,
      llama: h.deps,
      uid: 501,
      pid: 4242,
      writeSettings: () => undefined,
      updates: {
        handle: () => Promise.resolve(undefined),
        settled: () => Promise.resolve(),
      },
      log: () => undefined,
    }
    return createSupervisor(deps)
  }
  const rows = (reply: { body: unknown }) => {
    const checked = validateStackJobStatus(reply.body)
    if (!checked.ok) throw new Error(checked.errors.join("; "))
    return checked.value.processes
  }

  it("reports the plane's daemons from launchd, neither controllable", async () => {
    const supervisor = supervise({
      env: SPLIT,
      plane: { gate: "running", core: "missing" },
    })
    const processes = rows(await supervisor.handle("GET", "/jobs", ""))
    expect(processes.find((p) => p.name === "gate")).toEqual({
      name: "gate",
      state: "running",
      controllable: false,
    })
    expect(processes.find((p) => p.name === "core")).toEqual({
      name: "core",
      state: "unavailable",
      controllable: false,
      message:
        "com.eido.plane.core is not installed; apply the plane script first (infra/plane-split.md)",
    })
  })

  it("reports a stopped daemon as stopped with the reason", async () => {
    const supervisor = supervise({
      env: SPLIT,
      plane: { gate: "waiting", core: "running" },
    })
    const gate = rows(await supervisor.handle("GET", "/jobs", "")).find(
      (p) => p.name === "gate"
    )
    expect(gate).toEqual({
      name: "gate",
      state: "stopped",
      controllable: false,
      message: `com.eido.plane.gate is loaded but not running (state waiting, last exit code 78); ${LOGS}`,
    })
  })

  it("refuses to start, stop or restart core, which is the plane's", async () => {
    const supervisor = supervise({
      env: SPLIT,
      plane: { gate: "running", core: "running" },
    })
    for (const verb of ["start", "stop", "restart"]) {
      const reply = await supervisor.handle(
        "POST",
        `/jobs/${verb}`,
        JSON.stringify({ names: ["core"] })
      )
      expect(reply.status).toBe(409)
      const checked = validateStackError(reply.body)
      expect(checked.ok && checked.value).toEqual({
        error: "unavailable",
        message:
          "core is the plane's daemon (com.eido.plane.core) in split mode; the stack does not control it",
      })
    }
  })
})
