import { fact, type Fact } from "@eido/schemas"
import { afterEach, describe, expect, test, vi } from "vitest"
import {
  connectorTrouble,
  loadStandings,
  macOffline,
  whyNow,
} from "../lib/connector-trouble"
import type { Connector } from "../lib/connectors"
import { formatTime } from "../lib/simplefin-sync"
import { stubGate, json, offline } from "./card-harness"
import { drive, gmail, thingsUnavailable } from "./fixtures/connectors"
import { setup, told } from "./fixtures/setup"
import { NOW } from "./fixtures/today"

const like = (words: RegExp): unknown => expect.stringMatching(words)

afterEach(() => vi.unstubAllGlobals())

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
const trouble = (connector: Connector, ...facts: Fact[]) =>
  connectorTrouble(connector, told(...facts), NOW)

describe("connectorTrouble", () => {
  test("a working connector has none, and neither has one with no credential", () => {
    const wrong = fact("gmail.connection", "refused")
    expect(trouble(gmail)).toBeNull()
    expect(
      trouble({ ...refused("gmail"), credentialStored: false }, wrong)
    ).toBeNull()
  })

  test("says the Mac's own words, and offers its fix", () => {
    const problem = trouble(
      refused("gmail"),
      fact("gmail.connection", "reading-refused")
    )
    expect(problem).toMatchObject({
      needsOwner: true,
      fix: { kind: "open", thing: "connections" },
    })
    expect(problem?.why).toMatch(
      /^Google ended the sign-in eido reads Gmail with\. ./
    )
  })

  test.each([
    ["drive", fact("google-drive.connection", "refused")],
    ["proton-mail", fact("proton-mail.connection", "refused")],
    ["simplefin", fact("simplefin.connection", "refused")],
    ["files", fact("files.connection", "refused")],
    ["things", fact("things.connection", "refused")],
    ["apple-eventkit", fact("apple.connection", "refused")],
    ["messages", fact("messages.connection", "refused")],
  ])("finds the feature that speaks for %s", (name, said) => {
    const problem = trouble(refused(name), said)
    expect(problem?.why).toBeTruthy()
    expect(problem?.fix).toBeDefined()
    // A problem of another feature is not this connection's.
    expect(
      trouble(refused(name), fact("vault.checkpoint", "keychain-locked"))
    ).toEqual({ needsOwner: true })
  })

  test("a failure that passes by itself says when eido tries next, to the minute", () => {
    const slow = failing("drive", "timeout")
    const said = fact("google-drive.connection", "retrying")
    expect(trouble(slow, said)).toEqual({
      needsOwner: false,
      why: "eido got no answer from Google Drive just now. It tries again by itself.",
      nextTry: formatTime(SOON),
    })
    expect(
      trouble({ ...slow, nextAttemptAt: "2026-10-20T12:05:00.000Z" }, said)
        ?.nextTry
    ).toMatch(/20, /)
    expect(
      trouble({ ...slow, nextAttemptAt: "2026-10-18T11:00:00.000Z" }, said)
    ).not.toHaveProperty("nextTry")
  })

  test("Proton Calendar says what is wrong with the mail that carries it", () => {
    const open = named("proton-calendar", { health: "open" })
    expect(
      trouble(
        open,
        fact("proton-mail.connection", "not-answering"),
        fact("proton-calendar.connection", "not-answering")
      )?.why
    ).toMatch(/^Bridge is not answering\./)
  })

  test("a cause elsewhere on the Mac comes before the connection's own passing note", () => {
    expect(
      trouble(
        failing("messages", "unavailable"),
        fact("messages.reader", "no-access"),
        fact("messages.connection", "retrying")
      )
    ).toMatchObject({
      needsOwner: true,
      why: like(/Full Disk Access/),
      fix: { kind: "mac", pane: "full-disk-access" },
    })
  })

  test("one that works still says what the owner has to settle, never a mere note", () => {
    expect(
      trouble(
        named("things"),
        fact("things.connection", "healthy"),
        fact("things.sync", "no-owner")
      )
    ).toMatchObject({ needsOwner: true, fix: { kind: "open", thing: "you" } })
    expect(
      trouble(
        named("things"),
        fact("things.connection", "healthy"),
        fact("things.sync", "not-yet")
      )
    ).toBeNull()
  })

  test("without the Mac's words it still knows what waits for the owner", () => {
    expect(connectorTrouble(refused("gmail"), [], NOW)).toEqual({
      needsOwner: true,
    })
    expect(connectorTrouble(thingsUnavailable, [], NOW)).toEqual({
      needsOwner: true,
    })
    expect(connectorTrouble(failing("gmail", "timeout"), [], NOW)).toEqual({
      needsOwner: false,
      nextTry: formatTime(SOON),
    })
  })
})

describe("reading the standings", () => {
  const settings = json({ connectors: [refused("gmail")] })
  const problems = told(fact("gmail.connection", "refused"))

  test("puts the problems beside the connectors, and does without them", async () => {
    stubGate({
      "/connector-settings": settings,
      "/setup": json(setup({ problems })),
    })
    const read = () => loadStandings(new AbortController().signal)
    expect(await read()).toMatchObject({ status: "ready", problems })
    stubGate({ "/connector-settings": settings, "/setup": offline })
    expect(await read()).toMatchObject({ status: "ready", problems: [] })
    stubGate({ "/connector-settings": offline, "/setup": offline })
    expect(await read()).toEqual({ status: "offline" })
  })

  test("says why one attempt failed, or nothing", async () => {
    stubGate({ "/setup": json(setup({ problems })) })
    expect(await whyNow("gmail")).toBe(problems[0]?.says)
    expect(await whyNow("things")).toBeUndefined()
  })
})

describe("macOffline", () => {
  const away = (name: string) => failing(name, "unreachable")

  test("is two services out of reach at once, not one, and not one company twice", () => {
    expect(macOffline([away("gmail"), away("simplefin")])).toBe(true)
    expect(macOffline([away("simplefin"), gmail])).toBe(false)
    expect(macOffline([away("gmail"), away("drive")])).toBe(false)
    expect(macOffline([away("proton-mail"), away("proton-calendar")])).toBe(
      false
    )
  })

  test("other failures say nothing about the Mac's internet", () => {
    expect(macOffline([away("gmail"), failing("simplefin", "timeout")])).toBe(
      false
    )
  })

  test("ends when Gmail works again, though others were not read since", () => {
    expect(macOffline([gmail, away("drive"), away("simplefin")])).toBe(false)
  })
})
