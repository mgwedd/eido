import { execFileSync, spawn } from "node:child_process"
import { createServer } from "node:net"
import type { AddressInfo } from "node:net"

import { describe, expect, test } from "vitest"

import {
  main,
  parseNodeStatus,
  reachesLoopback,
  SANDBOX_PROFILE,
  shortcutLayout,
  shortcutPlist,
  type Deps,
} from "./shortcut.ts"

const BREW = "/opt/homebrew/opt/tailscale/bin"
const PLIST = "/Users/o/Library/LaunchAgents/com.eido.shortcut.plist"
const STATE = "/Users/o/Library/Application Support/eido-shortcut"
const ORIGIN = "https://node.example.ts.net:8443"

type World = {
  platform: NodeJS.Platform
  installed: boolean
  linked: string | undefined
  loaded: boolean
  stops: boolean
  starts: boolean
  signIn: number
  dnsName: string
  state: string
  keyExpiry: string | undefined
  leaks: boolean
  redirects: boolean
  bootstrapFails: boolean
}

/** A fake Mac: launchctl, both tailscale CLIs and the network, with what happened in `events`. */
function fake(change: Partial<World> = {}) {
  const world: World = {
    platform: "darwin",
    installed: true,
    linked: undefined,
    loaded: false,
    stops: true,
    starts: true,
    signIn: 0,
    dnsName: "eido.example.ts.net.",
    state: "Running",
    keyExpiry: "2027-06-19T01:02:03Z",
    leaks: false,
    redirects: true,
    bootstrapFails: false,
    ...change,
  }
  const events: string[] = []
  const lines: string[] = []
  const files = new Map<string, string>()
  let served: unknown
  const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" })
  const deps: Deps = {
    platform: world.platform,
    uid: 501,
    home: "/Users/o",
    run: (bin, args, input) => {
      if (bin === "/bin/launchctl") {
        if (args[0] === "print")
          return Promise.resolve({ ...ok(), code: world.loaded ? 0 : 113 })
        events.push(`launchctl ${args.join(" ")}`)
        if (args[0] === "bootout" && world.stops) world.loaded = false
        if (args[0] === "bootstrap") {
          if (world.bootstrapFails)
            return Promise.resolve({ code: 5, stdout: "", stderr: "I/O error" })
          world.loaded = true
        }
        return Promise.resolve(ok())
      }
      if (bin === "tailscale")
        return Promise.resolve(
          ok(JSON.stringify({ Self: { DNSName: "node.example.ts.net." } }))
        )
      if (args.includes("status")) {
        if (!world.loaded || !world.starts)
          return Promise.resolve({ code: 1, stdout: "", stderr: "no socket" })
        return Promise.resolve(
          ok(
            JSON.stringify({
              BackendState: world.state,
              Self: { DNSName: world.dnsName, KeyExpiry: world.keyExpiry },
            })
          )
        )
      }
      events.push(`node ${args.slice(1).join(" ")}`)
      served = JSON.parse(input ?? "null")
      return Promise.resolve(ok())
    },
    runAttached: (_bin, args) => {
      events.push(`node ${args.slice(1).join(" ")}`)
      return Promise.resolve(world.signIn)
    },
    exists: (path) => world.installed && path === `${BREW}/tailscaled`,
    realPath: (path) =>
      path === "/opt/homebrew/bin/tailscale" ? world.linked : undefined,
    makePrivateDir: (path) => void events.push(`mkdir ${path}`),
    writeFile: (path, text) => void files.set(path, text),
    remove: (path) => {
      events.push(`rm ${path}`)
      files.delete(path)
    },
    head: (url) => {
      const { pathname, search } = new URL(url)
      if (!world.loaded) return Promise.reject(new Error("refused"))
      return Promise.resolve(
        world.redirects
          ? { status: 302, location: `${ORIGIN}${pathname}${search}` }
          : { status: 404, location: undefined }
      )
    },
    reachesLoopback: () => {
      events.push("probe loopback")
      return Promise.resolve(world.leaks)
    },
    sleep: () => Promise.resolve(),
    out: (line) => void lines.push(line),
    err: (line) => void lines.push(line),
  }
  return {
    deps,
    events,
    files,
    world,
    served: () => served,
    text: () => lines.join("\n"),
  }
}

describe("install", () => {
  test("starts the node, serves only the redirect, then proves loopback is closed", async () => {
    const mac = fake()
    expect(await main(["install"], mac.deps)).toBe(0)
    expect(mac.events).toEqual([
      `mkdir ${STATE}`,
      `launchctl bootstrap gui/501 ${PLIST}`,
      "node up --hostname=eido --accept-dns=false --accept-routes=false",
      "node serve set-raw",
      "probe loopback",
    ])
    const web = {
      Handlers: {
        "/": { Redirect: "https://node.example.ts.net:8443${REQUEST_URI}" },
      },
    }
    expect(mac.served()).toEqual({
      TCP: { "80": { HTTP: true }, "443": { HTTPS: true } },
      Web: { "eido.example.ts.net:80": web, "eido.example.ts.net:443": web },
    })
    expect(mac.text()).toContain(
      "ok: https://eido.example.ts.net opens https://node.example.ts.net:8443"
    )
    expect(mac.text()).toContain("The shortcut stops on 2027-06-19")
  })

  test("a second run stops the running node first", async () => {
    const mac = fake({ loaded: true, keyExpiry: undefined })
    expect(await main(["install"], mac.deps)).toBe(0)
    expect(mac.events[0]).toBe("launchctl bootout gui/501/com.eido.shortcut")
    expect(mac.text()).toContain("key does not expire")
  })

  test("a reachable loopback port stops the node for good", async () => {
    const mac = fake({ leaks: true })
    expect(await main(["install"], mac.deps)).toBe(1)
    expect(mac.world.loaded).toBe(false)
    expect(mac.files.has(PLIST)).toBe(false)
    expect(mac.text()).not.toContain("ok:")
  })

  test("a taken name is reported and the node is stopped", async () => {
    const mac = fake({ dnsName: "eido-1.example.ts.net." })
    expect(await main(["install"], mac.deps)).toBe(1)
    expect(mac.text()).toContain("the new device is eido-1.example.ts.net")
    expect(mac.world.loaded).toBe(false)
    expect(mac.served()).toBeUndefined()
  })

  test.each([
    ["off macOS", { platform: "linux" }, "macOS only"],
    ["without the formula", { installed: false }, "brew install tailscale"],
    [
      "with the formula linked",
      { linked: "/opt/homebrew/Cellar/tailscale/1.106.7/bin/tailscale" },
      "brew unlink tailscale",
    ],
  ] satisfies [string, Partial<World>, string][])(
    "%s it refuses and changes nothing",
    async (_name, change, message) => {
      const mac = fake(change)
      expect(await main(["install"], mac.deps)).toBe(1)
      expect(mac.text()).toContain(message)
      expect(mac.events).toEqual([])
      expect(mac.files.size).toBe(0)
    }
  )

  test.each([
    ["the old agent does not stop", { loaded: true, stops: false }, "not stop"],
    ["launchd refuses the agent", { bootstrapFails: true }, "I/O error"],
    ["tailscaled never answers", { starts: false }, "did not start"],
    ["the sign-in is abandoned", { signIn: 1 }, "sign-in did not finish"],
    ["the redirect is wrong", { redirects: false }, "answered 404"],
  ] satisfies [string, Partial<World>, string][])(
    "fails when %s",
    async (_name, change, message) => {
      const mac = fake(change)
      expect(await main(["install"], mac.deps)).toBe(1)
      expect(mac.text()).toContain(message)
      expect(mac.events).not.toContain("probe loopback")
    }
  )
})

describe("status", () => {
  test("shows the address, where it leads and the key's expiry", async () => {
    const mac = fake({ loaded: true })
    expect(await main(["status"], mac.deps)).toBe(0)
    expect(mac.text()).toContain(`https://eido.example.ts.net opens ${ORIGIN}`)
    expect(mac.text()).toContain("2027-06-19")
    expect(mac.events).toEqual([])
  })

  test.each([
    ["no node", {}, "no node"],
    ["an expired key", { loaded: true, state: "NeedsLogin" }, "NeedsLogin"],
    ["a wrong redirect", { loaded: true, redirects: false }, "answered 404"],
  ] satisfies [string, Partial<World>, string][])(
    "fails with %s",
    async (_name, change, message) => {
      const mac = fake(change)
      expect(await main(["status"], mac.deps)).toBe(1)
      expect(mac.text()).toContain(message)
    }
  )
})

test("remove stops the agent and deletes its plist and state", async () => {
  const mac = fake({ loaded: true })
  expect(await main(["remove"], mac.deps)).toBe(0)
  expect(mac.events).toEqual([
    "launchctl bootout gui/501/com.eido.shortcut",
    `rm ${PLIST}`,
    `rm ${STATE}`,
  ])
})

test("an unknown command prints the usage", async () => {
  const mac = fake()
  expect(await main(["start"], mac.deps)).toBe(2)
  expect(mac.text()).toContain("install|status|remove")
})

test("a status that is not tailscale's is not read as a node", () => {
  expect(parseNodeStatus("Logged out.")).toBeUndefined()
  expect(parseNodeStatus("{}")).toBeUndefined()
})

describe("reachesLoopback", () => {
  test("sees a connection that arrives on 127.0.0.1", async () => {
    expect(await reachesLoopback("127.0.0.1")).toBe(true)
  })

  test("is false when nothing arrives", async () => {
    // TEST-NET-1 is never routed (RFC 5737): it is refused or it times out.
    expect(await reachesLoopback("192.0.2.1", 300)).toBe(false)
  })
})

describe.runIf(process.platform === "darwin")("on macOS", () => {
  test("the plist is valid and keeps the sandbox profile whole", () => {
    const text = shortcutPlist(
      `${BREW}/tailscaled`,
      shortcutLayout("/Users/o & p")
    )
    const json = execFileSync(
      "/usr/bin/plutil",
      ["-convert", "json", "-o", "-", "-"],
      { input: text, encoding: "utf8" }
    )
    expect(JSON.parse(json)).toMatchObject({
      Label: "com.eido.shortcut",
      ProgramArguments: [
        "/usr/bin/sandbox-exec",
        "-p",
        '(version 1)(allow default)(deny network-outbound (remote ip "localhost:*"))',
        "/opt/homebrew/opt/tailscale/bin/tailscaled",
        "--tun=userspace-networking",
        "--port=0",
        "--statedir=/Users/o & p/Library/Application Support/eido-shortcut",
        "--socket=/Users/o & p/Library/Application Support/eido-shortcut/tailscaled.sock",
      ],
    })
  })

  test("the sandbox profile blocks a loopback listener that is otherwise reachable", async () => {
    let connections = 0
    const server = createServer((peer) => {
      connections += 1
      peer.destroy()
    })
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", () => resolve())
    )
    const { port } = server.address() as AddressInfo // a TCP listener's address is always AddressInfo
    const nc = (prefix: string[]) =>
      new Promise<number | null>((resolve) => {
        const [bin = "", ...args] = [
          ...prefix,
          ...["/usr/bin/nc", "-z", "-G", "2", "127.0.0.1", String(port)],
        ]
        spawn(bin, args, { stdio: "ignore" }).once("exit", resolve)
      })
    try {
      expect(await nc([])).toBe(0)
      expect(
        await nc(["/usr/bin/sandbox-exec", "-p", SANDBOX_PROFILE])
      ).not.toBe(0)
      expect(connections).toBe(1)
    } finally {
      server.close()
    }
  }, 30_000)
})
