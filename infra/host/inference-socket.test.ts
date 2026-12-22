import { describe, expect, it } from "vitest"

import {
  checkInference,
  inferenceAces,
  inferencePaths,
  inferenceProgramArguments,
} from "./inference-socket.ts"
import {
  applySteps,
  coreProfile,
  inferenceSocketAces,
  pfAnchor,
  planeLayout,
  planeServices,
  removeSteps,
  type PlaneInput,
  type Step,
} from "./plane.ts"
import { bridgeProgramArguments, type BridgeInput } from "./session-bridge.ts"

const HOME = "/Users/owner"
const layout = planeLayout({
  owner: "owner",
  ownerHome: HOME,
  firstId: 451,
  env: {},
})
const inference = layout.bridge.inference

const SHA = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
const bridge: BridgeInput = {
  ownerUid: 501,
  helper: "/Users/owner/dev/eido/apps/helper/.build/release/eido-helper",
  fileHelper: "/Users/owner/.eido/file-helper/current/eido-file-helper",
  fileHelperSha256: SHA,
  fileRoots: "/Users/owner/Library/Application Support/eido-dev/file-roots.txt",
}

const input = (over: Partial<PlaneInput> = {}): PlaneInput => ({
  layout,
  checkout: "/Users/owner/dev/eido",
  commit: "abc123",
  node: "/opt/homebrew/bin/node",
  tailnetHost: "mac.example.ts.net",
  settings: {},
  allowlist: { hosts: ["api.example.com"], local: [] },
  bridge,
  ...over,
})

const AS_OWNER = "/usr/bin/sudo -n -u owner --"
const line = (step: Step) => step.argv.join(" ")
const RUN_DIR = "/Users/owner/Library/Application Support/eido-dev/run"
const INFERENCE_DIR = `${RUN_DIR}/inference`
const INFERENCE_SOCKET = `${INFERENCE_DIR}/on-device.sock`
const BRIDGE_DIR = `${RUN_DIR}/session-bridge`

describe("the inference socket's paths", () => {
  it("is a directory of its own under the owner's run dir, not the bridge's directory", () => {
    expect(inference).toEqual({
      socketDir: INFERENCE_DIR,
      socket: INFERENCE_SOCKET,
    })
    expect(inference.socketDir).not.toBe(layout.bridge.socketDir)
    expect(inference.socket.startsWith(`${layout.bridge.socketDir}/`)).toBe(
      false
    )
    expect(layout.bridge.socket.startsWith(`${inference.socketDir}/`)).toBe(
      false
    )
  })

  it("refuses a socket path too long to bind", () => {
    const long = inferencePaths(`/Users/${"o".repeat(80)}/run`)
    expect(() => checkInference(long)).toThrow(
      "a Unix socket path must be shorter than 104"
    )
    expect(() => checkInference(inference)).not.toThrow()
  })
})

describe("the helper's arguments", () => {
  it("passes both inference flags together, naming the data user, after the bridge's own", () => {
    const args = bridgeProgramArguments(
      layout.bridge,
      bridge,
      "_eidogate",
      "_eidodata"
    )
    expect(args.slice(-4)).toEqual([
      "--inference-socket",
      INFERENCE_SOCKET,
      "--inference-peer-user",
      "_eidodata",
    ])
    expect(args.filter((arg) => arg === "--inference-socket")).toHaveLength(1)
    expect(args.filter((arg) => arg === "--inference-peer-user")).toHaveLength(
      1
    )
  })

  it("keeps the bridge socket's peer the gate user and the inference socket's peer the data user", () => {
    const args = bridgeProgramArguments(
      layout.bridge,
      bridge,
      "_eidogate",
      "_eidodata"
    )
    expect(args[args.indexOf("--peer-user") + 1]).toBe("_eidogate")
    expect(args[args.indexOf("--inference-peer-user") + 1]).toBe("_eidodata")
    expect(args[args.indexOf("--socket") + 1]).not.toBe(
      args[args.indexOf("--inference-socket") + 1]
    )
  })

  it("is the flag pair the helper takes", () => {
    expect(inferenceProgramArguments(inference, "_eidodata")).toEqual([
      "--inference-socket",
      INFERENCE_SOCKET,
      "--inference-peer-user",
      "_eidodata",
    ])
  })
})

describe("the inference directory's ACL", () => {
  const aces = inferenceSocketAces(layout)

  it("lets the data user search down to the directory and inherit access on new files there only", () => {
    expect(aces.map(({ path, ace }) => `${ace} @ ${path}`)).toEqual([
      `_eidodata allow search @ ${HOME}`,
      `_eidodata allow search @ /Users/owner/Library`,
      `_eidodata allow search @ /Users/owner/Library/Application Support`,
      "_eidodata allow search @ /Users/owner/Library/Application Support/eido-dev",
      `_eidodata allow search @ ${RUN_DIR}`,
      `_eidodata allow search @ ${INFERENCE_DIR}`,
      `_eidodata allow read,write,file_inherit,only_inherit @ ${INFERENCE_DIR}`,
    ])
  })

  it("names the data user and no other principal, and grants write only by inheritance on the directory", () => {
    expect(aces.every(({ ace }) => ace.startsWith("_eidodata allow "))).toBe(
      true
    )
    const writing = aces.filter(({ ace }) => ace.includes("write"))
    expect(writing.every(({ ace }) => ace.includes("only_inherit"))).toBe(true)
    expect(writing.map(({ path }) => path)).toEqual([INFERENCE_DIR])
  })

  it("puts no entry for the data user on the bridge's directory, and none for the gate user on this one", () => {
    const all = applySteps(input()).map(line)
    const grants = all.filter((text) =>
      text.startsWith(`${AS_OWNER} /bin/chmod +a`)
    )
    expect(
      grants.filter(
        (text) => text.includes("_eidodata") && text.includes(BRIDGE_DIR)
      )
    ).toEqual([])
    expect(
      grants.filter(
        (text) => text.includes("_eidogate") && text.includes(INFERENCE_DIR)
      )
    ).toEqual([])
  })

  it("takes the principal as an argument", () => {
    expect(
      inferenceAces(inference, "someone", [HOME]).map(({ ace }) => ace)
    ).toEqual([
      "someone allow search",
      "someone allow search",
      "someone allow read,write,file_inherit,only_inherit",
    ])
  })
})

describe("core's environment and sandbox", () => {
  it("names the inference socket in core's environment, the path the helper is told to bind", () => {
    const { env } = planeServices(input()).core
    const args = bridgeProgramArguments(
      layout.bridge,
      bridge,
      "_eidogate",
      "_eidodata"
    )
    expect(env["EIDO_ON_DEVICE_SOCKET"]).toBe(INFERENCE_SOCKET)
    expect(env["EIDO_ON_DEVICE_SOCKET"]).toBe(
      args[args.indexOf("--inference-socket") + 1]
    )
  })

  it("leaves the variable out of core's environment, and the gate's, when no bridge is planned", () => {
    const services = planeServices(input({ bridge: undefined }))
    expect("EIDO_ON_DEVICE_SOCKET" in services.core.env).toBe(false)
    expect("EIDO_ON_DEVICE_SOCKET" in services.gate.env).toBe(false)
  })

  it("does not give the gate the inference socket", () => {
    const { env } = planeServices(input()).gate
    expect(Object.values(env)).not.toContain(INFERENCE_SOCKET)
  })

  it("admits that one Unix socket path in core's profile, as an outbound path literal", () => {
    const base = coreProfile(layout, { core: 8789 })
    const profile = coreProfile(layout, { core: 8789 }, INFERENCE_SOCKET)
    expect(profile.split("\n")).toEqual(
      base
        .split("\n")
        .flatMap((text) =>
          text.includes("parser-run/parser.sock")
            ? [
                text,
                `(allow network-outbound (remote unix-socket (path-literal "${INFERENCE_SOCKET}")))`,
              ]
            : [text]
        )
    )
  })

  it("admits no network address, directory or wildcard for it", () => {
    const profile = coreProfile(layout, { core: 8789 }, INFERENCE_SOCKET)
    const added = profile
      .split("\n")
      .filter((text) => text.includes("on-device.sock"))
    expect(added).toEqual([
      `(allow network-outbound (remote unix-socket (path-literal "${INFERENCE_SOCKET}")))`,
    ])
    expect(profile).not.toContain("(allow network*")
    expect(profile).not.toContain("(allow network-outbound)")
    expect(profile).not.toContain(`(subpath "${INFERENCE_DIR}")`)
  })

  it("writes the profile with the socket when the bridge is planned, and without it when not", () => {
    const written = (steps: Step[]) =>
      steps.find(
        (step) =>
          line(step) === `/usr/bin/tee ${layout.coreProfile}` &&
          step.stdin !== undefined
      )?.stdin
    expect(written(applySteps(input()))).toContain(
      `(path-literal "${INFERENCE_SOCKET}")`
    )
    expect(written(applySteps(input({ bridge: undefined })))).not.toContain(
      "on-device.sock"
    )
  })

  it("leaves the pf anchor as it is: pf cannot see a Unix socket, so the data user's blocks stand", () => {
    const rules = applySteps(input()).find(
      (step) => line(step) === `/usr/bin/tee ${layout.pfRules}`
    )?.stdin
    const services = planeServices(input())
    expect(rules).toBe(pfAnchor(layout, services.ports))
    expect(rules).not.toContain("on-device")
    expect(rules).toContain(
      "block return out quick proto tcp from any to any user 452 flags S/SA"
    )
    expect(rules).toContain(
      "block return out quick proto udp from any to any user 452"
    )
  })
})

describe("applySteps with the inference socket", () => {
  const steps = applySteps(input())
  const all = steps.map(line)
  const at = (text: string) => {
    const found = all.indexOf(text)
    expect(found, text).toBeGreaterThanOrEqual(0)
    return found
  }

  it("creates the directory as the owner at 0700 after checking the run dir exists, before any entry names it", () => {
    const create = at(
      `${AS_OWNER} /usr/bin/install -d -m 0700 ${INFERENCE_DIR}`
    )
    expect(at(`/bin/test -d ${RUN_DIR}`)).toBeLessThan(create)
    expect(create).toBeLessThan(
      at(`${AS_OWNER} /bin/chmod +a _eidodata allow search ${INFERENCE_DIR}`)
    )
    expect(create).toBeLessThan(
      at(
        `${AS_OWNER} /bin/chmod +a _eidodata allow read,write,file_inherit,only_inherit ${INFERENCE_DIR}`
      )
    )
  })

  it("creates it before the daemons start, so core finds the directory when it first connects", () => {
    expect(
      at(`${AS_OWNER} /usr/bin/install -d -m 0700 ${INFERENCE_DIR}`)
    ).toBeLessThan(at("/bin/launchctl bootstrap system " + layout.plists.core))
  })

  it("adds no entry twice, so a second run does not stack entries", () => {
    const grants = all.filter((text) =>
      text.startsWith(`${AS_OWNER} /bin/chmod +a`)
    )
    expect(new Set(grants).size).toBe(grants.length)
  })

  it("makes no inference step and no inference flag when the bridge is not planned", () => {
    const none = applySteps(input({ bridge: undefined })).map(line)
    expect(
      none.filter((text) => /inference|on-device|_eidodata allow/.test(text))
    ).toEqual([])
  })
})

describe("removeSteps with the inference socket", () => {
  const removal = removeSteps(layout, {
    users: new Map([["owner", 501]]),
    groups: new Map<string, number>(),
  })
  const removed = removal.map(line)

  it("takes every entry the apply added to the inference directory, tolerating absence, before it deletes the directory", () => {
    const added = applySteps(input())
      .filter((step) =>
        line(step).startsWith(`${AS_OWNER} /bin/chmod +a _eidodata `)
      )
      .map((step) => step.argv.slice(7))
    expect(added.length).toBeGreaterThan(0)
    for (const [ace, path] of added) {
      const drop = removal.find(
        (step) => line(step) === `${AS_OWNER} /bin/chmod -a ${ace} ${path}`
      )
      expect(drop?.mayFail, `${String(ace)} @ ${String(path)}`).toBe(true)
    }
    expect(
      removed.indexOf(
        `${AS_OWNER} /bin/chmod -a _eidodata allow search ${INFERENCE_DIR}`
      )
    ).toBeGreaterThanOrEqual(0)
    expect(
      removed.indexOf(
        `${AS_OWNER} /bin/chmod -a _eidodata allow search ${INFERENCE_DIR}`
      )
    ).toBeLessThan(removed.indexOf(`${AS_OWNER} /bin/rm -rf ${INFERENCE_DIR}`))
  })

  it("deletes the directory as the owner, and the bridge's own separately", () => {
    expect(removed).toContain(`${AS_OWNER} /bin/rm -rf ${INFERENCE_DIR}`)
    expect(removed).toContain(`${AS_OWNER} /bin/rm -rf ${BRIDGE_DIR}`)
  })
})
