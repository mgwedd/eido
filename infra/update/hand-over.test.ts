import { describe, expect, it } from "vitest"

import {
  installedBin,
  isSplitPlane,
  routeOf,
  type Route,
} from "./hand-over.ts"
import { appLayout } from "./layout.ts"
import { NEW } from "./test-support.ts"

const route = (
  argv: string[],
  change: Partial<Parameters<typeof routeOf>[0]> = {}
): Route =>
  routeOf({
    argv,
    repoRoot: "/dev/eido",
    platform: "darwin",
    split: false,
    current: () => NEW,
    ...change,
  })

describe("which code runs a command", () => {
  it.each(["status", "stop", "prod", "gate", "restart", "doctor", "setup"])(
    "is the installed version for %s in a checkout",
    (command) => expect(route([command])).toBe("installed")
  )

  it("is the checkout for its own development, an update and its own doctor", () => {
    expect(route(["dev"])).toBe("own")
    expect(route(["trial"])).toBe("own")
    expect(route(["update", "--older"])).toBe("update")
    expect(route(["doctor", "--here"])).toBe("own")
    expect(route([])).toBe("own")
  })

  it("never goes round: an installed version runs everything itself", () => {
    const repoRoot = `/s/app/versions/${NEW}`
    for (const command of ["status", "restart", "boot"])
      expect(route([command], { repoRoot })).toBe("own")
  })

  it("is the checkout as before on Windows and with the split plane", () => {
    const current = () => {
      throw new Error("must not be asked")
    }
    expect(route(["restart"], { platform: "win32", current })).toBe("own")
    expect(route(["restart"], { split: true, current })).toBe("own")
  })

  it("makes a restart the first update while nothing is installed", () => {
    const current = () => undefined
    expect(route(["restart"], { current })).toBe("update")
    expect(route(["status"], { current })).toBe("own")
  })
})

it("reads the plane from the environment first, then stack.env", () => {
  const split = "EIDO_WEB_PORT=1\nEIDO_STACK_PLANE=split\n"
  expect(isSplitPlane({}, split)).toBe(true)
  expect(isSplitPlane({}, undefined)).toBe(false)
  expect(isSplitPlane({ EIDO_STACK_PLANE: "single" }, split)).toBe(false)
  expect(isSplitPlane({ EIDO_STACK_PLANE: "split" }, undefined)).toBe(true)
})

it("runs through current, so it is whatever is installed at that moment", () => {
  expect(installedBin(appLayout("/s", "/l"))).toBe(
    "/s/app/current/infra/stack/bin.ts"
  )
})
