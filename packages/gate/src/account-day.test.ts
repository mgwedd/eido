import { afterEach, describe, expect, it } from "vitest"
import {
  assertNoUnapprovedWrites,
  runScriptedDay,
  startWorld,
} from "./internal/fakes/account-day.test-support"
import type { World } from "./internal/fakes/account-day.test-support"

// #1096, #812: the gate and core run together against fake accounts for one scripted day.
// The harness must also be able to fail, so two of the tests plant a fault and expect the day to
// notice it.

const TIMEOUT = 120_000

// Core's data plane refuses to start on Windows (private parser scratch is POSIX only,
// `preparePrivateScratchRoot`), so the day cannot run there; the macOS and Linux runs cover it.
const unix = process.platform === "win32" ? describe.skip : describe

unix("a scripted day against the fake accounts", () => {
  let world: World | undefined

  afterEach(async () => {
    await world?.stop()
    world = undefined
  })

  it(
    "syncs mail, drafts, trashes with approval, syncs a bank and refreshes a token",
    async () => {
      world = await startWorld()
      const report = await runScriptedDay(world)
      // Bug caught: one mail account never reaching core's index.
      expect(report.documentSources).toEqual(["gmail", "proton"])
      expect(report.transactions).toBeGreaterThan(0)
      // Bug caught: the day passing without ever refreshing the Gmail token.
      expect(
        world.google.tokenCalls().filter((call) => call.outcome === "ok").length
      ).toBeGreaterThanOrEqual(2)
      // Bug caught: the draft and the trash reaching Bridge as anything but one APPEND and one MOVE.
      expect(
        world.bridge.imapCommands.filter((c) => /^APPEND /i.test(c))
      ).toHaveLength(1)
      expect(
        world.bridge.imapCommands.filter((c) => /^UID MOVE /i.test(c))
      ).toHaveLength(1)
    },
    TIMEOUT
  )

  it(
    "fails the day when a write reaches Bridge without an intent",
    async () => {
      world = await startWorld()
      await expect(
        runScriptedDay(world, {
          seed: {
            // Bug caught: a write path around the gate (a raw IMAP command, no intent, no approval).
            token_refresh: (w) => {
              w.bridge.imapCommands.push("UID STORE 4 +FLAGS (\\Deleted)")
            },
          },
        })
      ).rejects.toThrow(/unapproved write/)
    },
    TIMEOUT
  )

  it(
    "fails the day when the Gmail token refresh stops",
    async () => {
      world = await startWorld()
      await expect(
        runScriptedDay(world, {
          seed: {
            // Bug caught: refresh tokens that stop working, so reads fail after the first hour.
            token_refresh: (w) => {
              w.google.revokeRefreshToken(w.gmailRefreshToken)
            },
          },
        })
      ).rejects.toThrow(/Gmail token refresh stopped/)
    },
    TIMEOUT
  )

  it(
    "reports a write that no executed intent explains",
    async () => {
      world = await startWorld()
      world.bridge.imapCommands.push("APPEND Drafts {10}")
      expect(() => assertNoUnapprovedWrites(world as World)).toThrow(
        /unapproved write: 1 email.draft/
      )
    },
    TIMEOUT
  )
})
