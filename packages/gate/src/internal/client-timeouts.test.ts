import { afterEach, describe, expect, test, vi } from "vitest"
import {
  createAppleClient,
  createFileClient,
  createIntentClient,
  createMessagesClient,
  createRoutineClient,
  createThingsClient,
} from "./client"
import { NAMES_TIMEOUT_MS, READER_TIMEOUT_MS } from "./messages/reader-client"
import { APPLE_BRIDGE_TIMEOUT_MS } from "./apple/runner"
import { BRIDGE_TIMEOUT_MS as FILE_BRIDGE_TIMEOUT_MS } from "./files/file-helper"
import { LIST_BUDGET_MS } from "./things/list-turns"
import { BRIDGE_SCRIPT_TIMEOUT_MS } from "./things/runner"
import { socketAddress } from "./test-fixtures"

// The gate waits on the session bridge for these durations; a client that gives up sooner
// reports a failure for a call the gate is still waiting on (#914).
describe("gate client default timeouts", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  /** The limit the client armed for its first call, read from the abort signal it created. */
  async function armedTimeout(call: () => Promise<unknown>): Promise<number> {
    const spy = vi.spyOn(AbortSignal, "timeout")
    await call().catch(() => undefined)
    const armed = spy.mock.calls[0]?.[0]
    if (armed === undefined) throw new Error("the client armed no timeout")
    return armed
  }

  const socketPath = socketAddress("/nonexistent-eido-dir", "gate.sock")

  test("the gate's bridge waits are 55 s", () => {
    expect(APPLE_BRIDGE_TIMEOUT_MS).toBe(55_000)
    expect(FILE_BRIDGE_TIMEOUT_MS).toBe(55_000)
  })

  test("the Apple read client waits longer than the gate's EventKit wait", async () => {
    const client = createAppleClient({ socketPath })
    const armed = await armedTimeout(() => client.listCalendars())
    expect(armed).toBe(60_000)
    expect(armed).toBeGreaterThan(APPLE_BRIDGE_TIMEOUT_MS)
  })

  test("the Things client waits longer than a list read may take, its turn included", async () => {
    const client = createThingsClient({ socketPath })
    const armed = await armedTimeout(() => client.listTodos("Today"))
    expect(armed).toBeGreaterThan(LIST_BUDGET_MS)
    expect(armed).toBeGreaterThan(BRIDGE_SCRIPT_TIMEOUT_MS)
  })

  test("a proposal waits longer than a change to Things takes: three scripts, one after the other", async () => {
    const client = createIntentClient({ socketPath })
    const armed = await armedTimeout(() =>
      client.propose({ intent: {}, origin: "reactive" })
    )
    expect(armed).toBeGreaterThan(3 * BRIDGE_SCRIPT_TIMEOUT_MS)
    expect(armed).toBeGreaterThan(2 * FILE_BRIDGE_TIMEOUT_MS)
  })

  test("the routine client waits longer than a to-do that is added without asking", async () => {
    const client = createRoutineClient({ socketPath })
    const armed = await armedTimeout(() =>
      client.propose("rent-note", { slot: "2027-02-01", step: 0 })
    )
    expect(armed).toBeGreaterThan(BRIDGE_SCRIPT_TIMEOUT_MS)
  })

  test("the Messages client waits longer than the gate's reader wait", async () => {
    const client = createMessagesClient({ socketPath })
    const armed = await armedTimeout(() =>
      client.sync({ cursor: null, limit: 10 })
    )
    // A read may first list the conversations and then read the messages.
    expect(armed).toBeGreaterThan(2 * READER_TIMEOUT_MS)
  })

  test("a proposed text waits for the reader's conversations and the name", async () => {
    const client = createIntentClient({ socketPath })
    const proposal = (kind: string) => () =>
      client.propose({ intent: { kind, args: {} }, origin: "reactive" })
    expect(await armedTimeout(proposal("messages.send"))).toBeGreaterThan(
      READER_TIMEOUT_MS + NAMES_TIMEOUT_MS
    )
  })

  test("the file client waits longer than the gate's file helper wait", async () => {
    const client = createFileClient({ socketPath })
    const armed = await armedTimeout(() => client.roots())
    expect(armed).toBe(60_000)
    expect(armed).toBeGreaterThan(FILE_BRIDGE_TIMEOUT_MS)
  })

  // The gate holds each of up to 20,000 senders to the owner's rules before it answers.
  test("a clearing of the inbox is waited for at least 30 s", async () => {
    const client = createIntentClient({ socketPath })
    const armed = await armedTimeout(() =>
      client.propose({ intent: { kind: "email.sort" }, origin: "reactive" })
    )
    expect(armed).toBeGreaterThanOrEqual(30_000)
  })
})
