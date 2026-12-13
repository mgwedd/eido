import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, test } from "vitest"
import { gateConfig } from "../../main"
import { WEBAUTHN } from "../test-fixtures"

const env = {
  EIDO_GATE_DATA_DIR: "/d",
  EIDO_GATE_SOCKET: "/d/gate.sock",
  EIDO_GATE_CONTROL_SOCKET: "/d/control.sock",
  EIDO_WEBAUTHN_RP_ID: WEBAUTHN.rpId,
  EIDO_WEBAUTHN_ORIGIN: WEBAUTHN.origin,
}
const PIN = "ab".repeat(32)

test("EventKit Helper configuration is optional and names an absolute executable with its pin", () => {
  expect(gateConfig(env).appleHelper).toBeUndefined()
  expect(
    gateConfig({
      ...env,
      EIDO_EVENTKIT_HELPER: "/opt/eido/eido-helper",
      EIDO_EVENTKIT_HELPER_SHA256: PIN,
    }).appleHelper
  ).toEqual({ path: "/opt/eido/eido-helper", sha256: PIN })
  expect(() =>
    gateConfig({
      ...env,
      EIDO_EVENTKIT_HELPER: "./eido-helper",
      EIDO_EVENTKIT_HELPER_SHA256: PIN,
    })
  ).toThrow("EIDO_EVENTKIT_HELPER must be an absolute path")
})

test.each([
  [{ EIDO_EVENTKIT_HELPER: "/opt/eido/eido-helper" }],
  [{ EIDO_EVENTKIT_HELPER_SHA256: PIN }],
])("refuses a Helper path or pin set alone: %o", (partial) => {
  expect(() => gateConfig({ ...env, ...partial })).toThrow(
    "EIDO_EVENTKIT_HELPER and EIDO_EVENTKIT_HELPER_SHA256 must be set together"
  )
})

test.each(["AB".repeat(32), "ab".repeat(31), `${"ab".repeat(31)}zz`])(
  "refuses a pin that is not a lowercase SHA-256: %s",
  (sha256) => {
    expect(() =>
      gateConfig({
        ...env,
        EIDO_EVENTKIT_HELPER: "/opt/eido/eido-helper",
        EIDO_EVENTKIT_HELPER_SHA256: sha256,
      })
    ).toThrow("EIDO_EVENTKIT_HELPER_SHA256 must be a lowercase SHA-256 pin")
  }
)

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true })
})
/** A socket path in a new private directory; nothing listens on it. */
function agentSocket(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "eido-agent-")))
  dirs.push(dir)
  return join(dir, "helper.sock")
}
const macTest = process.platform === "darwin" ? test : test.skip

macTest("reads the Helper agent's socket, owned by the gate's own user", () => {
  const socket = agentSocket()
  expect(
    gateConfig({ ...env, EIDO_EVENTKIT_HELPER_SOCKET: socket }).eventKitAgent
  ).toEqual({ socketPath: socket, ownerUid: process.getuid?.() })
})

macTest(
  "ignores the Helper agent's socket when the session bridge serves EventKit",
  () => {
    const config = gateConfig({
      ...env,
      EIDO_SESSION_BRIDGE_SOCKET: agentSocket(),
      EIDO_SESSION_BRIDGE_UID: String(process.getuid?.()),
      EIDO_EVENTKIT_HELPER_SOCKET: "relative/helper.sock",
    })
    expect(config.sessionBridge).toBeDefined()
    expect(config.eventKitAgent).toBeUndefined()
  }
)
