import { describe, expect, test } from "vitest"

import {
  connectorNotice,
  connectorProblem,
  failureWhy,
  macOffline,
} from "../lib/connector-problem"
import type { Connector } from "../lib/connectors"
import { formatTime } from "../lib/simplefin-sync"
import {
  appleUnavailable,
  drive,
  driveDegraded,
  driveDisabled,
  driveDrifted,
  gmail,
  protonCalendarOpen,
  protonMailOpen,
  thingsUnavailable,
} from "./fixtures/connectors"
import { NOW } from "./fixtures/today"

const SOON = "2026-10-18T12:05:00.000Z"

const named = (name: string, changes: Partial<Connector> = {}): Connector => ({
  ...drive,
  name,
  ...changes,
})
const refused = (name: string) =>
  named(name, { enabled: false, health: "open", lastError: "auth_failed" })
const failing = (name: string, lastError: string): Connector =>
  named(name, {
    health: "degraded",
    consecutiveFailures: 1,
    lastError,
    nextAttemptAt: SOON,
  })

describe("connectorProblem", () => {
  test("a working connector has none, and neither has one with no credential", () => {
    expect(connectorProblem(gmail, NOW)).toBeNull()
    expect(
      connectorProblem({ ...refused("gmail"), credentialStored: false }, NOW)
    ).toBeNull()
  })

  test("a refused Google sign-in asks for a new one, not for a re-pin", () => {
    expect(connectorProblem(refused("gmail"), NOW)).toEqual({
      why: "Google refused Eido's access.",
      step: "Sign in again.",
      href: "/admin/connectors#connector-gmail",
      linkLabel: "Reconnect",
      needsOwner: true,
    })
  })

  test("a refusal names what each connector signs in with, and where", () => {
    const told = (name: string) => {
      const problem = connectorProblem(refused(name), NOW)
      return [problem?.why, problem?.step, problem?.href]
    }
    expect(told("simplefin")).toEqual([
      "SimpleFIN refused Eido's access.",
      "Add a new setup token.",
      "/admin/connectors#connector-simplefin",
    ])
    expect(told("proton-calendar")).toEqual([
      "Proton Bridge refused the password.",
      "Enter the Bridge password again.",
      "/admin/connectors#connector-proton-mail",
    ])
    expect(told("things")).toEqual([
      "The Mac does not let Eido use Things.",
      "On the Mac, open System Settings > Privacy & Security > Automation and turn on Things under “node”, the program that runs Eido. Then reconnect.",
      "/admin/connectors#connector-things",
    ])
    expect(told("apple-eventkit")).toEqual([
      "The Mac does not let Eido read Calendar and Reminders.",
      "Allow Eido Helper in Privacy & Security on the Mac, then reconnect.",
      "/admin/connectors#connector-apple-eventkit",
    ])
  })

  test("a refusal of Messages is Full Disk Access, and leads to its setup steps", () => {
    expect(connectorProblem(refused("messages"), NOW)).toEqual({
      why: "The Messages reader is not allowed to read your messages.",
      step: "Allow the Messages reader Full Disk Access on the Mac, then run “pnpm stack:gate connect messages” there.",
      href: "/admin/connectors#connector-messages",
      linkLabel: "Set up",
      needsOwner: true,
    })
  })

  test("drift leads to the review, and wins over an old refusal", () => {
    const drifted = { ...driveDrifted, lastError: "auth_failed" }
    expect(connectorProblem(drifted, NOW)).toEqual({
      why: "What Drive can do changed since you approved it.",
      step: "Review the change to turn it back on.",
      href: "/connectors#connector-drive",
      linkLabel: "Review",
      needsOwner: true,
    })
  })

  test("a pin older than Eido's own copy is an update to review", () => {
    expect(
      connectorProblem(
        named("simplefin", {
          enabled: false,
          drift: { added: [], removed: [] },
        }),
        NOW
      )?.why
    ).toBe("An Eido update changed how it reads SimpleFIN.")
  })

  test("a connector turned off for no reason the gate gives offers no step it cannot take", () => {
    expect(connectorProblem(driveDisabled, NOW)).toEqual({
      why: "Eido turned Drive off.",
      step: "It stays off until its access is approved again.",
      needsOwner: false,
    })
  })

  test("a timeout is Eido's to retry, and says when", () => {
    expect(connectorProblem(failing("simplefin", "timeout"), NOW)).toEqual({
      why: "SimpleFIN did not answer.",
      step: `Eido tries again at ${formatTime(SOON)}.`,
      needsOwner: false,
    })
  })

  test("the retry says the date on another day, and no time once it has passed", () => {
    const step = (nextAttemptAt: string | undefined) => {
      const connector = failing("simplefin", "timeout")
      delete connector.nextAttemptAt
      return connectorProblem(
        nextAttemptAt === undefined
          ? connector
          : { ...connector, nextAttemptAt },
        NOW
      )?.step
    }
    expect(step("2026-10-21T12:00:00.000Z")).toMatch(/ on Oct 21 at /)
    expect(step("2026-10-18T10:14:00.000Z")).toBe(
      "Eido tries again on its next check."
    )
    expect(step(undefined)).toBe("Eido tries again by itself.")
  })

  test("a payment due needs the owner; the daily limit does not", () => {
    expect(
      connectorProblem(failing("simplefin", "payment_required"), NOW)
    ).toEqual({
      why: "SimpleFIN needs a payment before it answers.",
      step: `Check your SimpleFIN account. Eido tries again at ${formatTime(SOON)}.`,
      needsOwner: true,
    })
    expect(connectorProblem(failing("simplefin", "Daily limit"), NOW)).toEqual({
      why: "Eido used up today's SimpleFIN reads.",
      step: "It reads again after midnight.",
      needsOwner: false,
    })
  })

  test("a service the Mac could not reach is not blamed for it", () => {
    expect(connectorProblem(failing("gmail", "unreachable"), NOW)).toEqual({
      why: "The Mac could not reach Google.",
      step: `If this lasts, check the Mac's internet connection. Eido tries again at ${formatTime(SOON)}.`,
      needsOwner: false,
    })
  })

  test("Bridge needs the owner only once it keeps not answering", () => {
    expect(connectorProblem(protonMailOpen, NOW)).toMatchObject({
      why: "Proton Bridge is not answering.",
      step: "Open Proton Mail Bridge on the Mac. Eido connects again within about a minute.",
      needsOwner: true,
    })
    // Bridge answered with an error: it is open, and the gate waits longer.
    expect(
      connectorProblem({ ...protonMailOpen, lastError: "unavailable" }, NOW)
        ?.step
    ).toBe(
      "Check that Proton Mail Bridge is running on the Mac. Eido tries again on its next check."
    )
    expect(
      connectorProblem(failing("proton-mail", "handshake_failed"), NOW)
    ).toMatchObject({ why: "Proton Bridge did not answer.", needsOwner: false })
  })

  test("a slow answer from Things now and then is Eido's to retry", () => {
    const slow = { ...failing("things", "timeout"), lastSuccessAt: SOON }
    expect(connectorProblem(slow, NOW)).toEqual({
      why: "Things took too long to answer.",
      step: `That can happen with long lists. Eido tries again at ${formatTime(SOON)}.`,
      needsOwner: false,
    })
  })

  test("Things that keeps not answering, or never has, sends the owner to the Mac's screen", () => {
    const stuck = {
      why: "Things is not answering.",
      step: `Look at the Mac's screen. If macOS asks whether “node” may control Things, allow it. If Things is showing a message, close it. Eido tries again at ${formatTime(SOON)}.`,
      needsOwner: true,
    }
    const never = failing("things", "timeout")
    expect(connectorProblem(never, NOW)).toEqual(stuck)
    const open: Connector = { ...never, health: "open", lastSuccessAt: SOON }
    expect(connectorProblem(open, NOW)).toEqual(stuck)
  })

  test("Things that is not open says to open it, and needs the owner once it stays so", () => {
    const closed = failing("things", "not_open")
    expect(connectorProblem(closed, NOW)).toEqual({
      why: "Things is not open on the Mac.",
      step: `Open it there. Eido tries again at ${formatTime(SOON)}.`,
      needsOwner: false,
    })
    expect(
      connectorProblem({ ...closed, health: "open" }, NOW)?.needsOwner
    ).toBe(true)
    expect(connectorProblem(failing("things", "unavailable"), NOW)?.why).toBe(
      "Things is not working right now."
    )
  })

  test("a signed-out Mac says so, and Messages names its own reader", () => {
    expect(connectorProblem(thingsUnavailable, NOW)).toEqual({
      why: "Your Mac is signed out.",
      step: "Sign in on the Mac.",
      needsOwner: true,
    })
    expect(
      connectorProblem({ ...thingsUnavailable, name: "messages" }, NOW)?.why
    ).toBe("The Messages reader is not running on the Mac.")
  })
})

describe("failureWhy", () => {
  test("no code reaches the owner as it is", () => {
    expect(failureWhy("drive", "rate_limited")).toBe(
      "Google asked Eido to slow down."
    )
    expect(failureWhy("files", "unavailable")).toBe(
      "The folder reader is not working right now."
    )
    expect(failureWhy("future-thing", "handshake_failed")).toBe(
      "future-thing did not answer."
    )
    expect(failureWhy("things", "auth_failed")).toBe(
      "The Mac does not let Eido use Things."
    )
  })
})

describe("macOffline", () => {
  const away = (name: string) => failing(name, "unreachable")

  test("is two services out of reach at once, not one, and not one company twice", () => {
    expect(macOffline([away("gmail"), away("simplefin")])).toBe(true)
    expect(macOffline([away("simplefin"), gmail])).toBe(false)
    expect(macOffline([away("gmail"), away("drive")])).toBe(false)
  })

  test("other failures say nothing about the Mac's internet", () => {
    expect(macOffline([away("gmail"), failing("simplefin", "timeout")])).toBe(
      false
    )
  })

  test("ends when Gmail works again, though others were not read since", () => {
    expect(macOffline([gmail, away("drive"), away("simplefin")])).toBe(false)
  })

  test("asks nothing of the owner", () => {
    expect(connectorNotice([away("gmail"), away("simplefin")], NOW)).toBeNull()
  })
})

describe("connectorNotice", () => {
  test("is silent while Eido handles it", () => {
    expect(connectorNotice([gmail, driveDegraded], NOW)).toBeNull()
  })
  test("one problem is told whole, with its own link", () => {
    expect(connectorNotice([refused("gmail"), driveDegraded], NOW)).toEqual({
      text: "Google refused Eido's access. Sign in again.",
      href: "/admin/connectors#connector-gmail",
      linkLabel: "Reconnect",
    })
  })
  test("connectors stopped by one thing count once", () => {
    expect(connectorNotice([thingsUnavailable, appleUnavailable], NOW)).toEqual(
      {
        text: "Your Mac is signed out. Sign in on the Mac.",
        href: "/connectors",
        linkLabel: "Open connectors",
      }
    )
    expect(
      connectorNotice([protonMailOpen, protonCalendarOpen], NOW)?.text
    ).toContain("Open Proton Mail Bridge on the Mac.")
  })
  test("different problems are named and lead to the list", () => {
    expect(
      connectorNotice(
        [refused("gmail"), refused("drive"), thingsUnavailable],
        NOW
      )
    ).toEqual({
      text: "Gmail, Drive and Things need you.",
      href: "/connectors",
      linkLabel: "Open connectors",
    })
  })
})
