import { createHash } from "node:crypto"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { GateFileHelperRequest, Intent } from "@eido/schemas"
import { issueNonce, verifyApproval } from "../approvals"
import { append } from "../audit"
import { canonicalize, payloadHash } from "../canonical"
import { createExecutor } from "../executor"
import { propose } from "../intents"
import { call, projection, signIn, undoHandler } from "../phone-undo-harness"
import {
  assertion,
  auditRows,
  deviceChallenge,
  FILE_OPS,
  loggedText,
  manifest,
  setup,
  signedFileRoots,
  testAuthenticator,
  WEBAUTHN,
} from "../test-fixtures"
import type { Setup } from "../test-fixtures"
import type { FileHelper } from "./file-helper"
import { approvedFileRoot } from "./file-roots"
import { listDisk } from "./disk-listing-double"

// Issue #416, file half: the phone Undo route over the real executor and file operations, against
// an in-memory disk double behind the native helper interface. Expected disks are hand-written;
// names and bytes are synthetic.

const ROOT = {
  path: "/synthetic/docs",
  dev: "1",
  ino: "2",
  trashDir: ".eido-trash",
}
const BYTES = "private-bytes-5e19"
const SOURCE = "private-source-name-a1.txt"
const RENAMED = "private-renamed-name-b2.txt"
const MOVED = "private-folder-c3/private-source-name-a1.txt"
const CREATED = "private-created-name-d4.txt"
// SHA-256 of BYTES, from `printf private-bytes-5e19 | shasum -a 256`.
const SHA256_OF_BYTES =
  "c39e88101bd7121d99f81828bfc73127f9dee2e94494438d7ed0baeebd4b17aa"
const PRIVATE_TEXT = [BYTES, SOURCE, RENAMED, MOVED, CREATED, ROOT.path]

let s: Setup | undefined
afterEach(() => {
  s?.cleanup()
  s = undefined
})

async function world() {
  s = setup([manifest("files", FILE_OPS)])
  const fixture = s
  await signedFileRoots(fixture.db, { roots: [{ id: "docs", root: ROOT }] })
  const disk = new Map<string, string>([[SOURCE, BYTES]])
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
      return Promise.resolve({ ok: true, op: "create" })
    }
    if (request.op === "read") {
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
    }
    if (request.op === "list")
      return Promise.resolve(listDisk(disk, ROOT.trashDir, request.path))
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
    // The real helper compares the bytes with the expected digest in the call that moves the file.
    if (
      request.op === "trash" &&
      request.contentSha256 !== undefined &&
      createHash("sha256").update(bytes, "utf8").digest("hex") !==
        request.contentSha256
    )
      return Promise.resolve({
        ok: false,
        code: "content_changed",
        message: "content changed",
      })
    disk.set(to, bytes)
    disk.delete(from)
    return Promise.resolve({ ok: true, op: request.op })
  })
  const executor = createExecutor(
    fixture.db,
    [],
    () => Promise.reject(new Error("network forbidden")),
    helper
  )
  const handler = undoHandler(fixture, (id) => executor.undo(id))
  const cookie = await signIn(fixture, handler)

  function proposal(intent: Intent) {
    const proposed = propose(fixture.db, fixture.policy, {
      intent,
      origin: "reactive",
    })
    if (!proposed.ok) throw new Error(proposed.code)
    return proposed
  }
  async function execute(intent: Intent): Promise<string> {
    const proposed = proposal(intent)
    if (proposed.tier === "approval") {
      const auth = testAuthenticator()
      fixture.db
        .prepare(
          "INSERT INTO credentials(credential_id,public_key,sign_count,created_at) VALUES (?,?,0,?)"
        )
        .run(auth.credentialId, auth.publicKey, new Date().toISOString())
      const prepared = issueNonce(fixture.db, proposed.intentId)
      if (!prepared.ok) throw new Error("prepare failed")
      const approved = verifyApproval(fixture.db, WEBAUTHN, {
        intentId: proposed.intentId,
        nonce: prepared.nonce,
        assertion: assertion(
          auth,
          deviceChallenge(
            prepared.payloadHash,
            proposed.intentId,
            prepared.nonce
          )
        ),
      })
      if (!approved.ok) throw new Error("approval failed")
    }
    expect((await executor.execute(proposed.intentId)).ok).toBe(true)
    return proposed.intentId
  }
  /**
   * Records `intent` as executed with `inverse` as its stored Undo, bound to its own audit row the
   * way the executor binds one, without running it: the stand-in for a writer that recorded the
   * wrong inverse. Only the executor's own guard stands between this record and the disk.
   */
  function recordExecuted(
    intent: Intent,
    inverse: (
      root: NonNullable<ReturnType<typeof approvedFileRoot>>
    ) => GateFileHelperRequest
  ): string {
    const proposed = proposal(intent)
    const root = approvedFileRoot(fixture.db, "docs")
    if (root === undefined) throw new Error("root not approved")
    const stored = inverse(root)
    const result = { root }
    const { seq } = append(fixture.db, {
      actor: "executor",
      action: "execute",
      target: proposed.intentId,
      detailHash: payloadHash({ upstream_ref: null, result, inverse: stored }),
    })
    fixture.db
      .prepare(
        "INSERT INTO executions(intent_id,upstream_ref,result,inverse_op,audit_seq) VALUES (?,NULL,?,?,?)"
      )
      .run(proposed.intentId, canonicalize(result), canonicalize(stored), seq)
    fixture.db
      .prepare("UPDATE intents SET state='executed' WHERE id=?")
      .run(proposed.intentId)
    return proposed.intentId
  }
  const actions = () => auditRows(fixture.db).map((row) => row.action)
  /** The disk with the trash folder's entries listed under one stable name per entry. */
  const snapshot = () =>
    [...disk]
      .map(([path, bytes]) =>
        path.startsWith(`${ROOT.trashDir}/`)
          ? ([`${ROOT.trashDir}/<trashed>`, bytes] as const)
          : ([path, bytes] as const)
      )
      .sort(([a], [b]) => a.localeCompare(b))
  return {
    ...fixture,
    disk,
    helper,
    handler,
    cookie,
    execute,
    recordExecuted,
    actions,
    snapshot,
  }
}

/** What the route returns, Activity says and the audit chain gains when `id` is undone twice. */
async function undoTwice(
  f: Awaited<ReturnType<typeof world>>,
  id: string,
  ops: readonly string[]
) {
  expect((await projection(f.handler, f.cookie, id))?.undo).toBe("available")
  const before = f.actions()
  const callsBefore = f.helper.mock.calls.length
  const first = await call(f.handler, `/executions/${id}/undo`, f.cookie)
  expect(first.status).toBe(200)
  expect(first.body).toEqual({ id, undone: true })
  // The attempt marker written before the helper runs, then the one audited result.
  expect(f.actions().slice(before.length)).toEqual(["undo.started", "undo"])
  expect(helperOps(f).slice(callsBefore)).toEqual(ops)
  expect((await projection(f.handler, f.cookie, id))?.undo).toBe("done")
  const rows = auditRows(f.db).filter((row) => row.action === "undo")
  expect(rows).toHaveLength(1)
  expect(rows[0]).toMatchObject({ actor: "executor", target: id })
  const activity = JSON.stringify(
    (await call(f.handler, "/audit", f.cookie, "GET")).body
  )
  for (const text of PRIVATE_TEXT) {
    expect(loggedText(f.db)).not.toContain(text)
    expect(activity).not.toContain(text)
  }
  const rowCount = auditRows(f.db).length
  expect(
    (await call(f.handler, `/executions/${id}/undo`, f.cookie)).status
  ).toBe(409)
  expect(auditRows(f.db)).toHaveLength(rowCount)
  expect(f.helper).toHaveBeenCalledTimes(callsBefore + ops.length)
}

/** The helper verbs called so far, in order. */
function helperOps(f: Awaited<ReturnType<typeof world>>): string[] {
  return f.helper.mock.calls.map(([request]) => request.op)
}

describe("phone Undo through the real executor and file operations", () => {
  it("undoes a create by moving the new file to the trash once", async () => {
    const f = await world()
    const id = await f.execute({
      kind: "file.create",
      args: { root: "docs", path: CREATED, content: BYTES },
    })
    expect(f.snapshot()).toEqual([
      [CREATED, BYTES],
      [SOURCE, BYTES],
    ])
    // One trash call, no read: it carries the SHA-256 of the created bytes, written out by hand.
    await undoTwice(f, id, ["trash"])
    expect(f.helper.mock.calls.at(-1)?.[0]).toMatchObject({
      op: "trash",
      path: CREATED,
      contentSha256: SHA256_OF_BYTES,
    })
    expect(f.snapshot()).toEqual([
      [`${ROOT.trashDir}/<trashed>`, BYTES],
      [SOURCE, BYTES],
    ])
  })

  it("undoes a rename by moving the file back once", async () => {
    const f = await world()
    const id = await f.execute({
      kind: "file.rename",
      args: { root: "docs", path: SOURCE, newName: RENAMED },
    })
    expect(f.snapshot()).toEqual([[RENAMED, BYTES]])
    await undoTwice(f, id, ["list", "move"])
    expect(f.snapshot()).toEqual([[SOURCE, BYTES]])
  })

  it("undoes a move by moving the file back once", async () => {
    const f = await world()
    const id = await f.execute({
      kind: "file.move",
      args: { root: "docs", path: SOURCE, toPath: MOVED },
    })
    expect(f.snapshot()).toEqual([[MOVED, BYTES]])
    await undoTwice(f, id, ["list", "move"])
    expect(f.snapshot()).toEqual([[SOURCE, BYTES]])
  })

  it.each([
    {
      label: "create",
      intent: {
        kind: "file.create",
        args: { root: "docs", path: CREATED, content: BYTES },
      },
      mutating: "trash",
    },
    {
      label: "rename",
      intent: {
        kind: "file.rename",
        args: { root: "docs", path: SOURCE, newName: RENAMED },
      },
      mutating: "move",
    },
    {
      label: "move",
      intent: {
        kind: "file.move",
        args: { root: "docs", path: SOURCE, toPath: MOVED },
      },
      mutating: "move",
    },
  ] as const satisfies readonly {
    label: string
    intent: Intent
    mutating: string
  }[])(
    "runs the inverse of a $label once when two Undo requests arrive together",
    async ({ intent, mutating }) => {
      const f = await world()
      const id = await f.execute(intent)
      const callsBefore = f.helper.mock.calls.length
      const apply = f.helper.getMockImplementation()
      if (apply === undefined) throw new Error("helper double missing")
      // Hold the first mutating call open so the second request arrives while it is in flight.
      let entered: (() => void) | undefined
      const started = new Promise<void>((resolve) => {
        entered = resolve
      })
      let release: (() => void) | undefined
      const held = new Promise<void>((resolve) => {
        release = resolve
      })
      f.helper.mockImplementation(async (request, ...rest) => {
        if (request.op === mutating) {
          entered?.()
          await held
        }
        return apply(request, ...rest)
      })
      const first = call(f.handler, `/executions/${id}/undo`, f.cookie)
      await started
      const second = await call(f.handler, `/executions/${id}/undo`, f.cookie)
      release?.()
      const responses = [await first, second]
      expect(responses.map((response) => response.status).sort()).toEqual([
        200, 409,
      ])
      expect(
        helperOps(f)
          .slice(callsBefore)
          .filter((op) => op === mutating)
      ).toEqual([mutating])
      expect(
        auditRows(f.db).filter((row) => row.action === "undo")
      ).toHaveLength(1)
      expect((await projection(f.handler, f.cookie, id))?.undo).toBe("done")
    }
  )

  it("undoes a signed delete by restoring the trashed file once", async () => {
    const f = await world()
    const id = await f.execute({
      kind: "file.delete",
      args: { root: "docs", path: SOURCE },
    })
    expect(f.snapshot()).toEqual([[`${ROOT.trashDir}/<trashed>`, BYTES]])
    await undoTwice(f, id, ["list", "restore"])
    expect(f.snapshot()).toEqual([[SOURCE, BYTES]])
  })

  it("refuses a restore that would replace a file and leaves both copies", async () => {
    const f = await world()
    const id = await f.execute({
      kind: "file.delete",
      args: { root: "docs", path: SOURCE },
    })
    f.disk.set(SOURCE, "private-replacement-8a77")
    const response = await call(f.handler, `/executions/${id}/undo`, f.cookie)
    expect(response.status).toBe(409)
    expect(f.snapshot()).toEqual([
      [`${ROOT.trashDir}/<trashed>`, BYTES],
      [SOURCE, "private-replacement-8a77"],
    ])
    expect(auditRows(f.db).filter((row) => row.action === "undo")).toEqual([])
  })

  it("refuses to trash a created file whose bytes changed, and Undo works once they are back", async () => {
    const f = await world()
    const id = await f.execute({
      kind: "file.create",
      args: { root: "docs", path: CREATED, content: BYTES },
    })
    f.disk.set(CREATED, "private-owner-edit-6c02")
    const before = f.actions().length
    const response = await call(f.handler, `/executions/${id}/undo`, f.cookie)
    expect(response.status).toBe(409)
    // The helper's check refused it with nothing moved, and the claim was released.
    expect(f.actions().slice(before)).toEqual([
      "undo.started",
      "undo.refused.unsafe_inverse",
    ])
    expect(helperOps(f).slice(-1)).toEqual(["trash"])
    expect(f.snapshot()).toEqual([
      [CREATED, "private-owner-edit-6c02"],
      [SOURCE, BYTES],
    ])
    expect((await projection(f.handler, f.cookie, id))?.undo).toBe("available")
    f.disk.set(CREATED, BYTES)
    await undoTwice(f, id, ["trash"])
    expect(f.snapshot()).toEqual([
      [`${ROOT.trashDir}/<trashed>`, BYTES],
      [SOURCE, BYTES],
    ])
  })

  it.each([
    ["grew", `${BYTES}-appended`],
    ["is empty", ""],
  ])("refuses to trash a created file that %s", async (_label, replaced) => {
    const f = await world()
    const id = await f.execute({
      kind: "file.create",
      args: { root: "docs", path: CREATED, content: BYTES },
    })
    f.disk.set(CREATED, replaced)
    const response = await call(f.handler, `/executions/${id}/undo`, f.cookie)
    expect(response.status).toBe(409)
    expect(f.actions().at(-1)).toBe("undo.refused.unsafe_inverse")
    expect(f.disk.get(CREATED)).toBe(replaced)
    expect((await projection(f.handler, f.cookie, id))?.undo).toBe("available")
  })

  it("refuses to trash a created file that is gone, and moves nothing", async () => {
    const f = await world()
    const id = await f.execute({
      kind: "file.create",
      args: { root: "docs", path: CREATED, content: BYTES },
    })
    f.disk.delete(CREATED)
    const response = await call(f.handler, `/executions/${id}/undo`, f.cookie)
    expect(response.status).toBe(409)
    expect(f.actions().at(-1)).toBe("undo.refused.unsafe_inverse")
    expect(f.snapshot()).toEqual([[SOURCE, BYTES]])
  })

  it("refuses a create's stored trash that names another file", async () => {
    const f = await world()
    const id = f.recordExecuted(
      {
        kind: "file.create",
        args: { root: "docs", path: CREATED, content: BYTES },
      },
      (root) => ({
        op: "trash",
        root,
        path: SOURCE,
        trashName: "0b6c51c6-3f3e-4b7e-9d1a-5f0c2b7a8e41",
      })
    )
    expect((await projection(f.handler, f.cookie, id))?.undo).toBe("none")
    const response = await call(f.handler, `/executions/${id}/undo`, f.cookie)
    expect(response.status).toBe(409)
    expect(f.actions().at(-1)).toBe("undo.refused.unsafe_inverse")
    expect(f.helper).not.toHaveBeenCalled()
    expect(f.snapshot()).toEqual([[SOURCE, BYTES]])
  })

  it("refuses a create's stored trash that has no content hash, as one recorded before the hash existed", async () => {
    const f = await world()
    const id = f.recordExecuted(
      {
        kind: "file.create",
        args: { root: "docs", path: CREATED, content: BYTES },
      },
      (root) => ({
        op: "trash",
        root,
        path: CREATED,
        trashName: "0b6c51c6-3f3e-4b7e-9d1a-5f0c2b7a8e41",
      })
    )
    expect((await projection(f.handler, f.cookie, id))?.undo).toBe("none")
    const response = await call(f.handler, `/executions/${id}/undo`, f.cookie)
    expect(response.status).toBe(409)
    expect(f.actions().at(-1)).toBe("undo.refused.unsafe_inverse")
    expect(f.helper).not.toHaveBeenCalled()
  })

  it.each([
    {
      kind: "file.rename",
      args: { root: "docs", path: SOURCE, newName: RENAMED },
    },
    { kind: "file.move", args: { root: "docs", path: SOURCE, toPath: MOVED } },
  ] as const satisfies readonly Intent[])(
    "refuses a stored trash as the Undo of $kind",
    async (intent) => {
      const f = await world()
      const id = f.recordExecuted(intent, (root) => ({
        op: "trash",
        root,
        path: SOURCE,
        trashName: "0b6c51c6-3f3e-4b7e-9d1a-5f0c2b7a8e41",
      }))
      expect((await projection(f.handler, f.cookie, id))?.undo).toBe("none")
      const response = await call(f.handler, `/executions/${id}/undo`, f.cookie)
      expect(response.status).toBe(409)
      expect(f.actions().at(-1)).toBe("undo.refused.unsafe_inverse")
      expect(f.helper).not.toHaveBeenCalled()
      expect(f.snapshot()).toEqual([[SOURCE, BYTES]])
    }
  )
})
