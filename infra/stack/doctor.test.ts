import { describe, expect, it } from "vitest"

import { fact, FEATURES, type Fact, type SetupFeature } from "@eido/schemas"

import {
  blockingLines,
  diagnose,
  reportJson,
  reportLines,
  stepLine,
} from "./doctor.ts"
import type { Found } from "./facts/probe.ts"
import {
  crash,
  fresh,
  installed,
  look,
  MODEL,
  ok,
  type FakeMac,
} from "./facts/test-support.ts"
import { meetsEngines } from "./facts/mac.ts"

/** The terminal's report for `mac`, with what the gate adds when it answers. */
async function report(
  mac: FakeMac,
  options: { gate?: readonly Fact[]; details?: boolean } = {}
) {
  const diagnosis = diagnose(await look(mac), options.gate ?? "no-answer")
  return reportLines(diagnosis, { details: options.details === true })
}
const host = (...found: Found[]) => ({ found, unchecked: [] })

describe("the report", () => {
  it("an install that works: one line, and nothing next", async () => {
    expect(await report(installed(), { gate: [] })).toEqual([
      "eido is fine. Nothing needs you.",
      "",
      "Next: nothing",
    ])
  })

  it("counts the problems, then says each with what it means and one next step", async () => {
    const mac = installed()
    crash(mac, "gate")
    mac.jobs.delete("com.eido.stack")
    mac.stats.delete(MODEL)
    expect(await report(mac, { gate: [] })).toEqual([
      "3 problems. The first one stops eido.",
      "",
      "1. A part of eido stopped and does not stay up: the part that keeps your keys.",
      "   Start it again: pnpm stack:doctor --fix",
      "",
      "2. eido starts at your next login, but nothing watches over it now.",
      "   If a part of eido stops today, it stays stopped.",
      "   Start eido at login: pnpm stack:install",
      "",
      expect.stringMatching(/^3\. There is no AI model on this Mac\.$/),
      expect.any(String),
      '   Open eido and press "Choose a model"',
      "",
      "Next: pnpm stack:doctor --fix",
    ])
  })

  it.each([
    [[], "eido is fine. Nothing needs you."],
    [[fact("mac.node", "old", "24 or newer")], "1 problem, and it stops eido."],
    [[fact("mac.disk", "low", "2 GB")], "1 problem. None stops eido."],
    [
      [fact("mac.node", "old", "24 or newer"), fact("mac.parts", "missing")],
      "2 problems. The first 2 stop eido.",
    ],
    // Something worth knowing is no problem, and is not counted as one.
    [[fact("mac.disk", "unknown")], "eido is fine. Nothing needs you."],
  ])("the first line for %j is %j", (facts, line) => {
    const found = facts.map((one) => ({ fact: one }))
    expect(
      reportLines(diagnose(host(...found), []), { details: false })[0]
    ).toBe(line)
  })

  it("lists what is worth knowing apart, and says when the connections were not looked at", async () => {
    const mac = installed()
    mac.runs.set(
      "fdesetup status",
      ok("FileVault is On.\nEncryption in progress: Percent completed = 5\n")
    )
    expect(await report(mac)).toEqual([
      "eido is fine. Nothing needs you.",
      "",
      "Worth knowing:",
      "- FileVault is still encrypting the disk. It goes on by itself while the Mac is plugged in.",
      "",
      "eido did not answer, so its connections were not checked. Run this again once it runs.",
      "",
      "Next: nothing",
    ])
  })

  it("takes the Mac's own word over the gate's for the same check", async () => {
    const lines = await report(installed(), {
      gate: [
        fact("vault.keychain", "locked"),
        fact("gmail.connection", "signed-out"),
      ],
    })
    expect(lines.join("\n")).not.toContain("keychain")
    expect(lines[0]).toBe("1 problem. None stops eido.")
    expect(lines[2]).toMatch(/Gmail/)
  })

  it("keeps settings, paths and codes for --details, which lists the rest too", async () => {
    const plain = (await report(fresh())).join("\n")
    expect(plain).not.toMatch(/EIDO_|node_modules|\/repo|vault\.keychain/)
    const mac = fresh()
    mac.probe.freeBytes = () => {
      throw new Error("EIO")
    }
    const brief = await report(mac)
    expect(brief).toContain("1 check could not be made; --details says why.")
    const details = await report(mac, { details: true })
    expect(details).toContain(
      "   (vault.keychain: EIDO_GATE_KEYCHAIN_PATH is not set)"
    )
    expect(details).toContain("- mac.node: ok (node v24.3.0 (>=24))")
    expect(details).toContain("- claude.relay: off")
    expect(details).toContain("- not checked: disk: EIO")
  })
})

describe("the report for programs", () => {
  it("has the same words and ids, and the technical text only when asked", async () => {
    const mac = installed()
    crash(mac, "gate", "core", "web")
    mac.jobs.delete("com.eido.stack")
    const diagnosis = diagnose(await look(mac), "no-answer")
    expect(reportJson(diagnosis, { details: false })).toMatchObject({
      stops: true,
      connections: "not-checked",
      unchecked: [],
      problems: [
        {
          check: "mac.processes",
          code: "down",
          says: "eido is not running.",
          level: "stop",
          fix: { kind: "repair", repair: "start-again" },
        },
        { check: "mac.login-agent", code: "not-loaded" },
      ],
    })
    expect(
      JSON.stringify(reportJson(diagnosis, { details: false }))
    ).not.toContain("technical")
    expect(JSON.stringify(reportJson(diagnosis, { details: true }))).toContain(
      "stopped unexpectedly; see"
    )
  })
})

describe("stepLine", () => {
  it("names the pane and the row of a macOS setting", () => {
    expect(
      stepLine({
        kind: "mac",
        label: "Open Full Disk Access",
        pane: "full-disk-access",
        where: "eido-messages-reader",
      })
    ).toBe(
      "On this Mac, System Settings > Privacy & Security > Full Disk Access: turn on eido-messages-reader"
    )
    expect(
      stepLine({
        kind: "mac",
        label: "Open Contacts",
        pane: "contacts",
        where: "eido-messages-reader",
      })
    ).toBe(
      "On this Mac, System Settings > Privacy & Security > Contacts: turn on eido-messages-reader"
    )
    expect(
      stepLine({ kind: "link", label: "Get it", url: "https://example.com" })
    ).toBe("Get it: https://example.com")
  })

  it("sends the person to the button in the app, by its name", async () => {
    const action = {
      kind: "open",
      label: "Choose a model",
      thing: "model",
    } as const
    expect(stepLine(action)).toBe('Open eido and press "Choose a model"')
    const mac = installed()
    mac.stats.delete(MODEL)
    expect((await report(mac, { gate: [] })).at(-1)).toBe(
      'Next: Open eido and press "Choose a model"'
    )
  })

  it("says every declared fix in one line", () => {
    const features: readonly SetupFeature[] = FEATURES
    const fixes = features
      .flatMap(({ checks }) => checks)
      .flatMap(({ codes }) => Object.values(codes))
      .flatMap(({ fix }) => (fix === undefined ? [] : [stepLine(fix)]))
    expect(fixes.length).toBeGreaterThan(50)
    expect(fixes.filter((line) => /\n|undefined/.test(line))).toEqual([])
  })
})

describe("blockingLines", () => {
  it("starts with FAIL, then what was seen and the step", () => {
    expect(
      blockingLines([
        {
          fact: fact("mac.node", "old", "24 or newer"),
          technical: "node v22.1.0 does not meet engines >=24",
          stopsStart: true,
        },
      ])
    ).toEqual([
      "FAIL: Node, the program that runs eido, is too old on this Mac. eido cannot start or update. It needs version 24 or newer.",
      "      mac.node: node v22.1.0 does not meet engines >=24",
      "      Update Node: brew upgrade node || brew install node",
    ])
  })
})

describe("meetsEngines", () => {
  it("compares major, minor and patch against a >= range", () => {
    expect(meetsEngines("v24.0.0", ">=24")).toBe(true)
    expect(meetsEngines("v23.11.1", ">=24")).toBe(false)
    expect(meetsEngines("v24.1.0", ">=24.2")).toBe(false)
    expect(meetsEngines("v24.2.1", ">=24.2.1")).toBe(true)
    expect(meetsEngines("v24.2.0", "^24")).toBeUndefined()
  })
})
