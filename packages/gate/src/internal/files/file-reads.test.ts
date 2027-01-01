import { afterEach, describe, expect, it, vi } from "vitest"
import type { DatabaseSync } from "node:sqlite"
import type {
  GateFileHelperResponse,
  GateFileRoots,
  GateLocalFileRequest,
} from "@eido/schemas"
import { openControlDb } from "../control-db"
import { verifyChain } from "../audit"
import { getConnectorHealth } from "../connector-health"
import { SessionUnavailableError } from "../session-bridge/client"
import { createSeen } from "../health/seen"
import { auditRows, loggedText, setup, signedFileRoots } from "../test-fixtures"
import type { GateRequest } from "../http"
import { FILES_CONNECTOR, createFileReads, fileReadRoute } from "./file-reads"
import type { FileHelper } from "./file-helper"

const ROOT = {
  path: "/synthetic/private-directory",
  dev: "1",
  ino: "10",
  trashDir: ".eido-trash",
}
const ROOTS: GateFileRoots = { roots: [{ id: "docs", root: ROOT }] }
const READ: GateLocalFileRequest = {
  op: "read",
  root: "docs",
  path: "private-filename.txt",
  maxBytes: 100,
}
const databases: DatabaseSync[] = []
afterEach(() => {
  for (const db of databases.splice(0)) db.close()
})
async function fixture(signed = true) {
  const db = openControlDb(":memory:")
  databases.push(db)
  if (signed) await signedFileRoots(db, ROOTS)
  const helper = vi.fn<FileHelper>().mockResolvedValue({
    ok: true,
    op: "read",
    contentBase64: Buffer.from("private-body-marker").toString("base64"),
  })
  const seen = createSeen().folders
  const files = createFileReads(db, helper, { folders: seen })
  return { db, helper, files, seen }
}
function request(body: unknown = READ): GateRequest {
  return {
    method: "POST",
    path: "/files",
    query: new URLSearchParams(),
    headers: {},
    body: () => Promise.resolve({ ok: true, text: JSON.stringify(body) }),
  }
}

describe("gate local file reads", () => {
  it("binds reads and lists to the signed identity, auditing hashes without file names or bytes", async () => {
    const f = await fixture()
    expect(f.files.roots()).toEqual(ROOTS)
    expect((await f.files.perform(READ)).ok).toBe(true)
    expect(f.helper.mock.calls).toEqual([
      [{ op: "read", root: ROOT, path: "private-filename.txt", maxBytes: 100 }],
    ])
    f.helper.mockResolvedValue({
      ok: true,
      op: "list",
      entries: [{ name: "note.txt", kind: "file" }],
      truncated: false,
    })
    await f.files.perform({ op: "list", root: "docs", path: "" })
    expect(f.helper.mock.lastCall).toEqual([
      { op: "list", root: ROOT, path: "" },
    ])
    expect(auditRows(f.db).map(({ action }) => action)).toEqual([
      "files.roots.changed",
      "files.read",
      "files.list",
    ])
    expect(verifyChain(f.db).ok).toBe(true)
    const logs = loggedText(f.db)
    for (const secret of [
      ROOT.path,
      "private-filename.txt",
      "private-body-marker",
      Buffer.from("private-body-marker").toString("base64"),
    ])
      expect(logs).not.toContain(secret)
  })

  it("records a read that did not work as one, with its code and no path", async () => {
    const f = await fixture()
    f.helper.mockResolvedValue({
      ok: false,
      code: "not_found",
      message: "gone",
    })
    await f.files.perform(READ)
    expect(auditRows(f.db).at(-1)?.action).toBe("files.read.failed.not_found")
    expect(loggedText(f.db)).not.toContain(READ.path)
  })

  it("never calls the helper for unknown or tampered root authority", async () => {
    const f = await fixture()
    expect(await f.files.perform({ ...READ, root: "unknown" })).toMatchObject({
      ok: false,
      code: "invalid_path",
    })
    f.db
      .prepare(
        "UPDATE approved_file_roots SET payload_hash=? WHERE singleton=1"
      )
      .run("0".repeat(64))
    expect(f.files.roots()).toEqual({ roots: [] })
    expect(await f.files.perform(READ)).toMatchObject({
      ok: false,
      code: "invalid_path",
    })
    expect(f.helper).not.toHaveBeenCalled()
  })

  it("refuses read authority when no roots were signed", async () => {
    const f = await fixture(false)
    expect(f.files.roots()).toEqual({ roots: [] })
    expect(await fileReadRoute(request(), f.files)).toEqual({
      status: 403,
      body: { code: "forbidden", message: "file path is not allowed" },
    })
    expect(f.helper).not.toHaveBeenCalled()
  })

  it("serves only the read routes and fails closed without a configured helper", async () => {
    const f = await fixture()
    expect(
      await fileReadRoute(
        { ...request(), method: "GET", path: "/file-roots" },
        f.files
      )
    ).toEqual({ status: 200, body: ROOTS })
    expect(await fileReadRoute(request())).toEqual({
      status: 503,
      body: { code: "unavailable", message: "file helper is not configured" },
    })
    expect(
      await fileReadRoute({ ...request(), path: "/files/delete" }, f.files)
    ).toBeUndefined()
    expect(
      await fileReadRoute({ ...request(), method: "GET" }, f.files)
    ).toBeUndefined()
  })

  it.each([
    null,
    [],
    {},
    { ...READ, maxBytes: 8388609 },
    { ...READ, maxBytes: 0 },
    { ...READ, extra: "private-marker" },
    { op: "create", root: "docs", path: "file.txt", content: "body" },
  ])("rejects invalid read payload %j before native dispatch", async (body) => {
    const f = await fixture()
    expect(await fileReadRoute(request(body), f.files)).toEqual({
      status: 400,
      body: { code: "invalid_request", message: "invalid file read request" },
    })
    expect(f.helper).not.toHaveBeenCalled()
  })

  it("bounds and validates request JSON without reflecting it", async () => {
    const f = await fixture()
    expect(
      await fileReadRoute(
        { ...request(), body: () => Promise.resolve({ ok: false }) },
        f.files
      )
    ).toEqual({
      status: 413,
      body: {
        code: "invalid_request",
        message: "file read request is too large",
      },
    })
    expect(
      await fileReadRoute(
        {
          ...request(),
          body: () => Promise.resolve({ ok: true, text: "private-marker{" }),
        },
        f.files
      )
    ).toEqual({
      status: 400,
      body: { code: "invalid_request", message: "invalid file read request" },
    })
    expect(f.helper).not.toHaveBeenCalled()
  })

  it.each([
    ["invalid_path", 403, "forbidden", "file path is not allowed"],
    ["symlink", 403, "forbidden", "file path is not allowed"],
    ["root_changed", 403, "forbidden", "file path is not allowed"],
    ["not_found", 404, "not_found", "file was not found"],
    ["io", 503, "unavailable", "file read could not be completed"],
  ] as const)(
    "maps helper refusal %s into a bounded API response",
    async (code, status, apiCode, message) => {
      const f = await fixture()
      f.helper.mockResolvedValue({
        ok: false,
        code,
        message: "private-native-marker",
      })
      expect(await fileReadRoute(request(), f.files)).toEqual({
        status,
        body: { code: apiCode, message },
      })
    }
  )

  it("sanitizes native exceptions and returns the validated successful response", async () => {
    const f = await fixture()
    f.helper.mockRejectedValueOnce(new Error("private-native-marker"))
    expect(await fileReadRoute(request(), f.files)).toEqual({
      status: 503,
      body: {
        code: "unavailable",
        message: "file read could not be completed",
      },
    })
    const response: GateFileHelperResponse = {
      ok: true,
      op: "read",
      contentBase64: "eA==",
    }
    f.helper.mockResolvedValue(response)
    expect(await fileReadRoute(request(), f.files)).toEqual({
      status: 200,
      body: response,
    })
  })
})

describe("files connector session state (#828)", () => {
  it("keeps how a folder's last read went, and not how one file's did", async () => {
    const f = await fixture()
    const LIST: GateLocalFileRequest = { op: "list", root: "docs", path: "" }
    const refuse = (code: "not_found" | "root_changed" | "io") =>
      f.helper.mockResolvedValue({ ok: false, code, message: "no" })
    await f.files.perform(READ)
    expect(f.seen.get("docs")).toBe("ok")
    refuse("io")
    await f.files.perform(READ)
    expect(f.seen.get("docs")).toBe("ok")
    await f.files.perform(LIST)
    expect(f.seen.get("docs")).toBe("refused")
    refuse("not_found")
    await f.files.perform(LIST)
    expect(f.seen.get("docs")).toBe("moved")
    f.seen.clear()
    refuse("root_changed")
    await f.files.perform(READ)
    expect(f.seen.get("docs")).toBe("moved")
    f.helper.mockRejectedValue(new SessionUnavailableError())
    await f.files.perform(READ).catch(() => undefined)
    expect(f.seen.get("docs")).toBe("no_answer")
  })

  it("reports files unavailable while the session bridge is down, without counting a failure, and clears it on the next answer", async () => {
    const s = setup()
    databases.push(s.db)
    await signedFileRoots(s.db, ROOTS)
    const helper = vi
      .fn<FileHelper>()
      .mockRejectedValueOnce(new SessionUnavailableError())
      .mockResolvedValue({ ok: false, code: "not_found", message: "gone" })
    const files = createFileReads(s.db, helper)
    const filesHealth = () =>
      getConnectorHealth(s.db).find((c) => c.name === FILES_CONNECTOR)

    expect(await fileReadRoute(request(), files)).toMatchObject({
      status: 503,
      body: { code: "unavailable" },
    })
    expect(filesHealth()).toEqual({
      name: FILES_CONNECTOR,
      health: "healthy",
      consecutiveFailures: 0,
      unavailable: "session_unavailable",
    })

    expect((await fileReadRoute(request(), files))?.status).toBe(404)
    expect(filesHealth()).toEqual({
      name: FILES_CONNECTOR,
      health: "healthy",
      consecutiveFailures: 0,
    })
  })

  it("leaves another error on the files connector in place when the helper answers", async () => {
    const s = setup()
    databases.push(s.db)
    await signedFileRoots(s.db, ROOTS)
    s.db
      .prepare("UPDATE connectors SET last_error = 'timeout' WHERE name = ?")
      .run(FILES_CONNECTOR)
    const helper = vi
      .fn<FileHelper>()
      .mockResolvedValue({ ok: false, code: "not_found", message: "gone" })
    await createFileReads(s.db, helper).perform(READ)
    expect(
      getConnectorHealth(s.db).find((c) => c.name === FILES_CONNECTOR)
    ).toMatchObject({ lastError: "timeout" })
  })
})
