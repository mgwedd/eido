import { describe, expect, test } from "vitest"
import { validateCoreApiConnectorSyncStatus } from "@eido/schemas"
import { EntityRequiredError } from "./ingest-entity"
import { createSyncStatusBoard, syncFailureReason } from "./sync-status"

describe("syncFailureReason", () => {
  test("a missing entity is entity_required", () => {
    expect(syncFailureReason(new EntityRequiredError("gmail"))).toBe(
      "entity_required"
    )
  })

  test("any other failure is run_failed, whatever it says", () => {
    expect(
      syncFailureReason(new Error("no entity for this gmail account"))
    ).toBe("run_failed")
    expect(syncFailureReason("boom")).toBe("run_failed")
  })
})

describe("createSyncStatusBoard", () => {
  test("lists nothing before a connector has run", () => {
    expect(createSyncStatusBoard().list()).toEqual([])
  })

  test("a failed run keeps the code and the time, never the message", () => {
    const board = createSyncStatusBoard(() => new Date("2026-07-02T06:30:00Z"))
    board.recorder.failed(
      "drive",
      new Error("token ya29.secret rejected for alice@example.invalid")
    )
    expect(board.list()).toEqual([
      {
        name: "drive",
        outcome: "failed",
        at: "2026-07-02T06:30:00.000Z",
        reason: "run_failed",
      },
    ])
  })

  test("the latest run replaces the one before it, in either direction", () => {
    let time = "2026-07-02T06:00:00Z"
    const board = createSyncStatusBoard(() => new Date(time))
    board.recorder.failed("gmail", new EntityRequiredError("gmail"))
    time = "2026-07-02T06:15:00Z"
    board.recorder.synced("gmail")
    expect(board.list()).toEqual([
      { name: "gmail", outcome: "synced", at: "2026-07-02T06:15:00.000Z" },
    ])
    time = "2026-07-02T06:30:00Z"
    board.recorder.failed("gmail", new EntityRequiredError("gmail"))
    expect(board.list()).toEqual([
      {
        name: "gmail",
        outcome: "failed",
        at: "2026-07-02T06:30:00.000Z",
        reason: "entity_required",
      },
    ])
  })

  test("rows come out by name and satisfy the schema", () => {
    const board = createSyncStatusBoard()
    board.recorder.synced("things")
    board.recorder.failed("gmail", new EntityRequiredError("gmail"))
    board.recorder.synced("drive")
    const connectors = board.list()
    expect(connectors.map((row) => row.name)).toEqual([
      "drive",
      "gmail",
      "things",
    ])
    expect(validateCoreApiConnectorSyncStatus({ connectors }).ok).toBe(true)
  })

  test("follows each sync core has started, and no other", () => {
    let at = 1_000
    const board = createSyncStatusBoard(() => new Date(at))
    board.started("drive", 900_000)
    board.recorder.synced("someone-else")
    expect(board.records()).toEqual([
      {
        name: "drive",
        everyMs: 900_000,
        failures: 0,
        synced: false,
        idle: false,
        since: 1_000,
      },
    ])
    at = 2_000
    board.recorder.failed("drive", new Error("x"))
    board.recorder.failed("drive", new EntityRequiredError("drive"))
    expect(board.records()).toEqual([
      expect.objectContaining({
        failures: 2,
        reason: "entity_required",
        since: 1_000,
      }),
    ])
    board.recorder.idle("drive")
    expect(board.records()[0]).toMatchObject({ failures: 2, idle: true })
    at = 3_000
    board.recorder.synced("drive")
    expect(board.records()).toEqual([
      {
        name: "drive",
        everyMs: 900_000,
        failures: 0,
        synced: true,
        idle: false,
        since: 3_000,
      },
    ])
  })

  test("says the index refuses writes after three in a row, whichever sync it was", () => {
    const board = createSyncStatusBoard()
    const full = Object.assign(new Error("database or disk is full"), {
      code: "ERR_SQLITE_ERROR",
    })
    board.recorder.failed("gmail", full)
    board.recorder.failed("drive", full)
    board.recorder.failed("drive", new Error("no answer"))
    expect(board.indexFailing()).toBe(false)
    board.recorder.failed("things", full)
    expect(board.indexFailing()).toBe(true)
    board.recorder.synced("things")
    expect(board.indexFailing()).toBe(false)
  })
})
