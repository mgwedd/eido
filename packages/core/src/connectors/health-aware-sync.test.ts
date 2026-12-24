import { describe, expect, test } from "vitest"
import { createHealthAwareSync, macRetryAt } from "./health-aware-sync"

describe("a failure on this Mac", () => {
  const NEXT = "2026-11-02T07:31:00.000Z"
  const retryAt = (name: string, lastError: string) =>
    macRetryAt(
      {
        getConnectorHealth: () =>
          Promise.resolve([
            {
              name,
              health: "open",
              consecutiveFailures: 3,
              lastError,
              nextAttemptAt: NEXT,
            },
          ]),
      },
      name
    )

  test("is no internet, or Bridge not answering, and comes back when the gate allows", async () => {
    expect(await retryAt("gmail", "unreachable")).toBe(Date.parse(NEXT))
    expect(await retryAt("proton-mail", "handshake_failed")).toBe(
      Date.parse(NEXT)
    )
  })

  test("is not a service's own failure, which may cost it a request each time", async () => {
    for (const lastError of [
      "handshake_failed",
      "timeout",
      "unavailable",
      "payment_required",
      "rate_limited",
    ])
      expect(await retryAt("simplefin", lastError)).toBeUndefined()
  })
})

describe("health-aware sync callbacks", () => {
  test("skips an open connector until its persisted retry deadline", async () => {
    const gate = {
      getConnectorHealth: () =>
        Promise.resolve([
          {
            name: "proton",
            health: "open" as const,
            consecutiveFailures: 3,
            nextAttemptAt: "2026-10-25T12:00:01.000Z",
          },
        ]),
    }
    const run = createHealthAwareSync(gate, () =>
      Date.parse("2026-10-25T12:00:00.999Z")
    )
    let calls = 0

    expect(
      await run("proton", () => {
        calls++
        return Promise.resolve("synced")
      })
    ).toEqual({ status: "skipped" })
    expect(calls).toBe(0)
  })

  test("runs the callback at the probe deadline while another connector stays independent", async () => {
    const gate = {
      getConnectorHealth: () =>
        Promise.resolve([
          {
            name: "proton",
            health: "open" as const,
            consecutiveFailures: 3,
            nextAttemptAt: "2026-10-25T12:00:00.000Z",
          },
          {
            name: "gmail",
            health: "healthy" as const,
            consecutiveFailures: 0,
          },
        ]),
    }
    const run = createHealthAwareSync(gate, () =>
      Date.parse("2026-10-25T12:00:00.000Z")
    )
    let releaseProton: (() => void) | undefined
    const proton = run(
      "proton",
      () =>
        new Promise<string>((resolve) => {
          releaseProton = () => resolve("recovered")
        })
    )

    expect(await run("proton", () => Promise.resolve("duplicate run"))).toEqual(
      { status: "skipped" }
    )
    expect(
      await run("gmail", () => Promise.resolve("gmail kept syncing"))
    ).toEqual({
      status: "synced",
      result: "gmail kept syncing",
    })
    releaseProton?.()
    expect(await proton).toEqual({ status: "synced", result: "recovered" })
  })

  test("skips a connector absent from the health projection: the gate has not pinned it", async () => {
    const run = createHealthAwareSync({
      getConnectorHealth: () =>
        Promise.resolve([
          { name: "proton", health: "healthy", consecutiveFailures: 0 },
        ]),
    })
    let calls = 0
    expect(
      await run("gmail", () => {
        calls++
        return Promise.resolve(7)
      })
    ).toEqual({ status: "skipped" })
    expect(calls).toBe(0)
  })

  test("an auth-disabled open connector with no retry deadline stays skipped", async () => {
    const gate = {
      getConnectorHealth: () =>
        Promise.resolve([
          {
            name: "proton-mail",
            health: "open" as const,
            consecutiveFailures: 0,
            lastError: "auth_failed",
          },
        ]),
    }
    const run = createHealthAwareSync(gate)
    let attempts = 0
    expect(
      await run("proton-mail", () => {
        attempts++
        return Promise.resolve()
      })
    ).toEqual({ status: "skipped" })
    expect(
      await run("proton-mail", () => {
        attempts++
        return Promise.resolve()
      })
    ).toEqual({ status: "skipped" })
    expect(attempts).toBe(0)
  })
})
