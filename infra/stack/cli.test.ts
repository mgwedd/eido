import { describe, expect, it } from "vitest"

import { fact } from "@eido/schemas"

import type { ServeConfig } from "../tailscale/serve-routes.ts"
import {
  configFor,
  controlSocket,
  gateScriptArgs,
  isRunning,
  main,
  parseArgs,
  pnpmCommand,
  stopAll,
} from "./cli.ts"

import {
  HOST,
  STACK,
  RUN,
  SETTINGS,
  KEYCHAIN,
  MODEL,
  SECRET,
  fixture,
  world,
} from "./test-support.ts"

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

describe("parseArgs", () => {
  it("reads the command and flags", () => {
    expect(parseArgs(["dev"])).toEqual({
      command: "dev",
      flags: { serve: true, background: false },
    })
    expect(parseArgs(["prod", "--no-serve", "--background"])).toEqual({
      command: "prod",
      flags: { serve: false, background: true },
    })
    expect(parseArgs(["status", "--no-serve"])).toEqual({
      command: "status",
      flags: { serve: false, background: false },
    })
  })

  it("refuses an unknown command or flag, and --background outside start", () => {
    expect(parseArgs([])).toBeUndefined()
    expect(parseArgs(["reboot"])).toBeUndefined()
    expect(parseArgs(["dev", "--watch"])).toBeUndefined()
    expect(parseArgs(["stop", "--background"])).toBeUndefined()
    expect(parseArgs(["install", "--background"])).toBeUndefined()
  })

  it("prints usage and exits 2 on bad arguments", async () => {
    const w = world()
    expect(await main(["nope"], w.deps)).toBe(2)
    expect(w.err[0]).toMatch(/^usage: stack dev\|prod\|stop\|status/)
  })
})

describe("start", () => {
  it("applies the serve routes, then starts gate, core and web in order", async () => {
    const w = world({
      serve: JSON.parse(fixture("other-app-only")) as ServeConfig,
    })
    const before443 = JSON.stringify(w.serve.Web?.[`${HOST}:443`])

    expect(await main(["dev", "--background"], w.deps)).toBe(0)

    expect(w.procs.map((p) => p.spec.name)).toEqual(["gate", "core", "web"])
    expect(w.procs.every((p) => p.alive)).toBe(true)
    expect(w.serve.Web?.[`${HOST}:8443`]?.Handlers).toEqual({
      "/": { Proxy: "http://127.0.0.1:3000" },
      "/api/core": { Proxy: "http://127.0.0.1:8789" },
      "/api/gate": { Proxy: "http://127.0.0.1:8791" },
    })
    expect(JSON.stringify(w.serve.Web?.[`${HOST}:443`])).toBe(before443)
    // The host comes from tailscale status, never from the config.
    expect(w.procs[0]?.spec.env["EIDO_WEBAUTHN_RP_ID"]).toBe(HOST)
    expect(w.out).toContain(`Open https://${HOST}:8443/`)
    expect(w.out).toContain(
      "Running in the background. Stop with: pnpm stack:stop"
    )
  })

  it("routes serve output under a prefix", async () => {
    const w = world()
    await main(["dev", "--background"], w.deps)
    expect(
      w.out.filter((l) => l.startsWith("serve | $ tailscale serve"))
    ).toHaveLength(3)
  })

  it("writes a pid file per process and makes the private dirs first", async () => {
    const w = world()
    await main(["dev", "--no-serve", "--background"], w.deps)
    for (const proc of w.procs)
      expect(
        JSON.parse(w.files.get(`${RUN}/${proc.spec.name}.pid`) ?? "")
      ).toEqual({
        name: proc.spec.name,
        pid: proc.pid,
        startedAt: 0,
        marker: proc.spec.marker,
        mode: "dev",
      })
    expect(w.dirs).toContain(RUN)
    expect(w.procs[0]?.options).toEqual({
      logFile: "/home/u/Library/Logs/eido-dev/gate.log",
      background: true,
      prefixOutput: false,
    })
  })

  it("skips tailscale entirely with --no-serve", async () => {
    const w = world()
    expect(await main(["dev", "--no-serve", "--background"], w.deps)).toBe(0)
    expect(w.tailscaleCalls).toEqual([])
    expect(w.procs[0]?.spec.env["EIDO_WEBAUTHN_RP_ID"]).toBe("localhost")
    expect(w.out).toContain(
      "Backends only (--no-serve): no serve routes, so the UI does not work from the tailnet origin."
    )
  })

  it("stops before anything starts when a port is in use, naming the holder", async () => {
    const w = world({ foreign: { 3000: "p5695\ncnode\n" } })
    expect(await main(["dev"], w.deps)).toBe(1)
    expect(w.err).toEqual([
      "FAIL: port 3000 (web) is in use by pid 5695 (node); stop it or set EIDO_WEB_PORT",
      "Nothing was started.",
    ])
    expect(w.procs).toEqual([])
    // Once for doctor's check, once for the host.
    expect(w.tailscaleCalls).toEqual(["status --json", "status --json"])
  })

  it("says that eido runs already, and what to do when only a part does", async () => {
    const w = world()
    expect(await main(["prod", "--background"], w.deps)).toBe(0)
    const { length } = w.procs
    expect(await main(["prod", "--background"], w.deps)).toBe(1)
    expect(w.err).toEqual([
      "FAIL: eido is running already. To start it again, pnpm stack:reload; to stop it, pnpm stack:stop.",
    ])
    const web = w.procs.find((p) => p.spec.name === "web")
    if (web === undefined) throw new Error("no web")
    web.exit(null)
    w.err.length = 0
    expect(await main(["prod", "--background"], w.deps)).toBe(1)
    expect(w.err.at(0)).toMatch(/^FAIL: port 8791 \(gate\) is in use/)
    expect(w.err.at(-1)).toBe("Next: pnpm stack:doctor --fix")
    expect(w.procs).toHaveLength(length)
  })

  it("stops before anything starts when the gate's read egress port is in use (#936)", async () => {
    const w = world({
      env: {
        EIDO_GATE_KEYCHAIN_PATH: KEYCHAIN,
        EIDO_GATE_SIMPLEFIN: "1",
      },
      foreign: { 8792: "p77\ncnode\n" },
    })
    expect(await main(["dev", "--no-serve"], w.deps)).toBe(1)
    expect(w.err).toContain(
      "FAIL: port 8792 (gate egress proxy) is in use by pid 77 (node); stop it or set EIDO_GATE_EGRESS_PORT"
    )
    expect(w.procs).toEqual([])
  })

  it("starts nothing when the serve routes cannot go in place", async () => {
    const w = world({ serve: JSON.parse(fixture("funnel-on")) as ServeConfig })
    expect(await main(["dev"], w.deps)).toBe(1)
    expect(w.err.at(-1)).toMatch(
      /^Nothing was started: the serve routes are not in place/
    )
    expect(w.procs).toEqual([])
  })

  it("says how to go on when tailscale is not running, and starts nothing", async () => {
    const w = world({ tailscaleDown: true })
    expect(await main(["dev"], w.deps)).toBe(1)
    expect(w.err).toEqual([
      "FAIL: Tailscale is not running on this Mac. No phone or other computer can open eido.",
      "      phone-access.tailscale: tailscale status failed: failed to connect to local tailscaled",
      "      Open Tailscale: open -a Tailscale",
      "Nothing was started. Run pnpm stack:doctor for every check, or pnpm stack:setup.",
    ])
    expect(w.procs).toEqual([])
  })

  it("stops on a problem before anything else, naming its fix", async () => {
    const w = world()
    w.stats.delete(KEYCHAIN)
    expect(await main(["prod", "--no-serve", "--background"], w.deps)).toBe(1)
    expect(w.err).toEqual([
      "FAIL: eido has no keychain yet. It has nowhere safe to keep a password or a sign-in.",
      `      vault.keychain: no keychain at ${KEYCHAIN}`,
      "      Create the keychain: pnpm stack:setup",
      "Nothing was started. Run pnpm stack:doctor for every check, or pnpm stack:setup.",
    ])
    expect(w.builds()).toBe(0)
  })

  it("uses EIDO_TAILNET_HOST without asking tailscale for the host", async () => {
    const w = world({
      env: {
        EIDO_TAILNET_HOST: "other.example.ts.net",
        EIDO_GATE_KEYCHAIN_PATH: KEYCHAIN,
      },
    })
    await main(["dev", "--no-serve", "--background"], w.deps)
    expect(w.procs[2]?.spec.env).toEqual({
      EIDO_TAILNET_HOST: "other.example.ts.net",
    })
  })

  it("builds before a prod start and runs no watchers", async () => {
    const w = world()
    expect(await main(["prod", "--no-serve", "--background"], w.deps)).toBe(0)
    expect(w.builds()).toBe(1)
    expect(w.procs.flatMap((p) => p.spec.args)).not.toContain("--watch")
    expect(w.procs[2]?.spec.args[1]).toBe("start")
  })

  it("starts nothing when the prod build fails", async () => {
    const w = world({ buildCode: 2 })
    expect(await main(["prod", "--no-serve", "--background"], w.deps)).toBe(1)
    expect(w.err).toEqual([
      "FAIL: the build exited with code 2; nothing was started.",
    ])
    expect(w.procs).toEqual([])
  })

  it("stops what started when a later process fails", async () => {
    const w = world({ failToStart: "core" })
    expect(await main(["dev", "--no-serve", "--background"], w.deps)).toBe(1)
    expect(w.err).toEqual([
      "FAIL: core exited with code 1 before it answered; see /home/u/Library/Logs/eido-dev/core.log",
    ])
    expect(w.procs.map((p) => [p.spec.name, p.alive])).toEqual([
      ["gate", false],
      ["core", false],
    ])
    expect(w.out).toContain("gate: stopped (pid 1000)")
    expect([...w.files.keys()].filter((k) => k.endsWith(".pid"))).toEqual([])
  })
})

describe("foreground", () => {
  it("prefixes output in dev and stops all three on Ctrl-C", async () => {
    const w = world()
    const run = main(["dev", "--no-serve"], w.deps)
    while (!w.hasStopHandler()) await settle()
    expect(w.procs.map((p) => p.options.prefixOutput)).toEqual([
      true,
      true,
      true,
    ])
    w.stop()
    expect(await run).toBe(0)
    expect(w.out.slice(-4)).toEqual([
      "Stopping...",
      "web: stopped (pid 1002)",
      "core: stopped (pid 1001)",
      "gate: stopped (pid 1000)",
    ])
    expect(w.procs.some((p) => p.alive)).toBe(false)
  })

  it("does not prefix output in prod", async () => {
    const w = world()
    const run = main(["prod", "--no-serve"], w.deps)
    while (!w.hasStopHandler()) await settle()
    expect(w.procs.map((p) => p.options.prefixOutput)).toEqual([
      false,
      false,
      false,
    ])
    w.stop()
    expect(await run).toBe(0)
  })

  it("stops the rest and exits 1 when one process exits", async () => {
    const w = world()
    const run = main(["dev", "--no-serve"], w.deps)
    while (!w.hasStopHandler()) await settle()
    w.procs[1]?.exit(1)
    expect(await run).toBe(1)
    expect(w.err).toContain("core exited with code 1; stopping the rest")
    expect(w.procs.some((p) => p.alive)).toBe(false)
  })
})

describe("stop", () => {
  it("stops from the pid files and confirms the ports are free", async () => {
    const w = world()
    await main(["dev", "--no-serve", "--background"], w.deps)
    w.out.length = 0
    expect(await main(["stop"], w.deps)).toBe(0)
    expect(w.out).toEqual([
      "web: stopped (pid 1002)",
      "core: stopped (pid 1001)",
      "gate: stopped (pid 1000)",
      "Nothing listens on the stack's ports.",
    ])
    expect([...w.files.keys()].filter((k) => k.endsWith(".pid"))).toEqual([])
  })

  it("names a listener it did not start and leaves it alone", async () => {
    const w = world({ foreign: { 3000: "p5695\ncnode\n" } })
    expect(await main(["stop"], w.deps)).toBe(0)
    expect(w.out).toEqual([
      "No stack pid files; nothing to stop.",
      "port 3000 (web) still has a listener the stack did not start: pid 5695 (node); left alone",
    ])
  })

  it("removes an unreadable pid file and a stale one without signalling", async () => {
    const w = world()
    w.files.set(`${RUN}/gate.pid`, "garbage")
    w.files.set(
      `${RUN}/core.pid`,
      JSON.stringify({
        name: "core",
        pid: 4242,
        marker: "src/main.ts",
        mode: "dev",
      })
    )
    expect(await main(["stop"], w.deps)).toBe(0)
    expect(w.out.slice(0, 2)).toEqual([
      "core: was not running (pid 4242)",
      "gate: unreadable pid file removed",
    ])
    expect([...w.files.keys()].filter((k) => k.endsWith(".pid"))).toEqual([])
  })
})

describe("status", () => {
  it("exits 0 when all three run and answer and the routes are in place", async () => {
    const w = world()
    await main(["dev", "--background"], w.deps)
    w.out.length = 0
    expect(await main(["status"], w.deps)).toBe(0)
    expect(w.out[0]).toBe(
      "gate: running (pid 1000, dev); 127.0.0.1:8791 listener pid 1000 (node); health answers 200"
    )
    expect(w.out[2]).toBe(
      "web: running (pid 1002, dev); 127.0.0.1:3000 listener pid 1002 (node); health answers 204"
    )
    expect(w.out.at(-2)).toBe(`url: https://${HOST}:8443/`)
    expect(w.out.at(-1)).toBe(
      "login agent: not installed (pnpm stack:install starts the stack at login)"
    )
  })

  it("exits 1 and says why when nothing runs", async () => {
    const w = world()
    w.files.set(
      `${RUN}/web.pid`,
      JSON.stringify({ name: "web", pid: 4242, marker: "next", mode: "prod" })
    )
    expect(await main(["status", "--no-serve"], w.deps)).toBe(1)
    expect(w.out).toEqual([
      "gate: not started by the stack; 127.0.0.1:8791 nothing listening; health no answer",
      "core: not started by the stack; 127.0.0.1:8789 nothing listening; health no answer",
      "web: stale pid file (pid 4242 is gone); 127.0.0.1:3000 nothing listening; health no answer",
      "login agent: not installed (pnpm stack:install starts the stack at login)",
      "Next: pnpm stack:doctor",
    ])
  })

  it("reports a loaded agent from launchctl print, and a plist without a loaded job", async () => {
    const loaded = world({ agentLoaded: true })
    loaded.files.set(PLIST, "<plist/>")
    await main(["status", "--no-serve"], loaded.deps)
    expect(loaded.out.at(-2)).toBe(
      "login agent: loaded (running, pid 777, runs 2, last exit 1)"
    )
    const orphan = world({ agentLoaded: true })
    await main(["status", "--no-serve"], orphan.deps)
    expect(orphan.out.at(-2)).toBe(
      "login agent: loaded (running, pid 777, runs 2, last exit 1); its plist is gone, so pnpm stack:uninstall it"
    )
    const unloaded = world()
    unloaded.files.set(PLIST, "<plist/>")
    await main(["status", "--no-serve"], unloaded.deps)
    expect(unloaded.out.at(-2)).toBe(
      "login agent: installed but not loaded; pnpm stack:install loads it"
    )
  })

  it("reports the Helper's own LaunchAgent once the Helper is pinned (#1263)", async () => {
    const w = world({
      env: {
        EIDO_GATE_KEYCHAIN_PATH: KEYCHAIN,
        EIDO_EVENTKIT_HELPER: "/home/u/helper/eido-helper",
      },
    })
    await main(["status", "--no-serve"], w.deps)
    expect(w.out.slice(-3, -1)).toEqual([
      "login agent: not installed (pnpm stack:install starts the stack at login)",
      "eventkit helper agent: not installed (pnpm install:eventkit-helper loads it)",
    ])
    expect(w.launchctlCalls).toContain("print gui/501/com.eido.eventkit-helper")
  })

  it("hands the gate the Messages reader only once its binary is installed (#1381)", () => {
    const stackDir = "/home/u/Library/Application Support/eido-dev"
    const w = world({ uid: 501 })
    const gateEnv = () =>
      configFor(w.deps, "prod", "localhost").processes.find(
        (p) => p.name === "gate"
      )?.env
    expect(gateEnv()).not.toHaveProperty("EIDO_MESSAGES_READER_SOCKET")
    w.files.set(`${stackDir}/messages-reader/eido-messages-reader`, "")
    expect(gateEnv()).toMatchObject({
      EIDO_MESSAGES_READER_SOCKET: `${stackDir}/run/messages-reader/reader.sock`,
      EIDO_MESSAGES_READER_UID: "501",
    })
  })

  it("does not ask launchctl off macOS", async () => {
    const w = world()
    w.deps.platform = "linux"
    await main(["status", "--no-serve"], w.deps)
    expect(w.out.at(-2)).toBe(
      "login agent: launchd only; the host is a Mac (ADR 0013)"
    )
    expect(w.launchctlCalls).toEqual([])
  })
})

const PLIST = "/home/u/Library/LaunchAgents/com.eido.stack.plist"

describe("install and uninstall", () => {
  it("writes the plist with PATH and EIDO_STACK_DIR, then bootstraps it", async () => {
    const w = world({
      env: {
        EIDO_GATE_KEYCHAIN_PATH: KEYCHAIN,
        PATH: "/opt/homebrew/bin:/usr/bin",
        EIDO_STACK_DIR: STACK,
        EIDO_GMAIL_CLIENT_ID: "not.passed.example.invalid",
      },
    })
    expect(await main(["install"], w.deps)).toBe(0)
    expect(w.launchctlCalls).toEqual([
      "print gui/501/com.eido.stack",
      `bootstrap gui/501 ${PLIST}`,
    ])
    const plist = w.files.get(PLIST) ?? ""
    expect(plist).toContain(
      "<string>/repo/infra/stack/supervisor-main.ts</string>\n    <string>--start-stack</string>"
    )
    expect(plist).toContain(
      `<key>EIDO_STACK_DIR</key>\n    <string>${STACK}</string>\n    <key>PATH</key>\n    <string>/opt/homebrew/bin:/usr/bin</string>\n  </dict>`
    )
    expect(plist).not.toContain("EIDO_GMAIL_CLIENT_ID")
    expect(w.dirs).toContain("/home/u/Library/Logs/eido-dev")
    expect(w.out[0]).toBe(`ok: gui/501/com.eido.stack loaded from ${PLIST}`)
  })

  it("boots a loaded agent out before loading it again", async () => {
    const w = world({ agentLoaded: true })
    expect(await main(["install"], w.deps)).toBe(0)
    expect(w.launchctlCalls).toEqual([
      "print gui/501/com.eido.stack",
      "bootout gui/501/com.eido.stack",
      "print gui/501/com.eido.stack",
      `bootstrap gui/501 ${PLIST}`,
    ])
  })

  it("waits for launchd to finish unloading the old job before loading it again", async () => {
    const w = world({ agentLoaded: true, bootoutLag: 3 })
    expect(await main(["install"], w.deps)).toBe(0)
    expect(w.launchctlCalls).toEqual([
      "print gui/501/com.eido.stack",
      "bootout gui/501/com.eido.stack",
      "print gui/501/com.eido.stack",
      "print gui/501/com.eido.stack",
      "print gui/501/com.eido.stack",
      "print gui/501/com.eido.stack",
      `bootstrap gui/501 ${PLIST}`,
    ])
    expect(w.err).toEqual([])
  })

  it("tries the bootstrap again when launchd refuses it just after an unload", async () => {
    const w = world({ agentLoaded: true, bootoutLag: 10_000 })
    expect(await main(["install"], w.deps)).toBe(1)
    expect(w.err).toEqual([
      "FAIL: launchctl bootstrap: Bootstrap failed: 5: Input/output error",
    ])
    expect(
      w.launchctlCalls.filter((c) => c.startsWith("bootstrap"))
    ).toHaveLength(3)
  })

  it("reports a failed bootstrap", async () => {
    const w = world({ launchctlFails: "bootstrap" })
    expect(await main(["install"], w.deps)).toBe(1)
    expect(w.err).toEqual([
      "FAIL: launchctl bootstrap: bootstrap failed: Input/output error",
    ])
  })

  it("boots the agent out and removes the plist, and leaves the stack running", async () => {
    const w = world({ agentLoaded: true })
    w.files.set(PLIST, "<plist/>")
    await main(["dev", "--background"], w.deps)
    expect(await main(["uninstall"], w.deps)).toBe(0)
    expect(w.agentLoaded()).toBe(false)
    expect(w.files.has(PLIST)).toBe(false)
    expect(w.procs.every((p) => p.alive)).toBe(true)
    expect(w.out.at(-1)).toBe(
      "The stack's processes keep running; stop them with pnpm stack:stop."
    )
  })

  it("removes a plist whose job is not loaded, and reports a failed bootout", async () => {
    const stale = world()
    stale.files.set(PLIST, "<plist/>")
    expect(await main(["uninstall"], stale.deps)).toBe(0)
    expect(stale.launchctlCalls).toEqual(["print gui/501/com.eido.stack"])
    expect(stale.files.has(PLIST)).toBe(false)
    const failing = world({ agentLoaded: true, launchctlFails: "bootout" })
    failing.files.set(PLIST, "<plist/>")
    expect(await main(["uninstall"], failing.deps)).toBe(1)
    expect(failing.files.has(PLIST)).toBe(true)
  })

  it("refuses off macOS and without a user id", async () => {
    const windows = world()
    windows.deps.platform = "win32"
    expect(await main(["install"], windows.deps)).toBe(1)
    expect(windows.err).toEqual([
      "FAIL: stack install needs launchd and is macOS only (ADR 0013)",
    ])
    const noUid = world({ uid: undefined })
    expect(await main(["uninstall"], noUid.deps)).toBe(1)
    expect(noUid.launchctlCalls).toEqual([])
  })
})

describe("stop with the agent loaded", () => {
  it("says the agent starts the stack again and how to stop that", async () => {
    const w = world({ agentLoaded: true })
    await main(["dev", "--background"], w.deps)
    expect(await main(["stop"], w.deps)).toBe(0)
    expect(w.procs.some((p) => p.alive)).toBe(false)
    expect(w.out.at(-1)).toBe(
      "The login agent is loaded: it starts the stack again at the next login or supervisor restart. To stop that, pnpm stack:uninstall."
    )
  })
})

describe("boot", () => {
  it("starts prod in the background when nothing runs", async () => {
    const w = world()
    expect(await main(["boot"], w.deps)).toBe(0)
    expect(w.builds()).toBe(1)
    expect(w.procs.map((p) => [p.spec.name, p.options.background])).toEqual([
      ["gate", true],
      ["core", true],
      ["web", true],
    ])
    expect(w.procs[0]?.spec.args.join(" ")).not.toContain("--watch")
  })

  it("leaves a running stack alone", async () => {
    const w = world()
    await main(["prod", "--background"], w.deps)
    const core = w.procs.find((p) => p.spec.name === "core")
    core?.exit(0)
    w.out.length = 0
    expect(await main(["boot"], w.deps)).toBe(0)
    expect(w.out).toEqual([
      "boot: gate, web already running; the stack is left as it is",
    ])
    expect(w.procs).toHaveLength(3)
  })

  it("fails when the start fails", async () => {
    const w = world({ buildCode: 2 })
    expect(await main(["boot"], w.deps)).toBe(1)
    expect(w.procs).toEqual([])
  })
})

const MINUTE = 60_000
const names = (w: ReturnType<typeof world>) =>
  w.procs.filter((p) => p.alive).map((p) => p.spec.name)
const running = (w: ReturnType<typeof world>, name: string) =>
  w.procs.find((p) => p.alive && p.spec.name === name)
const HEAL = `${RUN}/heal.json`
/** The power goes while a start waits for the gate: no other part has a pid file yet. */
async function cutOff(w: ReturnType<typeof world>) {
  let owed = ""
  const { launch } = w.deps
  w.deps.launch = (spec, options) => {
    owed = w.files.get(HEAL) ?? ""
    return launch(spec, options)
  }
  expect(await main(["boot"], w.deps)).toBe(0)
  w.deps.launch = launch
  for (const name of ["core", "web"]) {
    running(w, name)?.exit(null)
    w.files.delete(`${RUN}/${name}.pid`)
  }
  w.files.set(HEAL, owed)
  return w
}

describe("heal", () => {
  /** A stack started in the background, with its output cleared. */
  const started = async (options: Parameters<typeof world>[0] = {}) => {
    const w = world(options)
    expect(await main(["prod", "--background"], w.deps)).toBe(0)
    w.out.length = 0
    return w
  }

  it("starts the stack again when the gate crashed while the rest runs", async () => {
    const w = await started()
    running(w, "gate")?.exit(1)
    expect(await main(["heal"], w.deps)).toBe(0)
    expect(w.out[0]).toBe(
      "heal: gate stopped unexpectedly while core, web ran; starting again (try 1)"
    )
    expect(w.builds()).toBe(2)
    expect(names(w)).toEqual(["gate", "core", "web"])
  })

  it.each(["core", "web"] as const)(
    "starts a crashed %s again without a build, and leaves the rest running",
    async (name) => {
      const w = await started()
      const before = w.procs.filter((p) => p.spec.name !== name)
      running(w, name)?.exit(1)
      expect(await main(["heal"], w.deps)).toBe(0)
      expect(w.builds()).toBe(1)
      expect(before.every((p) => p.alive)).toBe(true)
      expect(running(w, name)?.pid).toBe(1003)
      // It answers on the tailnet host, as the one it replaces did.
      expect(
        Object.values(running(w, name)?.spec.env ?? {}).join(" ")
      ).toContain(HOST)
    }
  )

  it("finishes a start that was cut off after the gate", async () => {
    const w = await cutOff(world())
    expect(names(w)).toEqual(["gate"])
    // A start still under way has all three running before this.
    await main(["heal"], w.deps)
    expect(names(w)).toEqual(["gate"])
    await w.deps.clock.sleep(MINUTE)
    expect(await main(["heal"], w.deps)).toBe(0)
    expect(names(w)).toEqual(["gate", "core", "web"])
  })

  it("starts all three again when all three died", async () => {
    const w = await started()
    for (const p of w.procs) p.exit(1)
    expect(await main(["heal"], w.deps)).toBe(0)
    expect(w.out[0]).toBe(
      "heal: gate, core, web stopped unexpectedly; starting again (try 1)"
    )
    expect(names(w)).toEqual(["gate", "core", "web"])
  })

  it("leaves a stack stopped on purpose, and core stopped from Admin, alone", async () => {
    const w = world()
    expect(await main(["heal"], w.deps)).toBe(0)
    await main(["prod", "--background"], w.deps)
    // Core turned off in the health card (supervisor.ts).
    await stopAll(w.deps, configFor(w.deps, "dev", "localhost"), ["core"])
    w.out.length = 0
    expect(await main(["heal"], w.deps)).toBe(0)
    expect(w.out).toEqual([])
    await main(["stop"], w.deps)
    w.out.length = 0
    expect(await main(["heal"], w.deps)).toBe(0)
    expect(w.out).toEqual([])
    expect(w.builds()).toBe(1)
  })

  it("does nothing when a stack:stop finished while it waited", async () => {
    const w = await started()
    running(w, "web")?.exit(1)
    const { sleep } = w.deps.clock
    w.deps.clock.sleep = async (ms) => {
      await sleep(ms)
      w.deps.clock.sleep = sleep
      await main(["stop"], w.deps)
      w.out.length = 0
    }
    expect(await main(["heal"], w.deps)).toBe(0)
    expect(w.out).toEqual([])
    expect(w.builds()).toBe(1)
    expect(names(w)).toEqual([])
  })

  it("does not start a stack that was stopped while it built", async () => {
    const w = await started()
    running(w, "gate")?.exit(1)
    const { build } = w.deps
    w.deps.build = async () => {
      await main(["stop"], w.deps)
      return await build()
    }
    expect(await main(["heal"], w.deps)).toBe(0)
    expect(names(w)).toEqual([])
    expect(w.files.has(HEAL)).toBe(false)
  })

  it("keeps what still runs when the build fails, then tries again after 1, 2, 5 and 15 minutes", async () => {
    const w = await started()
    running(w, "gate")?.exit(1)
    const { build } = w.deps
    w.deps.build = async () => {
      await build()
      return 2
    }
    // One run a minute, as the supervisor does; the minutes a build ran in.
    const tried: number[] = []
    const from = w.deps.clock.now()
    for (let minute = 0; minute < 45; minute++) {
      const builds = w.builds()
      await w.deps.clock.sleep(from + minute * MINUTE - w.deps.clock.now())
      await main(["heal"], w.deps)
      if (w.builds() > builds) tried.push(minute)
    }
    expect(names(w)).toEqual(["core", "web"])
    // Each wait counts from the end of the try before it, 15 seconds into its minute.
    expect(tried).toEqual([0, 2, 5, 11, 27, 43])
    w.deps.build = build
    await w.deps.clock.sleep(15 * MINUTE)
    expect(await main(["heal"], w.deps)).toBe(0)
    expect(names(w)).toEqual(["gate", "core", "web"])
  })

  it("tries again after a start that failed and left nothing running", async () => {
    const options: Parameters<typeof world>[0] = {}
    const w = await started(options)
    running(w, "gate")?.exit(1)
    options.failToStart = "core"
    expect(await main(["heal"], w.deps)).toBe(1)
    expect(w.err.at(-1)).toBe("heal: that did not work; trying again in 1 min")
    expect(names(w)).toEqual([])
    delete options.failToStart
    await w.deps.clock.sleep(MINUTE)
    w.out.length = 0
    expect(await main(["heal"], w.deps)).toBe(0)
    expect(w.out[0]).toBe(
      "heal: eido is still down after a failed start; trying again (try 2)"
    )
    expect(names(w)).toEqual(["gate", "core", "web"])
  })

  it("takes the whole stack when starting only what crashed failed", async () => {
    const options: Parameters<typeof world>[0] = {}
    const w = await started(options)
    running(w, "core")?.exit(1)
    options.failToStart = "core"
    expect(await main(["heal"], w.deps)).toBe(1)
    expect(names(w)).toEqual(["gate", "web"])
    delete options.failToStart
    await w.deps.clock.sleep(MINUTE)
    expect(await main(["heal"], w.deps)).toBe(0)
    expect(w.builds()).toBe(2)
    expect(names(w)).toEqual(["gate", "core", "web"])
  })

  it("takes the whole stack when the new core says that the gate is older, and says why meanwhile", async () => {
    const options: Parameters<typeof world>[0] = {}
    const w = await started(options)
    running(w, "core")?.exit(1)
    options.coreSays = "eido is half updated; run pnpm stack:update"
    expect(await main(["heal"], w.deps)).toBe(1)
    expect(w.files.get(`${RUN}/start-failed`)).toContain(
      `(${options.coreSays})`
    )
    expect(names(w)).toEqual(["gate", "web"])
    delete options.coreSays
    await w.deps.clock.sleep(MINUTE)
    expect(await main(["heal"], w.deps)).toBe(0)
    expect(w.builds()).toBe(2)
    expect(names(w)).toEqual(["gate", "core", "web"])
  })

  it("waits longer each time for a process that keeps crashing after it starts, until it stays up", async () => {
    const w = await started()
    const crashAndHeal = async () => {
      running(w, "core")?.exit(1)
      await main(["heal"], w.deps)
      return running(w, "core") !== undefined
    }
    expect(await crashAndHeal()).toBe(true)
    expect(await crashAndHeal()).toBe(false)
    await w.deps.clock.sleep(MINUTE)
    expect(await crashAndHeal()).toBe(true)
    await w.deps.clock.sleep(MINUTE)
    expect(await crashAndHeal()).toBe(false)
    await w.deps.clock.sleep(MINUTE)
    expect(await crashAndHeal()).toBe(true)
    // Up for 15 minutes: the next crash is a first one again.
    await w.deps.clock.sleep(15 * MINUTE)
    await main(["heal"], w.deps)
    expect(w.files.has(HEAL)).toBe(false)
    expect(await crashAndHeal()).toBe(true)
  })

  it("stack:stop and a start by the owner end what heal still owed", async () => {
    const w = await started()
    w.files.set(HEAL, JSON.stringify({ attempts: 3, at: 0, pending: true }))
    await main(["stop"], w.deps)
    expect(w.files.has(HEAL)).toBe(false)
    w.files.set(HEAL, JSON.stringify({ attempts: 3, at: 0, pending: true }))
    await main(["prod", "--background"], w.deps)
    expect(w.files.has(HEAL)).toBe(false)
  })

  it("still owes a restart when its file was cut short", async () => {
    const w = world()
    w.files.set(HEAL, "")
    await w.deps.clock.sleep(MINUTE)
    expect(await main(["heal"], w.deps)).toBe(0)
    expect(names(w)).toEqual(["gate", "core", "web"])
  })
})

describe("pid files older than the last boot", () => {
  /** A background stack after a restart: its processes are gone, and `args` is what its pids run now. */
  const rebooted = async (args: string | undefined) => {
    const w = world()
    await main(["prod", "--background"], w.deps)
    for (const p of w.procs) p.exit(null)
    w.deps.bootedAt = () => 10 * MINUTE
    const signalled: number[] = []
    const { exec } = w.deps
    w.deps.exec = (command, given) =>
      command !== "ps"
        ? exec(command, given)
        : Promise.resolve(
            args === undefined
              ? { code: 1, stdout: "", stderr: "" }
              : { code: 0, stdout: `${args}\n`, stderr: "" }
          )
    // Another program's process group holds each number.
    w.deps.groupAlive = () => true
    w.deps.signalGroup = (pid) => signalled.push(pid)
    w.out.length = 0
    return { ...w, signalled }
  }

  it.each([
    ["another program runs under them", "/usr/libexec/other"],
    ["only another program's process group has them", undefined],
  ])("are not taken for the stack, nor signalled, when %s", async (_, args) => {
    const w = await rebooted(args)
    const config = configFor(w.deps, "prod", "localhost")
    expect(await isRunning(w.deps, config, "web")).toBe(false)
    await stopAll(w.deps, config, ["gate", "core", "web"])
    const left = "pid now belongs to another program; left alone"
    expect(w.out).toEqual([
      `web: ${left} (pid 1002)`,
      `core: ${left} (pid 1001)`,
      `gate: ${left} (pid 1000)`,
    ])
    expect(w.signalled).toEqual([])
  })

  it("still name the running stack when the clock was wrong at boot and jumped forward later", async () => {
    const w = world()
    await main(["prod", "--background"], w.deps)
    // The boot time is read off the clock, so it moves with it.
    await w.deps.clock.sleep(24 * 60 * MINUTE)
    w.deps.bootedAt = () => 24 * 60 * MINUTE - 5 * MINUTE
    w.out.length = 0
    expect(await main(["heal"], w.deps)).toBe(0)
    expect(w.out).toEqual([])
    expect(w.procs).toHaveLength(3)
    expect(await main(["stop"], w.deps)).toBe(0)
    expect(w.out.slice(0, 3)).toEqual([
      "web: stopped (pid 1002)",
      "core: stopped (pid 1001)",
      "gate: stopped (pid 1000)",
    ])
    expect(names(w)).toEqual([])
  })
})

describe("restart", () => {
  /** Runs what the login agent's boot runs, once, a few polls after launchd has loaded it. */
  const bootsAfter = (w: ReturnType<typeof world>, polls: number) => {
    const { sleep } = w.deps.clock
    let left = polls
    w.deps.clock.sleep = async (ms) => {
      await sleep(ms)
      if (w.agentLoaded() && left-- === 0) await main(["boot"], w.deps)
    }
  }
  const KEPT =
    "Kept the version that was running (gate, core, web). Fix that, then run pnpm stack:update again."

  it("stops the stack and loads the login agent again, whose boot starts the new code", async () => {
    const w = world()
    expect(await main(["install"], w.deps)).toBe(0)
    await main(["prod", "--background"], w.deps)
    w.launchctlCalls.length = 0
    bootsAfter(w, 3)
    expect(await main(["restart"], w.deps)).toBe(0)
    // It returned only once the agent's boot had started all three on the new build.
    expect(names(w)).toEqual(["gate", "core", "web"])
    expect(
      w.launchctlCalls.filter((call) => !call.startsWith("print"))
    ).toEqual(["bootout gui/501/com.eido.stack", `bootstrap gui/501 ${PLIST}`])
    // Once before the old version stops, and once by the boot, from the build cache.
    expect(w.builds()).toBe(3)
    expect(w.err).toEqual([])
  })

  it("builds the new version while the old one still runs", async () => {
    const w = world()
    await main(["prod", "--background"], w.deps)
    const { build } = w.deps
    let during: string[] = []
    w.deps.build = () => {
      during = names(w)
      return build()
    }
    expect(await main(["restart"], w.deps)).toBe(0)
    expect(during).toEqual(["gate", "core", "web"])
    expect(w.procs.slice(0, 3).some((p) => p.alive)).toBe(false)
    expect(names(w)).toEqual(["gate", "core", "web"])
    // The web app being served is replaced only once its process has stopped.
    expect(w.webBuild).toEqual(["stage", "swap", "stage", "swap"])
    expect(w.launchctlCalls.some((c) => c.startsWith("bootstrap"))).toBe(false)
  })

  const untouched = (w: ReturnType<typeof world>) => {
    expect(w.procs).toHaveLength(3)
    expect(names(w)).toEqual(["gate", "core", "web"])
    expect(w.webBuild).toEqual(["stage", "swap"])
    expect(w.launchctlCalls).toEqual([])
  }

  it("keeps the running version when the build fails", async () => {
    const options: Parameters<typeof world>[0] = {}
    const w = world(options)
    await main(["prod", "--background"], w.deps)
    w.files.set(PLIST, "<plist/>")
    options.buildCode = 2
    expect(await main(["restart"], w.deps)).toBe(1)
    expect(w.err).toEqual([
      "FAIL: the build exited with code 2; nothing was replaced.",
      KEPT,
    ])
    untouched(w)
  })

  it("keeps the running version when a check fails, naming the check and its fix", async () => {
    const options: Parameters<typeof world>[0] = {}
    const w = world(options)
    await main(["prod", "--background"], w.deps)
    options.tailscaleDown = true
    expect(await main(["restart"], w.deps)).toBe(1)
    expect(w.err).toEqual([
      "FAIL: Tailscale is not running on this Mac. No phone or other computer can open eido.",
      "      phone-access.tailscale: tailscale status failed: failed to connect to local tailscaled",
      "      Open Tailscale: open -a Tailscale",
      KEPT,
    ])
    expect(w.builds()).toBe(1)
    untouched(w)
  })

  it("keeps the running version when the new web build cannot be copied", async () => {
    const options: Parameters<typeof world>[0] = {}
    const w = world(options)
    await main(["prod", "--background"], w.deps)
    options.stageFails = "ENOSPC: no space left on device, copyfile"
    expect(await main(["restart"], w.deps)).toBe(1)
    expect(w.err).toEqual([
      "FAIL: ENOSPC: no space left on device, copyfile",
      KEPT,
    ])
    untouched(w)
  })

  it("keeps the running version when another program holds one of its ports", async () => {
    const options: Parameters<typeof world>[0] = {}
    const w = world(options)
    await main(["prod", "--background"], w.deps)
    options.foreign = { 3000: "p5695\ncnode\n" }
    expect(await main(["restart"], w.deps)).toBe(1)
    expect(w.err).toEqual([
      "FAIL: Another program uses a port that eido needs: 3000 (node). Close that program, then start eido.",
      "      mac.ports: 3000 (web) is in use by pid 5695 (node); close it, or set EIDO_WEB_PORT in stack.env",
      "      Start eido: pnpm stack:prod --background",
      KEPT,
    ])
    untouched(w)
  })

  it("says nothing was running when there was no version to keep", async () => {
    const w = world({ buildCode: 2 })
    expect(await main(["restart"], w.deps)).toBe(1)
    expect(w.err.at(-1)).toBe(
      "Nothing was running, and nothing was started. Fix that, then run pnpm stack:update again."
    )
    expect(w.procs).toEqual([])
  })

  it("ends as soon as launchd reports the boot failed, with the reason it logged and what is down", async () => {
    const w = world({ agentExits: 1 })
    expect(await main(["install"], w.deps)).toBe(0)
    const errLog = "/home/u/Library/Logs/eido-dev/stack.err.log"
    w.files.set(errLog, "FAIL: an older failure\n")
    const { sleep } = w.deps.clock
    w.deps.clock.sleep = async (ms) => {
      await sleep(ms)
      w.files.set(
        errLog,
        "FAIL: an older failure\nFAIL: web exited with code 1 before it answered; see /l/web.log\n"
      )
    }
    const from = w.deps.clock.now()
    expect(await main(["restart"], w.deps)).toBe(1)
    expect(w.err).toEqual([
      "FAIL: web exited with code 1 before it answered; see /l/web.log",
      "eido is down: gate, core, web do not answer.",
      "Run pnpm stack:doctor to see what to fix.",
      "The login agent keeps trying to start it.",
    ])
    expect(w.deps.clock.now() - from).toBeLessThan(10_000)
  })

  it("fails and names the logs when the agent's stack never answers", async () => {
    const w = world()
    expect(await main(["install"], w.deps)).toBe(0)
    expect(await main(["restart"], w.deps)).toBe(1)
    expect(w.err).toEqual([
      "FAIL: gate did not answer within 5 minutes; see /home/u/Library/Logs/eido-dev/stack.err.log and /home/u/Library/Logs/eido-dev/stack.out.log",
      "eido is down: gate, core, web do not answer.",
      "Run pnpm stack:doctor to see what to fix.",
    ])
  })

  it("says what is down when the new version does not come up without the agent", async () => {
    const options: Parameters<typeof world>[0] = {}
    const w = world(options)
    await main(["prod", "--background"], w.deps)
    options.failToStart = "web"
    expect(await main(["restart"], w.deps)).toBe(1)
    expect(w.err).toEqual([
      "FAIL: web exited with code 1 before it answered; see /home/u/Library/Logs/eido-dev/web.log",
      "eido is down: gate, core, web do not answer.",
      "Run pnpm stack:doctor to see what to fix.",
    ])
  })

  it("starts the new version itself when launchd refuses the agent", async () => {
    const w = world({ launchctlFails: "bootstrap" })
    await main(["prod", "--background"], w.deps)
    w.files.set(PLIST, "<plist/>")
    expect(await main(["restart"], w.deps)).toBe(1)
    expect(names(w)).toEqual(["gate", "core", "web"])
    expect(w.err).toEqual([
      "FAIL: launchctl bootstrap: bootstrap failed: Input/output error",
      "Starting eido without the login agent, so it will not start at login or after a crash until pnpm stack:install works.",
    ])
  })
})

const FILLED = [
  `EIDO_GATE_KEYCHAIN_PATH=${"'"}${KEYCHAIN}${"'"}`,
  "EIDO_PUSH_VAPID_SUBJECT=mailto:owner@example.invalid",
  "EIDO_GMAIL_CLIENT_ID=send.example.invalid",
  "EIDO_GMAIL_READ_CLIENT_ID=read.example.invalid",
  "",
].join("\n")

/** The last line of a first install. */
const PHONE = `Open https://${HOST}:8443/enroll on your phone and type this code: ABCD-EFGH`

const gateOf = (w: ReturnType<typeof world>) =>
  w.procs.find((p) => p.spec.name === "gate")

describe("stack.env", () => {
  it("starts the gate with the keychain, push and Gmail settings from the file alone", async () => {
    const w = world({ env: {}, settings: { text: FILLED } })
    expect(await main(["prod", "--background"], w.deps)).toBe(0)
    expect(gateOf(w)?.spec.env).toMatchObject({
      EIDO_GATE_KEYCHAIN_PATH: KEYCHAIN,
      EIDO_PUSH_VAPID_SUBJECT: "mailto:owner@example.invalid",
      EIDO_GMAIL_CLIENT_ID: "send.example.invalid",
      EIDO_GMAIL_READ_CLIENT_ID: "read.example.invalid",
    })
    expect(w.out).toContain(`Open https://${HOST}:8443/`)
  })

  it("lets an environment variable win over the same key in the file", async () => {
    const w = world({
      env: { EIDO_GMAIL_CLIENT_ID: "from-env.example.invalid" },
      settings: { text: FILLED },
    })
    expect(await main(["prod", "--no-serve", "--background"], w.deps)).toBe(0)
    expect(gateOf(w)?.spec.env["EIDO_GMAIL_CLIENT_ID"]).toBe(
      "from-env.example.invalid"
    )
    expect(gateOf(w)?.spec.env["EIDO_GMAIL_READ_CLIENT_ID"]).toBe(
      "read.example.invalid"
    )
  })

  it("fails on an unknown key, naming it, and starts nothing", async () => {
    const w = world({ settings: { text: "EIDO_BRIDGE_PASSWORD=hunter2\n" } })
    expect(await main(["dev", "--background"], w.deps)).toBe(1)
    expect(w.err).toEqual([
      `FAIL: ${SETTINGS}: EIDO_BRIDGE_PASSWORD is not a stack setting`,
      "Next: pnpm stack:setup",
    ])
    expect(w.procs).toEqual([])
  })

  it("refuses a file that is not mode 0600", async () => {
    const w = world({ settings: { text: FILLED, mode: 0o100644 } })
    expect(await main(["prod"], w.deps)).toBe(1)
    expect(w.err).toEqual([
      `FAIL: ${SETTINGS} has mode 0644, not 0600; fix with: chmod 600 '${SETTINGS}'`,
      "Next: pnpm stack:doctor --fix",
    ])
    expect(w.procs).toEqual([])
  })
})

describe("doctor", () => {
  it("says what each problem is, what it means and the next step, and exits 1 when one stops eido", async () => {
    const w = world()
    w.files.delete("/repo/node_modules/.modules.yaml")
    w.stats.delete(KEYCHAIN)
    expect(await main(["doctor", "--no-serve"], w.deps)).toBe(1)
    expect(w.out.slice(0, 9)).toEqual([
      expect.stringMatching(/^\d+ problems\. The first 2 stop eido\.$/),
      "",
      "1. Some of eido's own parts are not installed.",
      "   eido cannot start.",
      "   Install eido's parts again: pnpm stack:update",
      "",
      "2. eido has no keychain yet.",
      "   It has nowhere safe to keep a password or a sign-in.",
      "   Create the keychain: pnpm stack:setup",
    ])
    expect(w.out.at(-1)).toBe("Next: pnpm stack:update")
    expect(w.out.join("\n")).not.toContain("node_modules")
  })

  it("names what it saw with --details, and never a secret", async () => {
    const w = world()
    w.files.delete("/repo/node_modules/.modules.yaml")
    expect(await main(["doctor", "--no-serve", "--details"], w.deps)).toBe(1)
    const text = w.out.join("\n")
    expect(text).toContain(
      "   (mac.parts: node_modules is not installed in /repo)"
    )
    expect(text).toContain("- mac.node: ok (node v24.3.0 (>=24))")
    expect(text).not.toContain(SECRET)
  })

  it("adds what the gate knows when it answers, and says so when it does not", async () => {
    const quiet = world()
    await main(["doctor"], quiet.deps)
    expect(quiet.socketsAsked).toEqual([`${RUN}/gate-control.sock`])
    expect(quiet.out).toContain(
      "eido did not answer, so its connections were not checked. Run this again once it runs."
    )
    const w = world({ gateFacts: [fact("gmail.connection", "signed-out")] })
    await main(["doctor"], w.deps)
    expect(w.out.join("\n")).toMatch(/\d\. .*Gmail/)
    expect(w.out.join("\n")).not.toContain("did not answer")
  })

  it("prints one JSON object for programs", async () => {
    const w = world({ gateFacts: [] })
    await main(["prod", "--background"], w.deps)
    w.out.length = 0
    expect(await main(["doctor", "--json"], w.deps)).toBe(0)
    const report = JSON.parse(w.out.join("\n")) as Record<string, unknown>
    expect(report).toMatchObject({
      stops: false,
      connections: "checked",
      unchecked: [],
    })
    expect(report["facts"]).toContainEqual({
      check: "mac.processes",
      code: "running",
    })
  })

  it("still reports when stack.env cannot be read, and changes nothing", async () => {
    const w = world({ settings: { text: FILLED, mode: 0o100644 } })
    expect(await main(["doctor"], w.deps)).toBe(1)
    expect(w.err).toEqual([])
    expect(w.out.join("\n")).toContain(
      "Other accounts on this Mac can read eido's settings."
    )
    // The eido that runs is asked where the settings that are whole say it is.
    expect(w.socketsAsked).toEqual([`${RUN}/gate-control.sock`])
  })

  it("asks the gate that still runs when a line of stack.env cannot be read", async () => {
    const w = world({
      env: {},
      settings: {
        text: `EIDO_GATE_KEYCHAIN_PATH=${KEYCHAIN}\nEIDO_GATE_CONTROL_SOCKET=/s/control.sock\nEIDO_WEB_PROT=3000\n`,
      },
      gateFacts: [],
    })
    expect(await main(["doctor"], w.deps)).toBe(1)
    const text = w.out.join("\n")
    expect(text).toContain("eido cannot read all of its settings.")
    expect(text).not.toContain("did not answer")
    expect(text).not.toContain("keychain")
    expect(w.socketsAsked).toEqual(["/s/control.sock"])
    expect(w.out.at(-1)).toBe("Next: pnpm stack:setup")
  })

  it("--fix runs the repairs its problems name, says so, and looks again", async () => {
    const w = world()
    await main(["prod", "--background"], w.deps)
    running(w, "core")?.exit(1)
    w.out.length = 0
    expect(await main(["doctor", "--fix"], w.deps)).toBe(0)
    expect(w.out).toContain("Done.")
    expect(running(w, "core")).toBeDefined()
    expect(w.out.join("\n")).not.toContain("does not stay up")
    expect(
      JSON.parse(w.files.get(`${STACK}/setup.json`) ?? "{}")
    ).toMatchObject({ repaired: [{ repair: expect.any(String) as string }] })
  })

  it("--fix with nothing to repair, or eido stopped on purpose, starts nothing", async () => {
    const w = world()
    expect(await main(["doctor", "--fix"], w.deps)).toBe(1)
    expect(w.out).toContain("Nothing here can be repaired without you.")
    expect(w.procs).toEqual([])
  })

  it("--fix says when a repair did not work, and goes on", async () => {
    const options: Parameters<typeof world>[0] = {}
    const w = world(options)
    await main(["prod", "--background"], w.deps)
    running(w, "core")?.exit(1)
    options.failToStart = "core"
    w.out.length = 0
    expect(await main(["doctor", "--fix", "--json"], w.deps)).toBe(1)
    expect(w.err.join("\n")).toMatch(/That did not work: /)
    // stdout stays one JSON object.
    expect(() => {
      JSON.parse(w.out.join("\n"))
    }).not.toThrow()
  })
})

describe("what the last start leaves for doctor and web", () => {
  const COMMIT = "a".repeat(40)
  const KEPT = [`${RUN}/running-commit`, `${RUN}/start-failed`]

  it("records the commit, hands it to web, and stop removes it", async () => {
    const w = world({ head: COMMIT })
    await main(["prod", "--background"], w.deps)
    expect(w.files.get(`${RUN}/running-commit`)).toBe(`${COMMIT}\n`)
    expect(running(w, "web")?.spec.env["EIDO_RUNNING_COMMIT"]).toBe(COMMIT)
    expect(running(w, "gate")?.spec.env).not.toHaveProperty(
      "EIDO_RUNNING_COMMIT"
    )
    await main(["stop"], w.deps)
    expect(KEPT.filter((path) => w.files.has(path))).toEqual([])
  })

  it("doctor fails with all three dead, and says what to run", async () => {
    const w = world()
    await main(["prod", "--background"], w.deps)
    for (const p of w.procs) p.exit(1)
    w.out.length = 0
    expect(await main(["doctor"], w.deps)).toBe(1)
    expect(w.out[2]).toBe("1. eido is not running.")
    expect(w.out.at(-1)).toBe("Next: pnpm stack:doctor --fix")
  })

  it("doctor names a start that failed, until one works", async () => {
    const options: Parameters<typeof world>[0] = { failToStart: "web" }
    const w = world(options)
    await main(["prod", "--background"], w.deps)
    const details = async () => {
      w.out.length = 0
      const code = await main(["doctor", "--details"], w.deps)
      return { code, text: w.out.join("\n") }
    }
    expect(await details()).toEqual({
      code: 1,
      text: expect.stringContaining(
        "the last start failed: web exited with code 1 before it answered; see /home/u/Library/Logs/eido-dev/web.log"
      ) as string,
    })
    delete options.failToStart
    options.buildCode = 2
    await main(["prod", "--background"], w.deps)
    expect((await details()).text).toContain(
      "the last start failed: the build of the web app failed"
    )
    options.buildCode = 0
    await main(["prod", "--background"], w.deps)
    expect((await details()).code).toBe(0)
  })

  it("status ends with one command only when something is wrong", async () => {
    const w = world()
    const last = async () => {
      w.out.length = 0
      await main(["status"], w.deps)
      return w.out.at(-1)
    }
    expect(await last()).toBe("Next: pnpm stack:prod --background")
    await main(["prod", "--background"], w.deps)
    expect(await last()).toMatch(/^login agent/)
    running(w, "core")?.exit(1)
    expect(await last()).toBe("Next: pnpm stack:doctor")
  })
})

describe("gate", () => {
  it("runs the gate CLI with node and the same sockets, data dir and vault start gives the gate", async () => {
    const started = world({ settings: { text: FILLED } })
    await main(["prod", "--background"], started.deps)
    const w = world({ settings: { text: FILLED } })
    expect(await main(["gate", "connect", "gmail"], w.deps)).toBe(0)
    expect(w.interactive).toEqual([
      {
        command: "/bin/node",
        args: [
          "--disable-warning=ExperimentalWarning",
          "--import",
          "./src/ts-hooks.ts",
          "./src/connect.ts",
          "gmail",
        ],
        options: { cwd: "/repo/packages/gate", env: gateOf(started)?.spec.env },
      },
    ])
    expect(gateOf(started)?.spec.env).toMatchObject({
      EIDO_GATE_CONTROL_SOCKET: `${RUN}/gate-control.sock`,
      EIDO_GATE_DATA_DIR: `${STACK}/gate`,
      EIDO_GATE_KEYCHAIN_PATH: KEYCHAIN,
    })
  })

  it("falls back to localhost when Tailscale is down, and passes its exit code", async () => {
    const w = world({ tailscaleDown: true })
    w.deps.interactive = () => Promise.resolve(3)
    expect(await main(["gate", "passkeys", "list"], w.deps)).toBe(3)
  })

  it("refuses a script that is not a plain node command", () => {
    expect(() => gateScriptArgs(undefined, "connect")).toThrow(
      'packages/gate/package.json has no plain "node ..." script named connect'
    )
    expect(() =>
      gateScriptArgs(
        JSON.stringify({ scripts: { connect: "node a.ts && rm -rf x" } }),
        "connect"
      )
    ).toThrow(/no plain "node \.\.\." script named connect/)
    expect(
      gateScriptArgs(
        JSON.stringify({
          scripts: { "enrol-code": "node ./src/enrol-code.ts" },
        }),
        "enrol-code"
      )
    ).toEqual(["./src/enrol-code.ts"])
  })
})

describe("setup", () => {
  it("creates the keychain on the terminal, writes allowlisted keys and says where to go on", async () => {
    const w = world({ env: {} })
    w.stats.delete(KEYCHAIN)
    w.deps.interactive = (command, args, runOptions) => {
      w.interactive.push({ command, args, options: runOptions })
      w.stats.set(KEYCHAIN, { isFile: true, mode: 0o100600, size: 1 })
      return Promise.resolve(0)
    }
    expect(await main(["setup"], w.deps)).toBe(0)
    expect(w.interactive).toHaveLength(1)
    expect(w.interactive[0]).toMatchObject({ command: "/bin/zsh" })
    expect(w.interactive[0]?.args.slice(-3, -2)).toEqual([KEYCHAIN])
    expect(
      w.files
        .get(SETTINGS)
        ?.split("\n")
        .filter((l) => /^[A-Z]/.test(l))
    ).toEqual([`EIDO_GATE_KEYCHAIN_PATH=${KEYCHAIN}`])
    expect(w.out.at(-1)).toBe("Next: pnpm stack:bootstrap")
  })

  it("ends with one line for the phone when the gate is running (#660)", async () => {
    const w = world({
      settings: { text: FILLED },
      stored: true,
      enrolmentCode: "ABCD-EFGH",
    })
    expect(await main(["prod", "--background"], w.deps)).toBe(0)
    expect(await main(["setup"], w.deps)).toBe(0)
    expect(w.interactive).toEqual([])
    expect(w.out.slice(-2)).toEqual([
      "The code works once, for ten minutes.",
      PHONE,
    ])
  })

  it("names what still stops eido, and gives no code", async () => {
    const w = world({
      settings: { text: FILLED },
      stored: true,
      enrolmentCode: "ABCD-EFGH",
    })
    w.files.delete("/repo/node_modules/.modules.yaml")
    expect(await main(["setup"], w.deps)).toBe(1)
    expect(w.err).toEqual([
      "FAIL: Some of eido's own parts are not installed. eido cannot start.",
      "      mac.parts: node_modules is not installed in /repo",
      "      Install eido's parts again: pnpm stack:update",
    ])
    expect(w.out.join("\n")).not.toContain("ABCD")
  })

  it("fails, saying how to see why, when the gate gives no code", async () => {
    const w = world({ settings: { text: FILLED }, stored: true })
    expect(await main(["prod", "--background"], w.deps)).toBe(0)
    expect(await main(["setup"], w.deps)).toBe(1)
    expect(w.err).toEqual([
      "FAIL: eido runs, but gave no code for your phone. Run pnpm stack:gate enrol-code to see why.",
    ])
  })

  it("stops when the keychain could not be created", async () => {
    const w = world({ env: {} })
    w.stats.delete(KEYCHAIN)
    w.deps.interactive = () => Promise.resolve(1)
    expect(await main(["setup"], w.deps)).toBe(1)
    expect(w.err).toEqual(["Run this again to go on from here."])
    expect(w.files.has(SETTINGS)).toBe(false)
  })

  it("parses setup, doctor and gate", () => {
    expect(parseArgs(["setup"])).toEqual({
      command: "setup",
      flags: { serve: true, background: false },
    })
    expect(parseArgs(["setup", "--no-serve"])).toBeUndefined()
    expect(parseArgs(["doctor", "--no-serve", "--fix"])).toEqual({
      command: "doctor",
      serve: false,
      flags: { details: false, json: false, fix: true },
    })
    // What `stack update` hands over to a checkout's own code (ADR 0025); the doctor is that already.
    expect(parseArgs(["doctor", "--here"])).toMatchObject({ serve: true })
    expect(parseArgs(["doctor", "--background"])).toBeUndefined()
    expect(parseArgs(["gate", "connect", "gmail"])).toEqual({
      command: "gate",
      script: "connect",
      args: ["gmail"],
    })
    expect(parseArgs(["gate", "rm"])).toBeUndefined()
  })
})

describe("reload", () => {
  it("starts every part that runs again on the build it has, and leaves a stopped eido stopped", async () => {
    const w = world()
    expect(await main(["reload"], w.deps)).toBe(0)
    expect(w.out).toEqual([
      "eido is stopped; it reads its settings when it starts.",
    ])
    await main(["prod", "--background"], w.deps)
    const before = w.procs.filter((p) => p.alive).map((p) => p.pid)
    expect(await main(["reload"], w.deps)).toBe(0)
    const after = w.procs.filter((p) => p.alive)
    expect(after.map((p) => p.spec.name)).toEqual(["gate", "core", "web"])
    expect(after.filter((p) => before.includes(p.pid))).toEqual([])
    expect(w.builds()).toBe(1)
  })

  it("owes a start when it does not come back, so heal tries again", async () => {
    const options: Parameters<typeof world>[0] = {}
    const w = world(options)
    await main(["prod", "--background"], w.deps)
    options.failToStart = "gate"
    expect(await main(["reload"], w.deps)).toBe(1)
    expect(JSON.parse(w.files.get(`${RUN}/heal.json`) ?? "{}")).toMatchObject({
      pending: true,
    })
  })
})

describe("bootstrap (#648)", () => {
  const fresh = (options: Parameters<typeof world>[0] = {}) =>
    world({
      env: {},
      settings: { text: FILLED },
      stored: true,
      enrolmentCode: "ABCD-EFGH",
      ...options,
    })

  it("takes a fresh install to the phone with no exported variables", async () => {
    const w = fresh()
    expect(await main(["bootstrap"], w.deps)).toBe(0)
    expect(w.interactive.map((c) => [c.command, ...c.args].join(" "))).toEqual([
      "/bin/node --disable-warning=ExperimentalWarning /repo/infra/llama/bin.ts fetch --build-only",
    ])
    expect(w.procs.map((p) => p.spec.name)).toEqual(["gate", "core", "web"])
    expect(w.builds()).toBe(1)
    expect(w.launchctlCalls).toEqual([
      "print gui/501/com.eido.stack",
      "bootstrap gui/501 /home/u/Library/LaunchAgents/com.eido.stack.plist",
    ])
    expect(w.out.filter((line) => /^\[\d\/\d\]/.test(line))).toEqual([
      "[1/4] Fetch the program that runs the AI model",
      "[2/4] Make a safe place for your sign-ins",
      "[3/4] Start eido (the first time takes a few minutes)",
      "[4/4] Start eido at every login",
    ])
    expect(w.out.at(-1)).toBe(PHONE)
  })

  it("runs pnpm through the pnpm that started it when npm_execpath names it", () => {
    const by = (script?: string) =>
      pnpmCommand({ nodePath: "/bin/node", env: { npm_execpath: script } }, [
        "install",
      ])
    expect(by("/pnpm/pnpm.cjs")).toEqual({
      command: "/bin/node",
      args: ["/pnpm/pnpm.cjs", "install"],
    })
    expect(by()).toEqual({ command: "pnpm", args: ["install"] })
  })

  it("starts without a model: the download is a step in the app (#628)", async () => {
    const w = fresh()
    w.stats.delete(MODEL)
    expect(await main(["bootstrap"], w.deps)).toBe(0)
    expect(w.procs.every((p) => p.alive)).toBe(true)
    expect(w.out.at(-1)).toBe(PHONE)
  })

  it("still refuses to start on a model that fails its pin", async () => {
    const w = world({ settings: { text: FILLED } })
    w.stats.set(MODEL, { isFile: true, mode: 0o100644, size: 12 })
    expect(await main(["boot"], w.deps)).toBe(1)
    expect(w.procs).toEqual([])
  })

  it("goes on from a start that was cut off after the gate", async () => {
    const w = await cutOff(fresh())
    expect(await main(["bootstrap"], w.deps)).toBe(0)
    expect(w.out).toContain(
      "An earlier start did not finish. Starting eido again."
    )
    expect(names(w)).toEqual(["gate", "core", "web"])
    expect(w.out.at(-1)).toBe(PHONE)
  })

  it("leaves core stopped when the owner stopped it", async () => {
    const w = fresh()
    await main(["bootstrap"], w.deps)
    running(w, "core")?.exit(0)
    w.files.delete(`${RUN}/core.pid`)
    expect(await main(["bootstrap"], w.deps)).toBe(0)
    expect(names(w)).toEqual(["gate", "web"])
  })

  it("issues no code once a passkey exists", async () => {
    const w = fresh({ enrolled: true })
    expect(await main(["bootstrap"], w.deps)).toBe(0)
    expect(w.out.join("\n")).not.toContain("ABCD")
    expect(w.out.at(-1)).toBe(
      `Next: open https://${HOST}:8443/ and go on there.`
    )
  })

  it("stops at the first step that fails, starts nothing and says it can go on from there", async () => {
    const w = fresh()
    w.deps.interactive = () => Promise.resolve(7)
    expect(await main(["bootstrap"], w.deps)).toBe(7)
    expect(w.err).toEqual([
      "FAIL: llama fetch --build-only exited with code 7",
      "Then run pnpm stack:bootstrap again; it goes on from here.",
    ])
    expect(w.procs).toEqual([])
    expect(w.launchctlCalls).toEqual([])
  })

  it("picks up after a start or a login agent that failed", async () => {
    const options: Parameters<typeof world>[0] = {
      env: {},
      settings: { text: FILLED },
      stored: true,
      enrolmentCode: "ABCD-EFGH",
      failToStart: "core",
      launchctlFails: "bootstrap",
    }
    const w = world(options)
    expect(await main(["bootstrap"], w.deps)).toBe(1)
    expect(w.err.at(-1)).toMatch(/goes on from here/)
    delete options.failToStart
    expect(await main(["bootstrap"], w.deps)).toBe(1)
    expect(w.err.at(-1)).toMatch(/goes on from here/)
    expect(running(w, "core")).toBeDefined()
    delete options.launchctlFails
    expect(await main(["bootstrap"], w.deps)).toBe(0)
    expect(w.out.at(-1)).toBe(PHONE)
  })

  it("leaves a running stack and a loaded login agent alone when run again", async () => {
    const w = fresh()
    await main(["bootstrap"], w.deps)
    for (const path of w.files.keys())
      if (path.endsWith("com.eido.stack.plist"))
        for (const [, named = ""] of (w.files.get(path) ?? "").matchAll(
          /<string>(\/[^<]*)<\/string>/g
        ))
          if (!w.files.has(named)) w.files.set(named, "")
    w.out.length = 0
    w.launchctlCalls.length = 0
    expect(await main(["bootstrap"], w.deps)).toBe(0)
    expect(w.builds()).toBe(1)
    expect(w.launchctlCalls).toEqual(["print gui/501/com.eido.stack"])
    expect(w.out).toContain(
      "boot: gate, core, web already running; the stack is left as it is"
    )
  })

  it("off macOS starts the stack and points at ADR 0013 for login start", async () => {
    const w = fresh()
    w.deps.platform = "linux"
    const root = "/home/u/.local/share/eido-dev"
    w.stats.set(`${root}/models/gemma-4-26B_q4_0-it.gguf`, {
      isFile: true,
      mode: 0o100644,
      size: 14439363584,
    })
    const files = w.deps.files
    w.deps.files = {
      ...files,
      exists: (path) =>
        path.endsWith("/gate-data-plane.sock") || files.exists(path),
    }
    const exec = w.deps.exec
    w.deps.exec = (command, args) =>
      command === `${root}/llama.cpp/b11149/llama-server`
        ? Promise.resolve({
            code: 0,
            stdout: "",
            stderr: "version: 0.5.0-dev (build 11149, commit d2e54583c)",
          })
        : exec(command, args)
    const code = await main(["bootstrap"], w.deps)
    expect(w.err).toEqual([])
    expect(code).toBe(0)
    expect(w.out).toContain(
      "[3/3] Start eido (the first time takes a few minutes)"
    )
    expect(w.launchctlCalls).toEqual([])
    expect(w.out).toContain(
      "Start at login is macOS only (ADR 0013); after a restart run pnpm stack:prod --background."
    )
  })

  it("rejects arguments", () => {
    expect(parseArgs(["bootstrap", "--background"])).toBeUndefined()
    expect(parseArgs(["bootstrap"])).toEqual({
      command: "bootstrap",
      flags: { serve: true, background: false },
    })
  })
})

describe("an installed version (ADR 0025)", () => {
  const COMMIT = "c".repeat(40)
  const ROOT = `/s/app/versions/${COMMIT}`
  /** The same Mac with the code in a version's own directory. */
  function installed(options: Parameters<typeof world>[0] = {}) {
    const w = world({ prebuilt: true, ...options })
    for (const [path, text] of [...w.files])
      if (path.startsWith("/repo/"))
        w.files.set(path.replace("/repo", ROOT), text)
    w.deps.repoRoot = ROOT
    return w
  }

  it("starts on the build it has and is named by its directory, without git", async () => {
    const w = installed()
    expect(await main(["prod", "--background"], w.deps)).toBe(0)
    expect(w.builds()).toBe(0)
    expect(w.webBuild).toEqual([])
    expect(w.files.get(`${RUN}/running-commit`)).toBe(`${COMMIT}\n`)
    expect(
      w.procs.find(({ spec }) => spec.name === "web")?.spec.env
    ).toMatchObject({ EIDO_RUNNING_COMMIT: COMMIT })
  })

  it("restarts the same version without building", async () => {
    const w = installed()
    await main(["prod", "--background"], w.deps)
    expect(await main(["restart"], w.deps)).toBe(0)
    expect(w.builds()).toBe(0)
    expect(w.procs.filter(({ alive }) => alive)).toHaveLength(3)
  })

  it("builds again when the web settings its build was made with changed", async () => {
    const w = installed({ prebuilt: false })
    expect(await main(["prod", "--background"], w.deps)).toBe(0)
    expect(w.builds()).toBe(1)
    expect(w.webBuild).toEqual(["stage", "swap"])
  })

  it("puts `current` in the login agent, never the directory an update removes", async () => {
    const w = installed()
    expect(await main(["install"], w.deps)).toBe(0)
    const plist = w.files.get(
      "/home/u/Library/LaunchAgents/com.eido.stack.plist"
    )
    // Whole or not at all, and not at all when it is as it was.
    const { replace } = w.deps.files
    w.deps.files.replace = () => {
      throw new Error("the disk is full")
    }
    expect(await main(["install"], w.deps)).toBe(0)
    w.deps.files.replace = replace
    expect(plist).toContain("/s/app/current/infra/stack/supervisor-main.ts")
    expect(plist).not.toContain("/versions/")
  })
})

describe("while an update is on its way (ADR 0025)", () => {
  const STARTS = [
    ["prod", "--background"],
    ["dev"],
    ["boot"],
    ["restart"],
    ["install"],
    ["bootstrap"],
  ]

  it.each(STARTS)("%s starts nothing", async (...argv) => {
    for (const [updateTurn, words] of [
      ["wait", "is being updated"],
      ["recover", "pnpm stack:update"],
    ] as const) {
      const w = world({ updateTurn, settings: { text: "" } })
      expect(await main(argv, w.deps)).toBe(1)
      expect(w.err.join("\n")).toContain(words)
      expect(w.procs).toEqual([])
      expect(w.launchctlCalls).toEqual([])
      expect(w.interactive).toEqual([])
    }
  })

  it("the login agent's boot starts what the update says may start", async () => {
    const w = world({ updateTurn: "go" })
    expect(await main(["boot"], w.deps)).toBe(0)
    expect(w.procs).toHaveLength(3)
  })

  it("heal starts nothing at any point of it", async () => {
    for (const updateTurn of ["go", "wait", "recover"] as const) {
      const w = world({ updateTurn })
      w.files.set(
        `${RUN}/gate.pid`,
        JSON.stringify({
          name: "gate",
          pid: 999,
          marker: "src/main.ts",
          mode: "prod",
        })
      )
      expect(await main(["heal"], w.deps)).toBe(0)
      expect(w.procs).toEqual([])
      expect(w.files.has(`${RUN}/gate.pid`)).toBe(true)
    }
  })

  it("heal does not go on when an update begins while it looks again", async () => {
    const w = world()
    w.files.set(
      `${RUN}/gate.pid`,
      JSON.stringify({
        name: "gate",
        pid: 999,
        marker: "src/main.ts",
        mode: "prod",
      })
    )
    let begun = false
    w.deps.updating = () => begun
    const sleep = w.deps.clock.sleep
    w.deps.clock.sleep = (ms) => {
      begun = true
      return sleep(ms)
    }
    expect(await main(["heal"], w.deps)).toBe(0)
    expect(w.procs).toEqual([])
  })

  it("stop does not take away what the update is trying, and works after a cut before that", async () => {
    const waiting = world({ updateTurn: "wait" })
    expect(await main(["stop"], waiting.deps)).toBe(1)
    const cut = world({ updateTurn: "recover" })
    expect(await main(["stop"], cut.deps)).toBe(0)
    // From here on whoever finishes the update starts eido, so no stop is said to have been made.
    cut.deps.replacing = () => true
    expect(await main(["stop"], cut.deps)).toBe(1)
    expect(cut.err.join("\n")).toContain("pnpm stack:update to finish it")
  })

  it("stop is taken while the new version is only made ready, and not once it is started", async () => {
    const building = world({ updateTurn: "go" })
    expect(await main(["stop"], building.deps)).toBe(0)
    expect(building.out.join("\n")).toContain("eido stays stopped")
    const starting = world({ updateTurn: "go" })
    starting.deps.replacing = () => true
    expect(await main(["stop"], starting.deps)).toBe(1)
    expect(starting.err.join("\n")).toContain("is being updated")
    const none = world()
    await main(["stop"], none.deps)
    expect(none.out.join("\n")).not.toContain("update")
  })

  it("reload is refused while the update decides what runs, and not before", async () => {
    const w = world({ stored: true })
    await main(["prod", "--background"], w.deps)
    const before = names(w)
    const pids = w.procs.map(({ pid }) => pid)
    w.deps.updateTurn = () => "wait"
    expect(await main(["reload"], w.deps)).toBe(1)
    expect(w.err.join("\n")).toContain("is being updated")
    expect(names(w)).toEqual(before)
    expect(w.procs.map(({ pid }) => pid)).toEqual(pids)
    w.deps.updateTurn = () => "go"
    expect(await main(["reload"], w.deps)).toBe(0)
    expect(w.procs).toHaveLength(6)
  })

  it.each([
    ["a start", ["prod", "--background"], []],
    ["a start in this window", ["prod"], []],
    ["a reload", ["reload"], [["prod", "--background"]]],
  ])(
    "%s that is under way when an update begins to replace eido starts nothing more, and leaves the update's own parts alone",
    async (_, argv, first) => {
      const w = world()
      for (const before of first) await main(before, w.deps)
      const { launch } = w.deps
      const theirs = JSON.stringify({
        name: "gate",
        pid: 4242,
        marker: "src/main.ts",
        mode: "prod",
      })
      w.deps.launch = (spec, options) => {
        const launched = launch(spec, options)
        // The update has stopped this one, and tries its own on the same databases.
        w.deps.updateTurn = () => "wait"
        running(w, "gate")?.exit(null)
        queueMicrotask(() => w.files.set(`${RUN}/gate.pid`, theirs))
        return launched
      }
      await main(argv, w.deps)
      expect(names(w)).toEqual([])
      expect(w.files.get(`${RUN}/gate.pid`)).toBe(theirs)
    }
  )

  it("a journal nobody can read stops a start with the reason", async () => {
    const w = world()
    w.deps.updateTurn = () => {
      throw new Error("app/update.json cannot be read")
    }
    expect(await main(["boot"], w.deps)).toBe(1)
    expect(w.err).toEqual(["FAIL: app/update.json cannot be read"])
    expect(w.procs).toEqual([])
  })
})

describe("a stack.env that cannot be used", () => {
  const FILE = [
    `EIDO_GATE_KEYCHAIN_PATH=${KEYCHAIN}`,
    "EIDO_UPDATE_CHECK=1",
    "EIDO_WEB_PROT=3000",
    "\u0001\u0002rubbish",
    "",
  ].join("\n")
  const run = async (text: string, mode?: number, command = "setup") => {
    const w = world({
      env: {},
      stored: true,
      settings: { text, ...(mode === undefined ? {} : { mode }) },
    })
    const code = await main([command], w.deps)
    return { w, code, kept: () => w.files.get(SETTINGS) ?? "" }
  }
  const doctorSays = async (w: ReturnType<typeof world>) => {
    w.out.length = 0
    await main(["doctor"], w.deps)
    return w.out.join("\n")
  }

  /** An eido that started with `before`, and whose settings are damaged since. */
  const damaged = async (before: string, now: string) => {
    const w = world({
      env: {},
      stored: true,
      settings: { text: before },
      enrolmentCode: "ABCD-EFGH",
    })
    expect(await main(["prod", "--background"], w.deps)).toBe(0)
    w.files.set(SETTINGS, now)
    w.out.length = 0
    return w
  }
  const LIMITS = [
    `EIDO_GATE_KEYCHAIN_PATH=${KEYCHAIN}`,
    "EIDO_ASSISTANT_RELAY_URL=http://127.0.0.1:23917",
    "EIDO_ASSISTANT_SURFACES=status",
    "",
  ].join("\n")
  const envOf = (w: ReturnType<typeof world>, name: string) =>
    w.procs.filter((p) => p.spec.name === name).at(-1)?.spec.env ?? {}

  it("bootstrap puts a lost limit back, and stops once so the owner sees it", async () => {
    const w = await damaged(LIMITS, LIMITS.replace("=status", "='status"))
    const started = w.procs.length
    expect(await main(["bootstrap"], w.deps)).toBe(1)
    expect(w.out).toContain(
      "As they were when eido last started: EIDO_ASSISTANT_SURFACES."
    )
    expect(w.err.at(-1)).toContain("Run pnpm stack:bootstrap again")
    expect(w.procs).toHaveLength(started)
    await main(["stop"], w.deps)
    await main(["bootstrap"], w.deps)
    expect(w.procs.length).toBeGreaterThan(started)
    expect(envOf(w, "gate")["EIDO_ASSISTANT_SURFACES"]).toBe("status")
  })

  it.each([
    ["when eido can put it back", LIMITS, "pnpm stack:doctor --fix"],
    ["when only the owner can", undefined, "pnpm stack:setup"],
  ])("a start says what puts it right, %s", async (_, before, next) => {
    const text = LIMITS.replace("=status", "='status")
    const w =
      before === undefined
        ? (await run(text, undefined, "doctor")).w
        : await damaged(before, text)
    const started = w.procs.length
    w.err.length = 0
    expect(await main(["prod", "--background"], w.deps)).toBe(1)
    expect(w.err.at(-1)).toBe(`Next: ${next}`)
    expect(w.procs).toHaveLength(started)
  })

  it.each(["setup", "bootstrap"])(
    "%s starts nothing and changes nothing when nobody knows what is lost",
    async (command) => {
      const text = `EIDO_GATE_KEYCHAIN_PATH=${KEYCHAIN}\nEIDO_STACK_PLANE='split\n`
      const { w, code, kept } = await run(text, undefined, command)
      expect(code).toBe(1)
      expect(w.err).toHaveLength(1)
      expect(w.err[0]).toMatch(/EIDO_STACK_PLANE: line 2 cannot be read/)
      expect(w.err[0]).toContain(`open -e '${SETTINGS}'`)
      expect(kept()).toBe(text)
      expect(w.procs).toEqual([])
      expect(await doctorSays(w)).toMatch(
        /cannot read all of its settings\.\n +Damaged: EIDO_STACK_PLANE\./
      )
      expect(w.out.at(-1)).toBe("Next: pnpm stack:setup")
    }
  )

  it("doctor --fix puts the settings back before it starts anything", async () => {
    const w = await damaged(LIMITS, LIMITS.replace("=status", "='status"))
    const { launch } = w.deps
    const limits: (string | undefined)[] = []
    w.deps.launch = (spec, options) => {
      limits.push(spec.env["EIDO_ASSISTANT_SURFACES"])
      return launch(spec, options)
    }
    w.procs.find(({ spec }) => spec.name === "gate")?.exit(1)
    await main(["doctor", "--fix"], w.deps)
    expect(limits[0]).toBe("status")
    expect(w.files.get(SETTINGS)).toContain("EIDO_ASSISTANT_SURFACES=status\n")
    const report = w.out.findIndex((line) => /^\d+ problems?\./.test(line))
    expect(w.out.slice(report).join("\n")).not.toContain("cannot read all")
  })

  it("doctor says that a part is down also while other accounts can read the settings", async () => {
    const w = await damaged(LIMITS, LIMITS)
    w.deps.files.setMode(SETTINGS, 0o644)
    w.deps.update = () => Promise.reject(new Error("has mode 0644"))
    for (const { spec, exit } of w.procs) if (spec.name === "web") exit(1)
    const says = await doctorSays(w)
    expect(says).toContain(
      "Other accounts on this Mac can read eido's settings."
    )
    expect(says).toMatch(/the app/)
    expect(says).not.toContain("could not be made")
    expect(says).toContain("Next: pnpm stack:doctor --fix")
  })

  it("setup keeps a copy, carries over what is whole, and names the rest", async () => {
    const w = await damaged(`EIDO_GATE_KEYCHAIN_PATH=${KEYCHAIN}\n`, FILE)
    expect(await main(["setup"], w.deps)).toBe(0)
    const kept = () => w.files.get(SETTINGS) ?? ""
    expect(kept()).toContain(`EIDO_GATE_KEYCHAIN_PATH=${KEYCHAIN}`)
    expect(kept()).toContain("EIDO_UPDATE_CHECK=1")
    expect(kept()).not.toMatch(/PROT|rubbish/)
    const copy = [...w.files.keys()].find((path) =>
      path.startsWith(`${SETTINGS}.damaged-`)
    )
    expect(w.files.get(copy ?? "")).toBe(FILE)
    expect(w.stats.get(copy ?? "")?.mode).toBe(0o100600)
    expect(w.out).toEqual(
      expect.arrayContaining([
        "Left out, as nothing is known of it: EIDO_WEB_PROT, line 4.",
      ])
    )
    expect(await doctorSays(w)).not.toContain("settings")
  })

  it("setup finds the keychain again when the line that names it was cut off", async () => {
    for (const cut of [
      "# mine\n",
      `EIDO_GATE_KEYCHAIN_PATH=${KEYCHAIN.slice(0, 20)}`,
    ]) {
      const w = world({ env: {}, stored: true, settings: { text: cut } })
      expect(await doctorSays(w)).toContain(
        "eido's keychain is on this Mac, but eido's settings no longer say where."
      )
      expect(await main(["setup"], w.deps)).toBe(0)
      expect(w.interactive).toEqual([])
      expect(w.files.get(SETTINGS)).toContain(
        `EIDO_GATE_KEYCHAIN_PATH=${KEYCHAIN}\n`
      )
      expect(await doctorSays(w)).not.toContain("keychain")
    }
  })

  it("setup makes a file others can read the owner's alone, and changes nothing in it", async () => {
    const text = `EIDO_GATE_KEYCHAIN_PATH=${KEYCHAIN}\n`
    const { w, code } = await run(text, 0o100644)
    expect(code).toBe(0)
    expect(w.stats.get(SETTINGS)?.mode).toBe(0o100600)
    expect(w.out.join("\n")).not.toContain("Left out")
    expect(await doctorSays(w)).not.toContain("Other accounts")
  })

  it("stop still stops what runs", async () => {
    const w = await damaged(LIMITS, FILE)
    expect(await main(["stop"], w.deps)).toBe(0)
    expect(w.procs.filter(({ alive }) => alive)).toEqual([])
    expect(w.files.get(SETTINGS)).toBe(FILE)
  })

  it("no other command goes on with it", async () => {
    const { w, code, kept } = await run(FILE, undefined, "reload")
    expect(code).toBe(1)
    expect(w.err[0]).toMatch(
      /stack\.env: EIDO_WEB_PROT is not a stack setting; line 4 cannot be read$/
    )
    expect(kept()).toBe(FILE)
  })
})

describe("the serve routes and who wants them", () => {
  const served = (w: ReturnType<typeof world>) =>
    Object.values(w.serve.Web ?? {}).flatMap(({ Handlers }) =>
      Object.keys(Handlers ?? {})
    )
  const crash = (w: ReturnType<typeof world>) => {
    for (const proc of w.procs) if (proc.alive) proc.exit(1)
  }
  const alive = (w: ReturnType<typeof world>) =>
    w.procs.filter((p) => p.alive).map((p) => p.spec.name)
  const ROUTES = ["/", "/api/core", "/api/gate"]

  it("a crash after --no-serve is healed without opening an address", async () => {
    const w = world()
    await main(["prod", "--no-serve", "--background"], w.deps)
    crash(w)
    expect(await main(["heal"], w.deps)).toBe(0)
    expect(alive(w)).toEqual(["gate", "core", "web"])
    expect(served(w)).toEqual([])
    expect(w.tailscaleCalls).toEqual([])
  })

  it("routes taken away at Tailscale stay away through a crash and a login", async () => {
    const w = world()
    await main(["prod", "--background"], w.deps)
    expect(served(w)).toEqual(ROUTES)
    delete w.serve.Web
    delete w.serve.TCP
    crash(w)
    expect(await main(["heal"], w.deps)).toBe(0)
    expect(served(w)).toEqual([])
    await main(["stop"], w.deps)
    w.out.length = 0
    expect(await main(["boot"], w.deps)).toBe(0)
    expect(alive(w)).toEqual(["gate", "core", "web"])
    expect(served(w)).toEqual([])
    expect(w.out.join("\n")).toContain("pnpm stack:doctor --fix")
  })

  it("the doctor offers them, and its --fix puts them back", async () => {
    const w = world()
    await main(["prod", "--background"], w.deps)
    delete w.serve.Web
    delete w.serve.TCP
    w.out.length = 0
    expect(await main(["doctor"], w.deps)).toBe(1)
    expect(w.out.join("\n")).toContain("eido's address does not lead to eido.")
    await main(["doctor", "--fix"], w.deps)
    expect(served(w)).toEqual(ROUTES)
  })

  it("after --no-serve, --fix also starts eido again with its address", async () => {
    const w = world()
    await main(["prod", "--no-serve", "--background"], w.deps)
    const origin = () =>
      w.procs.find((p) => p.alive && p.spec.name === "gate")?.spec.env[
        "EIDO_WEBAUTHN_ORIGIN"
      ]
    expect(origin()).toContain("localhost")
    await main(["doctor", "--fix"], w.deps)
    expect(served(w)).toEqual(ROUTES)
    expect(origin()).toBe(`https://${HOST}:8443`)
    // Wanted from now on, so the next login is an ordinary one.
    expect(w.files.get(`${RUN}/serve-routes`)).toBe("on 8443\n")
  })

  it("the first login sets the address, and so does one after eido moved to another port", async () => {
    const w = world()
    // The extra web sign-in would have to be told the new port too.
    w.files.delete("/repo/apps/web/.env.local")
    expect(await main(["boot"], w.deps)).toBe(0)
    expect(served(w)).toEqual(ROUTES)
    await main(["stop"], w.deps)
    w.deps.env = { ...w.deps.env, EIDO_EDGE_PORT: "9443" }
    expect(await main(["boot"], w.deps)).toBe(0)
    expect(Object.keys(w.serve.Web ?? {})).toContain(`${HOST}:9443`)
  })
})

describe("a pid file that cannot be written", () => {
  it.each(["gate", "core"])(
    "ends the start and the process it was for (%s), so that nothing runs that nobody can stop",
    async (name) => {
      const w = world()
      const { replace } = w.deps.files
      w.deps.files.replace = (path, text) => {
        if (path === `${RUN}/${name}.pid`)
          throw Object.assign(new Error("ENOSPC: no space left on device"), {
            code: "ENOSPC",
          })
        replace(path, text)
      }
      expect(await main(["prod", "--background"], w.deps)).toBe(1)
      expect(w.err.join("\n")).toContain(
        `${name} did not start: ENOSPC: no space left on device`
      )
      expect(names(w)).toEqual([])
      expect([...w.files.keys()].filter((p) => p.endsWith(".pid"))).toEqual([])
    }
  )
})

describe("stack:stop while a start is under way", () => {
  /** Runs `stack:stop` in the middle: once `name` is launched. */
  const stopAt = (w: ReturnType<typeof world>, name: string) => {
    const { launch } = w.deps
    let stopping: Promise<number> | undefined
    w.deps.launch = (spec, options) => {
      const launched = launch(spec, options)
      if (spec.name === name) stopping ??= main(["stop"], w.deps)
      return launched
    }
    return async () => {
      await stopping
      return w.procs.filter((p) => p.alive).map((p) => p.spec.name)
    }
  }

  it.each([
    ["the start itself", ["prod", "--background"], []],
    ["a reload", ["reload"], [["prod", "--background"]]],
  ])("ends %s, and nothing comes up after it", async (_name, argv, first) => {
    const w = world()
    for (const before of first) await main(before, w.deps)
    const left = stopAt(w, "gate")
    await main(argv, w.deps)
    expect(await left()).toEqual([])
    expect(w.files.has(`${RUN}/heal.json`)).toBe(false)
    expect(w.files.has(`${RUN}/start-failed`)).toBe(false)
  })

  it("ends a heal, which then claims no repair", async () => {
    const w = world()
    await main(["prod", "--background"], w.deps)
    for (const proc of w.procs) proc.exit(1)
    const left = stopAt(w, "gate")
    expect(await main(["heal"], w.deps)).toBe(0)
    expect(await left()).toEqual([])
    expect(w.files.has(`${STACK}/setup.json`)).toBe(false)
  })
})

describe("the gate's control socket", () => {
  it("is none in split mode, never an empty path that Node would take for port 80", () => {
    const w = world({ env: { EIDO_STACK_PLANE: "split" } })
    expect(
      controlSocket(configFor(w.deps, "prod", "localhost"))
    ).toBeUndefined()
  })
})
