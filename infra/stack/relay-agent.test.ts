import { describe, expect, it } from "vitest"

import type { RunResult } from "./ports.ts"
import { relayAgent, startRelayAgent } from "./relay-agent.ts"
import { ok } from "./test-support.ts"

const AGENTS = "/home/u/Library/LaunchAgents"
const PLIST = `${AGENTS}/com.mac-mcp-relay.mac.colima.plist`
const SCRIPTS = "/home/u/dev/mac-mcp-relay/deploy/macos"
const URL_ = "http://127.0.0.1:23917"

function setup(files: Record<string, string>, print: RunResult, then = ok()) {
  const calls: string[] = []
  return {
    calls,
    deps: {
      uid: 501,
      home: "/home/u",
      exec: (command: string, args: readonly string[]) => {
        calls.push([command, ...args].join(" "))
        return Promise.resolve(args[0] === "print" ? print : then)
      },
      files: {
        read: (path: string) => files[path],
        list: () =>
          Object.keys(files)
            .filter((path) => path.startsWith(`${AGENTS}/`))
            .map((path) => path.slice(AGENTS.length + 1)),
      },
    },
  }
}
const instance = (name: string, port: string) => ({
  [`${AGENTS}/com.mac-mcp-relay.${name}.colima.plist`]: `<array><string>/bin/bash</string><string>${SCRIPTS}/relay-watchdog.sh</string></array>`,
  [`${SCRIPTS}/instances/${name}/host.env`]: `AGENT_PORT=${port}\n`,
})
const absent = { code: 113, stdout: "", stderr: "Could not find service" }

describe("relayAgent", () => {
  it("finds the relay eido talks to among several, by its port", () => {
    const { deps } = setup(
      {
        [`${AGENTS}/com.example.other.plist`]: "",
        [`${AGENTS}/com.mac-mcp-relay.cut.colima.plist`]: "<plist/>",
        ...instance("test", "24000"),
        ...instance("mac", "23917"),
      },
      absent
    )
    expect(relayAgent(deps, URL_)).toEqual({
      label: "com.mac-mcp-relay.mac.colima",
      plistPath: PLIST,
      scripts: SCRIPTS,
      settings: { AGENT_PORT: "23917" },
    })
    expect(relayAgent(deps, "http://127.0.0.1:1")).toBeUndefined()
  })
})

describe("startRelayAgent", () => {
  it("loads an agent that is not loaded, has a waiting one look now, and leaves a busy one alone", async () => {
    const unloaded = setup(instance("mac", "23917"), absent)
    expect(await startRelayAgent(unloaded.deps, URL_)).toBe(true)
    expect(unloaded.calls.at(-1)).toBe(`launchctl bootstrap gui/501 ${PLIST}`)
    const waiting = setup(instance("mac", "23917"), ok("\tstate = waiting\n"))
    expect(await startRelayAgent(waiting.deps, URL_)).toBe(true)
    expect(waiting.calls.at(-1)).toBe(
      "launchctl kickstart gui/501/com.mac-mcp-relay.mac.colima"
    )
    const busy = setup(instance("mac", "23917"), ok("\tstate = running\n"))
    expect(await startRelayAgent(busy.deps, URL_)).toBe(false)
  })

  it("says so when there is no relay, no address, or launchd refuses", async () => {
    const none = setup({}, absent)
    await expect(startRelayAgent(none.deps, URL_)).rejects.toThrow(/no relay/)
    const one = setup(instance("mac", "23917"), absent, {
      code: 5,
      stdout: "",
      stderr: "",
    })
    await expect(startRelayAgent(one.deps, undefined)).rejects.toThrow(
      /no relay/
    )
    await expect(startRelayAgent(one.deps, URL_)).rejects.toThrow(
      "launchctl bootstrap: exit 5"
    )
  })
})
