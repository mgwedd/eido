import { describe, expect, it } from "vitest"

import {
  AUTHORIZE_WAIT_MS,
  authorizeEventKitHelper,
  buildAuthorizePlist,
  buildEventKitAgentPlist,
  eventKitAgentStatusLine,
  eventKitHelperSocket,
  loadEventKitAgent,
  parseAuthorize,
  readEventKitAgentState,
  type EventKitAgentDeps,
} from "./eventkit-helper-agent.ts"
import type { RunResult } from "./ports.ts"

const HOME = "/Users/u"
const HELPER =
  "/Users/u/Library/Application Support/eido-dev/helper/eido-helper"
const SOCKET =
  "/Users/u/Library/Application Support/eido-dev/run/eventkit-helper/helper.sock"
const AGENT_PLIST =
  "/Users/u/Library/LaunchAgents/com.eido.eventkit-helper.plist"
const AUTH_PLIST =
  "/Users/u/Library/LaunchAgents/com.eido.eventkit-helper.authorize.plist"
const AUTH_LOG =
  "/Users/u/Library/Logs/eido-dev/eventkit-helper-authorize.out.log"

const ok = (stdout = ""): RunResult => ({ code: 0, stdout, stderr: "" })
const fail = (stderr: string, code = 5): RunResult => ({
  code,
  stdout: "",
  stderr,
})

/**
 * A fake launchd: `loaded` is the set of labels `print` finds. `bootstrap` loads the label named by
 * the plist file and `bootout` unloads after `bootoutLag` more prints. Every call is recorded.
 */
function fakeHost(
  options: {
    loaded?: string[]
    bootstrap?: RunResult[]
    bootoutLag?: number
    onBootstrap?: (files: Map<string, string>) => void
  } = {}
) {
  const loaded = new Set(options.loaded ?? [])
  const files = new Map<string, string>()
  const calls: string[] = []
  const bootstraps = [...(options.bootstrap ?? [])]
  let lag = 0
  let clock = 0
  const deps: EventKitAgentDeps = {
    uid: 501,
    home: HOME,
    exec: (command, args) => {
      calls.push([command, ...args].join(" "))
      const [verb, target = ""] = args
      const label = target.split("/").at(-1) ?? ""
      if (verb === "print") {
        if (loaded.has(label) && lag > 0) lag--
        else if (lag === 0 && pendingOut.has(label)) {
          loaded.delete(label)
          pendingOut.delete(label)
        }
        return Promise.resolve(
          loaded.has(label)
            ? ok("\tstate = running\n\tpid = 4242\n\tlast exit code = 0\n")
            : fail("Could not find service", 113)
        )
      }
      if (verb === "bootout") {
        pendingOut.add(label)
        lag = options.bootoutLag ?? 0
        return Promise.resolve(ok())
      }
      const result = bootstraps.shift() ?? ok()
      if (result.code === 0) {
        loaded.add(
          (args[2] ?? "")
            .split("/")
            .at(-1)
            ?.replace(/\.plist$/, "") ?? ""
        )
        options.onBootstrap?.(files)
      }
      return Promise.resolve(result)
    },
    files: {
      exists: (path) => files.has(path),
      read: (path) => files.get(path),
      write: (path, text) => {
        calls.push(`write ${path}`)
        files.set(path, text)
      },
      remove: (path) => {
        calls.push(`remove ${path}`)
        files.delete(path)
      },
      ensurePrivateDir: (path) => calls.push(`private ${path}`),
    },
    now: () => clock,
    sleep: (ms) => {
      clock += ms
      return Promise.resolve()
    },
  }
  const pendingOut = new Set<string>()
  return { deps, calls, files, loaded, elapsed: () => clock }
}

describe("eventKitHelperSocket", () => {
  it("puts the socket in its own directory under the run dir", () => {
    expect(eventKitHelperSocket("/s/run")).toBe(
      "/s/run/eventkit-helper/helper.sock"
    )
  })
})

describe("buildEventKitAgentPlist", () => {
  const plist = buildEventKitAgentPlist({
    home: HOME,
    helper: "/opt/e&o/eido-helper",
    socket: SOCKET,
  })

  it("runs the pinned Helper as an EventKit agent on the stack's socket, XML-escaped", () => {
    expect(plist).toContain(
      `<key>ProgramArguments</key>\n  <array>\n    <string>/opt/e&amp;o/eido-helper</string>\n    <string>--eventkit-agent</string>\n    <string>--socket</string>\n    <string>${SOCKET}</string>\n  </array>`
    )
    expect(plist).toContain(
      "<key>Label</key>\n  <string>com.eido.eventkit-helper</string>"
    )
  })

  it("starts at load and restarts with a throttle, logging under Logs/eido-dev", () => {
    expect(plist).toContain(
      "<key>RunAtLoad</key>\n  <true/>\n  <key>KeepAlive</key>\n  <true/>\n  <key>ThrottleInterval</key>\n  <integer>10</integer>"
    )
    expect(plist).toContain(
      "<key>StandardErrorPath</key>\n  <string>/Users/u/Library/Logs/eido-dev/eventkit-helper.err.log</string>"
    )
  })
})

describe("buildAuthorizePlist", () => {
  const plist = buildAuthorizePlist({ home: HOME, helper: HELPER })

  it("runs --authorize once under its own label and is not kept alive", () => {
    expect(plist).toContain(
      `<array>\n    <string>${HELPER}</string>\n    <string>--authorize</string>\n  </array>`
    )
    expect(plist).toContain(
      "<string>com.eido.eventkit-helper.authorize</string>"
    )
    expect(plist).not.toContain("KeepAlive")
    expect(plist).toContain(
      `<key>StandardOutPath</key>\n  <string>${AUTH_LOG}</string>`
    )
  })
})

describe("loadEventKitAgent", () => {
  it("makes the socket and log dirs private, writes the plist, then bootstraps it", async () => {
    const host = fakeHost()
    await loadEventKitAgent(host.deps, { helper: HELPER, socket: SOCKET })
    expect(host.calls).toEqual([
      "private /Users/u/Library/Application Support/eido-dev/run/eventkit-helper",
      "private /Users/u/Library/Logs/eido-dev",
      "launchctl print gui/501/com.eido.eventkit-helper",
      `write ${AGENT_PLIST}`,
      `launchctl bootstrap gui/501 ${AGENT_PLIST}`,
    ])
    expect(host.files.get(AGENT_PLIST)).toContain(`<string>${HELPER}</string>`)
  })

  it("boots a loaded agent out and waits until launchd lets it go before loading the new one", async () => {
    const host = fakeHost({
      loaded: ["com.eido.eventkit-helper"],
      bootoutLag: 2,
    })
    await loadEventKitAgent(host.deps, { helper: HELPER, socket: SOCKET })
    const launchctl = host.calls.filter((c) => c.startsWith("launchctl"))
    expect(launchctl).toEqual([
      "launchctl print gui/501/com.eido.eventkit-helper",
      "launchctl bootout gui/501/com.eido.eventkit-helper",
      "launchctl print gui/501/com.eido.eventkit-helper",
      "launchctl print gui/501/com.eido.eventkit-helper",
      "launchctl print gui/501/com.eido.eventkit-helper",
      `launchctl bootstrap gui/501 ${AGENT_PLIST}`,
    ])
  })

  it("retries a refused bootstrap and names launchctl's error after the third refusal", async () => {
    const retried = fakeHost({ bootstrap: [fail("Input/output error")] })
    await loadEventKitAgent(retried.deps, { helper: HELPER, socket: SOCKET })
    expect(retried.calls.filter((c) => c.includes("bootstrap"))).toHaveLength(2)

    const refused = fakeHost({
      bootstrap: [fail("a"), fail("b"), fail("Input/output error")],
    })
    await expect(
      loadEventKitAgent(refused.deps, { helper: HELPER, socket: SOCKET })
    ).rejects.toThrow("launchctl bootstrap: Input/output error")
    expect(refused.elapsed()).toBe(2000)
  })
})

describe("parseAuthorize", () => {
  it("reads the Helper's last line and refuses anything else", () => {
    expect(
      parseAuthorize('starting\n{"calendars":true,"reminders":false}\n')
    ).toEqual({ calendars: true, reminders: false })
    expect(parseAuthorize("")).toBeUndefined()
    expect(parseAuthorize('{"calendars":true}')).toBeUndefined()
    expect(
      parseAuthorize('{"calendars":"yes","reminders":true}')
    ).toBeUndefined()
    expect(parseAuthorize("[]")).toBeUndefined()
    expect(parseAuthorize("null")).toBeUndefined()
  })
})

describe("authorizeEventKitHelper", () => {
  it("runs --authorize as a launchd job, returns its answer, then unloads and removes the job", async () => {
    const host = fakeHost({
      onBootstrap: (files) =>
        files.set(AUTH_LOG, '{"calendars":true,"reminders":true}\n'),
    })
    host.files.set(AUTH_LOG, '{"calendars":false,"reminders":false}\n')
    await expect(authorizeEventKitHelper(host.deps, HELPER)).resolves.toEqual({
      calendars: true,
      reminders: true,
    })
    expect(host.calls).toEqual([
      "private /Users/u/Library/Logs/eido-dev",
      "launchctl print gui/501/com.eido.eventkit-helper.authorize",
      `remove ${AUTH_LOG}`,
      `write ${AUTH_PLIST}`,
      `launchctl bootstrap gui/501 ${AUTH_PLIST}`,
      "launchctl print gui/501/com.eido.eventkit-helper.authorize",
      "launchctl bootout gui/501/com.eido.eventkit-helper.authorize",
      "launchctl print gui/501/com.eido.eventkit-helper.authorize",
      `remove ${AUTH_PLIST}`,
    ])
    expect(host.loaded.has("com.eido.eventkit-helper.authorize")).toBe(false)
  })

  it("waits for the owner to answer the prompts", async () => {
    let reads = 0
    const host = fakeHost()
    const read = host.deps.files.read
    host.deps.files.read = (path) =>
      ++reads < 4
        ? undefined
        : (read(path) ?? '{"calendars":true,"reminders":false}')
    await expect(authorizeEventKitHelper(host.deps, HELPER)).resolves.toEqual({
      calendars: true,
      reminders: false,
    })
    expect(host.elapsed()).toBe(1500)
  })

  it("gives up after the wait, naming the error log, and still removes the job", async () => {
    const host = fakeHost()
    await expect(authorizeEventKitHelper(host.deps, HELPER)).rejects.toThrow(
      "eido-helper --authorize gave no answer in 300 s; see /Users/u/Library/Logs/eido-dev/eventkit-helper-authorize.err.log"
    )
    expect(host.elapsed()).toBeGreaterThanOrEqual(AUTHORIZE_WAIT_MS)
    expect(host.files.has(AUTH_PLIST)).toBe(false)
    expect(host.calls).toContain(
      "launchctl bootout gui/501/com.eido.eventkit-helper.authorize"
    )
  })

  it("removes the job's plist when launchd refuses to load it", async () => {
    const host = fakeHost({ bootstrap: [fail("x"), fail("x"), fail("denied")] })
    await expect(authorizeEventKitHelper(host.deps, HELPER)).rejects.toThrow(
      "launchctl bootstrap: denied"
    )
    expect(host.files.has(AUTH_PLIST)).toBe(false)
  })
})

describe("readEventKitAgentState and eventKitAgentStatusLine", () => {
  it("reports a loaded agent with its state, pid and last exit", async () => {
    const host = fakeHost({ loaded: ["com.eido.eventkit-helper"] })
    expect(
      eventKitAgentStatusLine(await readEventKitAgentState(host.deps))
    ).toBe("eventkit helper agent: loaded (running, pid 4242, last exit 0)")
  })

  it("tells a written but unloaded plist from no agent at all", async () => {
    const host = fakeHost()
    expect(
      eventKitAgentStatusLine(await readEventKitAgentState(host.deps))
    ).toBe(
      "eventkit helper agent: not installed (pnpm install:eventkit-helper loads it)"
    )
    host.files.set(AGENT_PLIST, "<plist/>")
    expect(
      eventKitAgentStatusLine(await readEventKitAgentState(host.deps))
    ).toBe(
      "eventkit helper agent: installed but not loaded; pnpm install:eventkit-helper loads it"
    )
  })

  it("says the state is unknown when launchctl prints no fields", () => {
    expect(
      eventKitAgentStatusLine({
        kind: "loaded",
        job: {
          state: undefined,
          pid: undefined,
          runs: undefined,
          lastExit: undefined,
        },
      })
    ).toBe("eventkit helper agent: loaded (state unknown)")
  })
})
