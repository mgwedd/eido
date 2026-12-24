import { describe, expect, test } from "vitest"
import type { CoreApiConnectorSyncStatus } from "@eido/schemas"
import type { ConnectorHealthReader } from "../connectors/health-aware-sync"
import { briefInputsReady } from "./ready"

const SINCE = new Date("2026-11-02T07:30:00.000Z")
const NOW = Date.parse("2026-11-02T07:35:00.000Z")
const BEFORE = "2026-11-02T07:29:59.000Z"
const AFTER = "2026-11-02T07:33:00.000Z"

type Health = Awaited<ReturnType<ConnectorHealthReader["getConnectorHealth"]>>
type Status = CoreApiConnectorSyncStatus["connectors"]

const record = (name: string, over: Partial<Health[number]> = {}) => ({
  name,
  health: "healthy" as const,
  consecutiveFailures: 0,
  ...over,
})

function ready(
  over: {
    status?: Status
    health?: () => Promise<Health>
    work?: Promise<void>[]
  } = {}
): Promise<boolean> {
  return briefInputsReady({
    connectors: ["gmail", "proton"],
    gate: {
      getConnectorHealth:
        over.health ??
        (() => Promise.resolve([record("gmail"), record("proton")])),
    },
    syncStatus: () => over.status ?? [],
    work: () => over.work ?? [],
    now: () => NOW,
  })(SINCE)
}

const synced = (name: string, at: string): Status[number] => ({
  name,
  outcome: "synced",
  at,
})

describe("briefInputsReady", () => {
  test("is ready once every connector was read to the end since then", async () => {
    expect(
      await ready({ status: [synced("gmail", AFTER), synced("proton", AFTER)] })
    ).toBe(true)
  })

  test("is not ready while a connector's last full read is from before", async () => {
    expect(
      await ready({
        status: [synced("gmail", AFTER), synced("proton", BEFORE)],
      })
    ).toBe(false)
  })

  test("waits for another try after a failed run", async () => {
    expect(
      await ready({
        status: [
          synced("gmail", AFTER),
          {
            name: "proton",
            outcome: "failed",
            at: AFTER,
            reason: "run_failed",
          },
        ],
      })
    ).toBe(false)
  })

  test("does not wait for a connector that no run will read soon", async () => {
    const health = (proton: Health): (() => Promise<Health>) => {
      return () => Promise.resolve([record("gmail"), ...proton])
    }
    const status = [synced("gmail", AFTER)]
    expect(await ready({ status, health: health([]) })).toBe(true)
    const retryAt = (nextAttemptAt: string) =>
      health([
        record("proton", {
          health: "open",
          consecutiveFailures: 5,
          nextAttemptAt,
        }),
      ])
    expect(
      await ready({ status, health: retryAt("2026-11-02T08:30:00.000Z") })
    ).toBe(true)
    expect(await ready({ status, health: retryAt(AFTER) })).toBe(false)
  })

  test("waits for a connector held back because its read failed on this Mac", async () => {
    const heldBack = (lastError: string) =>
      ready({
        status: [synced("proton", AFTER)],
        health: () =>
          Promise.resolve([
            record("gmail", {
              health: "open",
              consecutiveFailures: 3,
              lastError,
              nextAttemptAt: "2026-11-02T07:36:00.000Z",
            }),
          ]),
      })
    expect(await heldBack("unreachable")).toBe(false)
    expect(await heldBack("timeout")).toBe(true)
  })

  test("is not ready while the gate cannot say", async () => {
    expect(
      await ready({ health: () => Promise.reject(new Error("no gate")) })
    ).toBe(false)
  })

  test("is not ready while what a sync brought in is still being read", async () => {
    const status = [synced("gmail", AFTER), synced("proton", AFTER)]
    let finish: () => void = () => undefined
    const reading = new Promise<void>((resolve) => (finish = resolve))
    expect(await ready({ status, work: [Promise.resolve(), reading] })).toBe(
      false
    )
    finish()
    expect(await ready({ status, work: [Promise.resolve(), reading] })).toBe(
      true
    )
  })
})
