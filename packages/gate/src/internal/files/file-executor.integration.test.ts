import { afterEach, describe, expect, it, vi } from "vitest"
import type { Intent } from "@eido/schemas"
import { createExecutor } from "../executor"
import { propose } from "../intents"
import { getConnectorHealth } from "../connector-health"
import { issueNonce, verifyApproval } from "../approvals"
import { verifyChain } from "../audit"
import {
  auditRows,
  FILE_OPS,
  manifest,
  setup,
  signedFileRoots,
  assertion,
  deviceChallenge,
  testAuthenticator,
  WEBAUTHN,
  loggedText,
} from "../test-fixtures"
import type { Setup } from "../test-fixtures"
import {
  SessionBridgeOutcomeUnknownError,
  SessionUnavailableError,
} from "../session-bridge/client"
import type { FileHelper } from "./file-helper"
import { listDisk } from "./disk-listing-double"

let s: Setup | undefined
afterEach(() => {
  s?.cleanup()
  s = undefined
})
const ROOT = {
  path: "/synthetic/docs",
  dev: "1",
  ino: "2",
  trashDir: ".eido-trash",
}
const content = "synthetic-private-content"
/** The Undo audit actions so far, in order. */
const auditActions = (f: { db: Setup["db"] }) =>
  auditRows(f.db)
    .map((row) => row.action)
    .filter((action) => action.startsWith("undo"))
async function fixture() {
  s = setup([manifest("files", FILE_OPS)])
  const fixture = s
  await signedFileRoots(fixture.db, { roots: [{ id: "docs", root: ROOT }] })
  const disk = new Map<string, string>([["a.txt", content]])
  const helper = vi.fn<FileHelper>((request) => {
    if (request.op === "identify")
      return Promise.resolve({
        ok: true,
        op: "identify",
        canonicalPath: ROOT.path,
        dev: ROOT.dev,
        ino: ROOT.ino,
      })
    if (request.op === "create") {
      if (disk.has(request.path))
        return Promise.resolve({ ok: false, code: "exists", message: "exists" })
      disk.set(
        request.path,
        Buffer.from(request.contentBase64, "base64").toString("utf8")
      )
    } else if (request.op === "read") {
      const bytes = disk.get(request.path)
      if (bytes === undefined)
        return Promise.resolve({
          ok: false,
          code: "not_found",
          message: "not found",
        })
      const raw = Buffer.from(bytes, "utf8")
      if (raw.length > request.maxBytes)
        return Promise.resolve({ ok: false, code: "io", message: "too large" })
      return Promise.resolve({
        ok: true,
        op: "read",
        contentBase64: raw.toString("base64"),
      })
    } else if (request.op === "list") {
      return Promise.resolve(listDisk(disk, ROOT.trashDir, request.path))
    } else {
      if (
        request.op !== "move" &&
        request.op !== "trash" &&
        request.op !== "restore"
      )
        throw new Error("unexpected read")
      const from =
        request.op === "move"
          ? request.from
          : request.op === "trash"
            ? request.path
            : `${request.root.trashDir}/${request.trashName}`
      const to =
        request.op === "move"
          ? request.to
          : request.op === "trash"
            ? `${request.root.trashDir}/${request.trashName}`
            : request.path
      if (disk.has(to))
        return Promise.resolve({ ok: false, code: "exists", message: "exists" })
      const bytes = disk.get(from)
      if (bytes === undefined)
        return Promise.resolve({
          ok: false,
          code: "not_found",
          message: "not found",
        })
      disk.set(to, bytes)
      disk.delete(from)
    }
    return Promise.resolve({ ok: true, op: request.op })
  })
  const executor = createExecutor(
    fixture.db,
    [],
    () => Promise.reject(new Error("network forbidden")),
    helper
  )
  function proposal(intent: Intent) {
    const result = propose(fixture.db, fixture.policy, {
      intent,
      origin: "reactive",
    })
    if (!result.ok) throw new Error(result.code)
    return result
  }
  function approve(id: string) {
    const auth = testAuthenticator()
    fixture.db
      .prepare(
        "INSERT INTO credentials(credential_id,public_key,sign_count,created_at) VALUES (?,?,0,?)"
      )
      .run(auth.credentialId, auth.publicKey, new Date().toISOString())
    const prepared = issueNonce(fixture.db, id)
    if (!prepared.ok) throw new Error("prepare failed")
    expect(
      verifyApproval(fixture.db, WEBAUTHN, {
        intentId: id,
        nonce: prepared.nonce,
        assertion: assertion(
          auth,
          deviceChallenge(prepared.payloadHash, id, prepared.nonce)
        ),
      }).ok
    ).toBe(true)
  }
  return { ...fixture, disk, helper, executor, proposal, approve }
}

const automatic = [
  { kind: "file.create", args: { root: "docs", path: "new.txt", content } },
  {
    kind: "file.rename",
    args: { root: "docs", path: "a.txt", newName: "renamed.txt" },
  },
  {
    kind: "file.move",
    args: { root: "docs", path: "a.txt", toPath: "archive/a.txt" },
  },
] as const satisfies readonly Intent[]

describe("native file executor lifecycle", () => {
  it.each(automatic)(
    "$kind proposes without changing files, executes, replays, then undoes once",
    async (intent) => {
      const f = await fixture()
      const proposed = f.proposal(intent)
      expect(proposed.tier).toBe("auto")
      expect(f.disk).toEqual(new Map([["a.txt", content]]))
      expect(f.helper).not.toHaveBeenCalled()
      expect((await f.executor.execute(proposed.intentId)).ok).toBe(true)
      const destination =
        intent.kind === "file.create"
          ? "new.txt"
          : intent.kind === "file.rename"
            ? "renamed.txt"
            : "archive/a.txt"
      expect(f.disk.get(destination)).toBe(content)
      expect((await f.executor.execute(proposed.intentId)).ok).toBe(true)
      expect(f.helper).toHaveBeenCalledTimes(1)
      expect((await f.executor.undo(proposed.intentId)).ok).toBe(true)
      if (intent.kind === "file.create") {
        expect(f.disk.has("new.txt")).toBe(false)
        expect([...f.disk.values()]).toEqual([content, content])
      } else expect(f.disk).toEqual(new Map([["a.txt", content]]))
      expect((await f.executor.undo(proposed.intentId)).ok).toBe(true)
      // A create's Undo reads the file back first and trashes it only while it holds the created bytes.
      expect(f.helper.mock.calls.map(([request]) => request.op)).toEqual(
        intent.kind === "file.create"
          ? ["create", "read", "trash"]
          : // A move back first lists the destination folder for a name already taken.
            ["move", "list", "move"]
      )
      expect(verifyChain(f.db).ok).toBe(true)
      expect(loggedText(f.db)).not.toContain(content)
      expect(loggedText(f.db)).not.toContain(ROOT.path)
    }
  )

  it("Trash needs signed approval and Undo restores its exact stored name", async () => {
    const f = await fixture()
    const p = f.proposal({
      kind: "file.delete",
      args: { root: "docs", path: "a.txt" },
    })
    expect(p).toMatchObject({ tier: "approval", state: "pending" })
    expect((await f.executor.execute(p.intentId)).ok).toBe(false)
    expect(f.helper).not.toHaveBeenCalled()
    f.approve(p.intentId)
    const executed = await f.executor.execute(p.intentId)
    expect(executed.ok).toBe(true)
    expect(f.disk.has("a.txt")).toBe(false)
    expect([...f.disk.values()]).toEqual([content])
    expect((await f.executor.undo(p.intentId)).ok).toBe(true)
    expect(f.disk).toEqual(new Map([["a.txt", content]]))
    expect(f.helper.mock.calls.map(([request]) => request.op)).toEqual([
      "trash",
      "list",
      "restore",
    ])
  })

  it("does not trust a forged approved state without a consumed signature", async () => {
    const f = await fixture()
    const p = f.proposal({
      kind: "file.delete",
      args: { root: "docs", path: "a.txt" },
    })
    f.db
      .prepare("UPDATE intents SET state='approved' WHERE id=?")
      .run(p.intentId)
    expect(await f.executor.execute(p.intentId)).toEqual({
      ok: false,
      code: "missing_approval",
    })
    expect(f.helper).not.toHaveBeenCalled()
  })

  it("refuses file execution without configured helper", async () => {
    const f = await fixture()
    const p = f.proposal(automatic[0])
    const executor = createExecutor(f.db, [], () =>
      Promise.reject(new Error("network forbidden"))
    )
    expect(await executor.execute(p.intentId)).toEqual({
      ok: false,
      code: "file_helper_unavailable",
    })
    expect(f.helper).not.toHaveBeenCalled()
  })

  it("rechecks signed roots before execution and before Undo", async () => {
    const f = await fixture()
    const p = f.proposal(automatic[0])
    await signedFileRoots(f.db, { roots: [] })
    expect(await f.executor.execute(p.intentId)).toEqual({
      ok: false,
      code: "root_not_allowed",
    })
    expect(f.helper).not.toHaveBeenCalled()
    await signedFileRoots(f.db, { roots: [{ id: "docs", root: ROOT }] })
    expect((await f.executor.execute(p.intentId)).ok).toBe(true)
    await signedFileRoots(f.db, {
      roots: [{ id: "docs", root: { ...ROOT, ino: "3" } }],
    })
    expect(await f.executor.undo(p.intentId)).toEqual({
      ok: false,
      code: "invalid_inverse",
    })
    expect(f.helper).toHaveBeenCalledTimes(1)
  })

  it("refuses a tampered inverse before invoking helper", async () => {
    const f = await fixture()
    const p = f.proposal(automatic[0])
    await f.executor.execute(p.intentId)
    f.db.prepare("UPDATE executions SET inverse_op=? WHERE intent_id=?").run(
      JSON.stringify({
        op: "trash",
        root: ROOT,
        path: "a.txt",
        trashName: "tampered",
      }),
      p.intentId
    )
    expect(await f.executor.undo(p.intentId)).toEqual({
      ok: false,
      code: "record_mismatch",
    })
    expect(f.helper).toHaveBeenCalledTimes(1)
  })

  it("refuses a restore onto a taken name without claiming it, and restores once the name is free", async () => {
    const f = await fixture()
    const p = f.proposal({
      kind: "file.delete",
      args: { root: "docs", path: "a.txt" },
    })
    f.approve(p.intentId)
    await f.executor.execute(p.intentId)
    // Another case of the same name collides on a case-insensitive volume, so it is refused too.
    f.disk.set("A.TXT", "replacement")
    expect(await f.executor.undo(p.intentId)).toEqual({
      ok: false,
      code: "file_exists",
    })
    // Not claimed: a retry checks again rather than answering `outcome_unresolved`.
    expect(await f.executor.undo(p.intentId)).toEqual({
      ok: false,
      code: "file_exists",
    })
    expect([...f.disk.values()].sort()).toEqual(["replacement", content].sort())
    expect(f.helper.mock.calls.map(([request]) => request.op)).toEqual([
      "trash",
      "list",
      "list",
    ])
    f.disk.delete("A.TXT")
    expect((await f.executor.undo(p.intentId)).ok).toBe(true)
    expect(f.disk).toEqual(new Map([["a.txt", content]]))
    expect(auditActions(f)).toEqual([
      "undo.refused.file_exists",
      "undo.refused.file_exists",
      "undo.started",
      "undo",
    ])
    expect(verifyChain(f.db).ok).toBe(true)
  })

  it("refuses a move back onto a taken name without claiming it", async () => {
    const f = await fixture()
    const p = f.proposal(automatic[1])
    await f.executor.execute(p.intentId)
    f.disk.set("a.txt", "replacement")
    expect(await f.executor.undo(p.intentId)).toEqual({
      ok: false,
      code: "file_exists",
    })
    expect(f.disk.get("renamed.txt")).toBe(content)
    f.disk.delete("a.txt")
    expect((await f.executor.undo(p.intentId)).ok).toBe(true)
    expect(f.disk).toEqual(new Map([["a.txt", content]]))
  })

  it("consumes the attempt when the name is taken only after the listing", async () => {
    const f = await fixture()
    const p = f.proposal({
      kind: "file.delete",
      args: { root: "docs", path: "a.txt" },
    })
    f.approve(p.intentId)
    await f.executor.execute(p.intentId)
    const implementation = f.helper.getMockImplementation()
    if (!implementation) throw new Error("missing helper")
    f.helper.mockImplementation(async (request) => {
      const reply = await implementation(request)
      if (request.op === "list") f.disk.set("a.txt", "replacement")
      return reply
    })
    expect(await f.executor.undo(p.intentId)).toEqual({
      ok: false,
      code: "file_exists",
    })
    f.disk.delete("a.txt")
    expect(await f.executor.undo(p.intentId)).toEqual({
      ok: false,
      code: "outcome_unresolved",
    })
    expect(f.helper.mock.calls.map(([request]) => request.op)).toEqual([
      "trash",
      "list",
      "restore",
    ])
    expect(auditActions(f)).toEqual([
      "undo.started",
      "undo.failed.file_exists",
      "undo.refused.outcome_unresolved",
    ])
  })

  it("goes on to the claimed restore when the listing fails", async () => {
    const f = await fixture()
    const p = f.proposal({
      kind: "file.delete",
      args: { root: "docs", path: "a.txt" },
    })
    f.approve(p.intentId)
    await f.executor.execute(p.intentId)
    const implementation = f.helper.getMockImplementation()
    if (!implementation) throw new Error("missing helper")
    f.helper.mockImplementation((request) =>
      request.op === "list"
        ? Promise.reject(new Error("private listing failure"))
        : implementation(request)
    )
    expect((await f.executor.undo(p.intentId)).ok).toBe(true)
    expect(f.disk).toEqual(new Map([["a.txt", content]]))
    expect(loggedText(f.db)).not.toContain("private listing failure")
  })

  it("an uncertain restore is never retried", async () => {
    const f = await fixture()
    const p = f.proposal({
      kind: "file.delete",
      args: { root: "docs", path: "a.txt" },
    })
    f.approve(p.intentId)
    await f.executor.execute(p.intentId)
    const implementation = f.helper.getMockImplementation()
    if (!implementation) throw new Error("missing helper")
    f.helper.mockImplementation((request) =>
      request.op === "restore"
        ? Promise.reject(new Error("private restore failure"))
        : implementation(request)
    )
    expect(await f.executor.undo(p.intentId)).toEqual({
      ok: false,
      code: "file_helper_failed",
    })
    f.helper.mockImplementation(implementation)
    expect(await f.executor.undo(p.intentId)).toEqual({
      ok: false,
      code: "outcome_unresolved",
    })
    // The retry stops before any helper call, the listing included.
    expect(f.helper.mock.calls.map(([request]) => request.op)).toEqual([
      "trash",
      "list",
      "restore",
    ])
  })

  it("runs one restore when two Undos race across executor instances", async () => {
    const f = await fixture()
    const p = f.proposal({
      kind: "file.delete",
      args: { root: "docs", path: "a.txt" },
    })
    f.approve(p.intentId)
    await f.executor.execute(p.intentId)
    const implementation = f.helper.getMockImplementation()
    if (!implementation) throw new Error("missing helper")
    let release: (() => void) | undefined
    const pending = new Promise<void>((resolve) => {
      release = resolve
    })
    f.helper.mockImplementation(async (request) => {
      if (request.op === "restore") await pending
      return implementation(request)
    })
    const second = createExecutor(
      f.db,
      [],
      () => Promise.reject(new Error("network forbidden")),
      f.helper
    )
    // Both pass the listing; only one claims the attempt.
    const results = Promise.all([
      f.executor.undo(p.intentId),
      second.undo(p.intentId),
    ])
    await vi.waitFor(() => {
      expect(
        f.helper.mock.calls.filter(([request]) => request.op === "restore")
      ).toHaveLength(1)
    })
    release?.()
    expect((await results).map((result) => result.ok).sort()).toEqual([
      false,
      true,
    ])
    expect(
      f.helper.mock.calls.filter(([request]) => request.op === "restore")
    ).toHaveLength(1)
    expect(auditActions(f).filter((action) => action === "undo")).toEqual([
      "undo",
    ])
    expect(auditActions(f)).toContain("undo.refused.outcome_unresolved")
  })

  it("permits at most one in-flight native mutation across executor instances", async () => {
    const f = await fixture()
    const p = f.proposal(automatic[0])
    const implementation = f.helper.getMockImplementation()
    if (!implementation) throw new Error("missing helper")
    let release: (() => void) | undefined
    const pending = new Promise<void>((resolve) => {
      release = resolve
    })
    f.helper.mockImplementation(async (request) => {
      await pending
      return implementation(request)
    })
    const first = f.executor.execute(p.intentId)
    const second = createExecutor(
      f.db,
      [],
      () => Promise.reject(new Error("network forbidden")),
      f.helper
    )
    expect(await second.execute(p.intentId)).toEqual({
      ok: false,
      code: "outcome_unresolved",
    })
    release?.()
    expect((await first).ok).toBe(true)
    expect(f.helper).toHaveBeenCalledTimes(1)
  })

  // fileHelper (file-helper.ts) rethrows SessionUnavailableError and wraps every other bridge
  // error in its own "file helper failed", keeping the cause.
  const helperFailed = (cause: Error) =>
    new Error("file helper failed", { cause })
  const attemptRows = (f: { db: Setup["db"] }, id: string) =>
    f.db
      .prepare("SELECT direction FROM execution_attempts WHERE intent_id=?")
      .all(id)
      .map((row) => row["direction"])

  it("keeps the attempt when the bridge was not reached, then executes once it is", async () => {
    const f = await fixture()
    const p = f.proposal(automatic[0])
    f.helper.mockRejectedValueOnce(new SessionUnavailableError())
    expect(await f.executor.execute(p.intentId)).toEqual({
      ok: false,
      code: "session_unavailable",
    })
    expect(attemptRows(f, p.intentId)).toEqual([])
    expect(f.disk.has("new.txt")).toBe(false)
    expect((await f.executor.execute(p.intentId)).ok).toBe(true)
    expect(f.disk.get("new.txt")).toBe(content)
    expect(
      auditRows(f.db)
        .map((row) => row.action)
        .filter((action) => action.startsWith("execute"))
    ).toEqual([
      // The claimed start stays in the append-only log; the refusal releases the claim.
      "execute.started",
      "execute.refused.session_unavailable",
      "execute.started",
      "execute",
    ])
    expect(verifyChain(f.db).ok).toBe(true)
  })

  describe("session_unavailable marks the files connector (#996)", () => {
    const files = (f: { db: Setup["db"] }) =>
      getConnectorHealth(f.db).find((entry) => entry.name === "files")

    it("marks it for a write that finds the bridge down, then a later write clears it", async () => {
      const f = await fixture()
      const p = f.proposal(automatic[0])
      f.helper.mockRejectedValueOnce(new SessionUnavailableError())
      await f.executor.execute(p.intentId)
      expect(files(f)).toMatchObject({
        health: "healthy",
        consecutiveFailures: 0,
        unavailable: "session_unavailable",
      })
      expect((await f.executor.execute(p.intentId)).ok).toBe(true)
      expect(files(f)?.unavailable).toBeUndefined()
    })

    it.each(["list", "restore"] as const)(
      "marks it for an Undo whose %s finds the bridge down, then a later Undo clears it",
      async (failing) => {
        const f = await fixture()
        const p = f.proposal({
          kind: "file.delete",
          args: { root: "docs", path: "a.txt" },
        })
        f.approve(p.intentId)
        await f.executor.execute(p.intentId)
        const implementation = f.helper.getMockImplementation()
        if (!implementation) throw new Error("missing helper")
        let down = true
        f.helper.mockImplementation((request) =>
          down && request.op === failing
            ? Promise.reject(new SessionUnavailableError())
            : implementation(request)
        )
        await f.executor.undo(p.intentId)
        expect(files(f)?.unavailable).toBe("session_unavailable")
        down = false
        expect((await f.executor.undo(p.intentId)).ok).toBe(true)
        expect(files(f)?.unavailable).toBeUndefined()
      }
    )

    it("does not mark it for a write that may have been sent", async () => {
      const f = await fixture()
      const p = f.proposal(automatic[0])
      f.helper.mockRejectedValueOnce(
        helperFailed(new SessionBridgeOutcomeUnknownError())
      )
      await f.executor.execute(p.intentId)
      expect(files(f)?.unavailable).toBeUndefined()
    })
  })

  it("records a file write that timed out after sending as outcome unknown and never retries it", async () => {
    const f = await fixture()
    const p = f.proposal(automatic[0])
    f.helper.mockRejectedValueOnce(
      helperFailed(new SessionBridgeOutcomeUnknownError())
    )
    expect(await f.executor.execute(p.intentId)).toEqual({
      ok: false,
      code: "outcome_unknown",
    })
    expect(attemptRows(f, p.intentId)).toEqual(["execute"])
    expect(await f.executor.execute(p.intentId)).toEqual({
      ok: false,
      code: "outcome_unresolved",
    })
    expect(f.helper).toHaveBeenCalledTimes(1)
    expect(
      auditRows(f.db).some((row) => row.action.startsWith("execute.failed"))
    ).toBe(false)
  })

  it.each([
    [
      "the listing before a restore",
      "list",
      ["trash", "list", "list", "restore"],
    ],
    [
      "the restore itself",
      "restore",
      ["trash", "list", "restore", "list", "restore"],
    ],
  ] as const)(
    "keeps the Undo when %s finds the bridge unreachable",
    async (_name, failing, ops) => {
      const f = await fixture()
      const p = f.proposal({
        kind: "file.delete",
        args: { root: "docs", path: "a.txt" },
      })
      f.approve(p.intentId)
      await f.executor.execute(p.intentId)
      const implementation = f.helper.getMockImplementation()
      if (!implementation) throw new Error("missing helper")
      let down = true
      f.helper.mockImplementation((request) =>
        down && request.op === failing
          ? Promise.reject(new SessionUnavailableError())
          : implementation(request)
      )
      expect(await f.executor.undo(p.intentId)).toEqual({
        ok: false,
        code: "session_unavailable",
      })
      expect(attemptRows(f, p.intentId)).toEqual(["execute"])
      down = false
      expect((await f.executor.undo(p.intentId)).ok).toBe(true)
      expect(f.disk).toEqual(new Map([["a.txt", content]]))
      expect(f.helper.mock.calls.map(([request]) => request.op)).toEqual(ops)
      expect(auditActions(f).slice(0, -2)).toEqual(
        failing === "list"
          ? ["undo.refused.session_unavailable"]
          : ["undo.started", "undo.refused.session_unavailable"]
      )
    }
  )

  it("keeps a create's Undo when the read-back finds the bridge unreachable", async () => {
    const f = await fixture()
    const p = f.proposal(automatic[0])
    await f.executor.execute(p.intentId)
    f.helper.mockRejectedValueOnce(new SessionUnavailableError())
    expect(await f.executor.undo(p.intentId)).toEqual({
      ok: false,
      code: "session_unavailable",
    })
    expect(f.disk.get("new.txt")).toBe(content)
    expect((await f.executor.undo(p.intentId)).ok).toBe(true)
    expect(f.disk.has("new.txt")).toBe(false)
  })

  it("records a restore that timed out after sending as outcome unknown and never retries it", async () => {
    const f = await fixture()
    const p = f.proposal({
      kind: "file.delete",
      args: { root: "docs", path: "a.txt" },
    })
    f.approve(p.intentId)
    await f.executor.execute(p.intentId)
    const implementation = f.helper.getMockImplementation()
    if (!implementation) throw new Error("missing helper")
    f.helper.mockImplementation((request) =>
      request.op === "restore"
        ? Promise.reject(helperFailed(new SessionBridgeOutcomeUnknownError()))
        : implementation(request)
    )
    expect(await f.executor.undo(p.intentId)).toEqual({
      ok: false,
      code: "outcome_unknown",
    })
    expect(await f.executor.undo(p.intentId)).toEqual({
      ok: false,
      code: "outcome_unresolved",
    })
    expect(auditActions(f)).toEqual([
      "undo.started",
      "undo.outcome_unknown",
      "undo.refused.outcome_unresolved",
    ])
  })

  it("an uncertain native failure is not retried or logged verbatim", async () => {
    const f = await fixture()
    f.helper.mockRejectedValue(new Error("private failure payload"))
    const p = f.proposal(automatic[0])
    expect((await f.executor.execute(p.intentId)).ok).toBe(false)
    expect((await f.executor.execute(p.intentId)).ok).toBe(false)
    expect(f.helper).toHaveBeenCalledTimes(1)
    expect(loggedText(f.db)).not.toContain("private failure payload")
  })
  it("refuses to execute a delete that was never approved and to undo one that never ran", async () => {
    const f = await fixture()
    const p = f.proposal({
      kind: "file.delete",
      args: { root: "docs", path: "a.txt" },
    })
    expect((await f.executor.execute(p.intentId)).ok).toBe(false)
    expect((await f.executor.undo(p.intentId)).ok).toBe(false)
    expect(f.helper).not.toHaveBeenCalled()
    expect(f.disk).toEqual(new Map([["a.txt", content]]))
  })

  it("refuses file work while the files connector is unhealthy", async () => {
    const f = await fixture()
    const p = f.proposal(automatic[0])
    f.db.prepare("UPDATE connectors SET health='open' WHERE name='files'").run()
    expect(await f.executor.execute(p.intentId)).toEqual({
      ok: false,
      code: "connector_unavailable",
    })
    expect(f.helper).not.toHaveBeenCalled()
  })

  it("reports a missing source on execute and a missing moved file on Undo without inventing a result", async () => {
    const f = await fixture()
    const missing = f.proposal({
      kind: "file.move",
      args: { root: "docs", path: "absent.txt", toPath: "x/absent.txt" },
    })
    expect(await f.executor.execute(missing.intentId)).toEqual({
      ok: false,
      code: "file_not_found",
    })
    const moved = f.proposal(automatic[2])
    expect((await f.executor.execute(moved.intentId)).ok).toBe(true)
    f.disk.delete("archive/a.txt")
    expect(await f.executor.undo(moved.intentId)).toEqual({
      ok: false,
      code: "file_not_found",
    })
  })

  it("never turns a rename into a path: a separator in the new name is not executed", async () => {
    const f = await fixture()
    const result = propose(f.db, f.policy, {
      intent: {
        kind: "file.rename",
        args: { root: "docs", path: "a.txt", newName: "sub/b.txt" },
      },
      origin: "reactive",
    })
    if (!result.ok) throw new Error(result.code)
    expect((await f.executor.execute(result.intentId)).ok).toBe(false)
    expect(f.disk).toEqual(new Map([["a.txt", content]]))
  })
})
