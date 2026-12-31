import { describe, expect, it } from "vitest"

import { portsToName } from "./ports.ts"

const ports = (
  unknown: string[],
  flags: string[] = [],
  env: Record<string, string> = {}
) => portsToName({ unknown, flags, env })

describe("the ports serve-routes has to be told", () => {
  it("are none while the settings are whole, or damaged elsewhere", () => {
    expect(ports([])).toBeUndefined()
    expect(ports(["EIDO_ASSISTANT_SURFACES"])).toBeUndefined()
  })

  it("are the ones that are lost, until a flag or the environment names them", () => {
    const lost = ["EIDO_EDGE_PORT", "EIDO_CORE_PORT"]
    expect(ports(lost)).toMatch(/Name them: --port N --core-port N, or/)
    expect(ports(lost, ["--port=443"])).toMatch(/Name them: --core-port N, or/)
    expect(
      ports(lost, ["--port", "443"], { EIDO_CORE_PORT: "8789" })
    ).toBeUndefined()
  })

  it("are all that are not known, when a lost line does not say what it was", () => {
    expect(ports(["line 2"], [], { EIDO_WEB_PORT: "3000" })).toMatch(
      /Name them: --port N --core-port N --gate-port N, or/
    )
  })
})
