import { createHash } from "node:crypto"
import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import type { CoreApiError } from "@eido/schemas"
import {
  validateCoreApiUploadList,
  validateCoreApiUploadResult,
} from "@eido/schemas"
import { afterAll, beforeEach, describe, expect, test } from "vitest"
import { openDataDb } from "../ledger/db"
import { ingestBatch } from "../index/ingest"
import { ledgerFixture } from "../ledger/ledger.test-support"
import { createParser } from "../parsers/index"
import type { Parser } from "../parsers/index"
import { textFile } from "../parsers/fixtures.test-support"
import { createProfileStore } from "../profile/store"
import type { ProfileStore } from "../profile/store"
import type { Entity } from "../profile/types"
import { MAX_UPLOAD_BYTES } from "../uploads/uploads"
import { createApiHandler } from "./handler"
import type { ApiHandler } from "./handler"

const CHILD = 60_000
const dirs: string[] = []
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

function newParser(): Parser {
  const dataDir = realpathSync(
    mkdtempSync(join(tmpdir(), "eido-upload-route-"))
  )
  dirs.push(dataDir)
  return createParser({ dataDir })
}

let db: DatabaseSync
let profile: ProfileStore
let property: Entity
let handle: ApiHandler

function handlerFor(store: ProfileStore, data: DatabaseSync): ApiHandler {
  return createApiHandler({
    profile: store,
    allowedHosts: ["core.test"],
    basePath: "/api/core",
    uploads: { db: data, parser: newParser(), entities: store },
  })
}

beforeEach(async () => {
  ;({ db, profile, property } = await ledgerFixture())
  handle = handlerFor(profile, db)
})

type Post = {
  name?: string
  entity?: string
  type?: string
  body?: Uint8Array
  headers?: Record<string, string>
}

function post(options: Post = {}, via: ApiHandler = handle): Promise<Response> {
  const params = new URLSearchParams()
  if (options.name !== undefined) params.set("name", options.name)
  if (options.entity !== undefined) params.set("entity", options.entity)
  return via(
    new Request(`http://core.test/api/core/uploads?${params.toString()}`, {
      method: "POST",
      headers: {
        "content-type": options.type ?? "application/octet-stream",
        ...options.headers,
      },
      body: new Uint8Array(options.body ?? textFile()),
    })
  )
}

const ok = (name = "notes.txt"): Promise<Response> =>
  post({ name, entity: property.id })

async function errorOf(
  response: Response
): Promise<CoreApiError["error"] & { status: number }> {
  const body = (await response.json()) as CoreApiError
  return { status: response.status, ...body.error }
}

async function resultOf(response: Response) {
  const checked = validateCoreApiUploadResult(await response.json())
  if (!checked.ok) throw new Error(checked.errors.join("; "))
  return checked.value
}

async function listed() {
  const response = await handle(
    new Request("http://core.test/api/core/uploads")
  )
  expect(response.status).toBe(200)
  const checked = validateCoreApiUploadList(await response.json())
  if (!checked.ok) throw new Error(checked.errors.join("; "))
  return checked.value.uploads
}

const remove = (sha256: string, method = "POST"): Promise<Response> =>
  handle(
    new Request(`http://core.test/api/core/uploads/${sha256}/remove`, {
      method,
    })
  )

describe("POST /uploads", () => {
  test(
    "indexes a new file with 201, and answers a repeat with 200 and the same document",
    async () => {
      const first = await ok()
      expect(first.status).toBe(201)
      const created = await resultOf(first)
      expect(created).toMatchObject({
        sha256: createHash("sha256").update(textFile()).digest("hex"),
        name: "notes.txt",
        mime: "text/plain",
        state: "indexed",
        document: { source: "upload", entity: { id: property.id } },
      })
      const again = await ok("copy.txt")
      expect(again.status).toBe(200)
      expect(await resultOf(again)).toMatchObject({
        name: "copy.txt",
        state: "indexed",
        document: { sha256: created.sha256 },
      })
    },
    CHILD
  )

  test.each([
    ["multipart/form-data; boundary=x"],
    ["text/plain"],
    ["application/x-www-form-urlencoded"],
  ])("refuses a %s body with 415", async (type) => {
    expect(await errorOf(await post({ name: "a.txt", type }))).toMatchObject({
      status: 415,
      code: "unsupported_media_type",
    })
  })

  test("refuses a format uploads do not take with 415", async () => {
    expect(
      await errorOf(await post({ name: "deck.ppt", entity: property.id }))
    ).toMatchObject({ status: 415, code: "unsupported_format" })
  })

  test.each([[undefined], [""], ["../"]])(
    "refuses name %j with 422 on the name field",
    async (name) => {
      const error = await errorOf(await post({ name, entity: property.id }))
      expect(error).toMatchObject({ status: 422, code: "invalid" })
      expect(error.fields?.map((f) => f.field)).toEqual(["name"])
    }
  )

  test("refuses an unknown entity with 422 on the entity field", async () => {
    const error = await errorOf(await post({ name: "a.txt", entity: "nope" }))
    expect(error).toMatchObject({ status: 422, code: "invalid" })
    expect(error.fields?.map((f) => f.field)).toEqual(["entity"])
  })

  test("asks for an entity when none is given and there is no default", async () => {
    expect(await errorOf(await post({ name: "a.txt" }))).toMatchObject({
      status: 422,
      code: "entity_required",
    })
  })

  test(
    "files under the default entity when none is given",
    async () => {
      await profile.setDefaultEntityId(property.id)
      const response = await post({ name: "a.txt" })
      expect(response.status).toBe(201)
      expect(await resultOf(response)).toMatchObject({
        document: { entity: { id: property.id } },
      })
    },
    CHILD
  )

  test("asks for an entity when the profile has none", async () => {
    const data = openDataDb(":memory:")
    const empty = createProfileStore(data, { audit: () => Promise.resolve() })
    expect(
      await errorOf(await post({ name: "a.txt" }, handlerFor(empty, data)))
    ).toMatchObject({ status: 422, code: "entity_required" })
  })

  test("refuses a declared length over the cap with 413 before reading", async () => {
    const response = await post({
      name: "a.txt",
      entity: property.id,
      headers: { "content-length": String(MAX_UPLOAD_BYTES + 1) },
    })
    expect(await errorOf(response)).toMatchObject({
      status: 413,
      code: "payload_too_large",
    })
    expect(db.prepare("SELECT count(*) AS n FROM uploads").get()).toEqual({
      n: 0,
    })
  })

  test("refuses a body over the cap with 413 when no length is declared", async () => {
    const response = await post({
      name: "a.txt",
      entity: property.id,
      body: new Uint8Array(MAX_UPLOAD_BYTES + 1),
    })
    expect(await errorOf(response)).toMatchObject({
      status: 413,
      code: "payload_too_large",
    })
  })

  test("refuses an empty file with 422 on the body field", async () => {
    const error = await errorOf(
      await post({ name: "a.txt", entity: property.id, body: new Uint8Array() })
    )
    expect(error).toMatchObject({ status: 422, code: "invalid" })
    expect(error.fields?.map((f) => f.field)).toEqual(["body"])
  })

  test(
    "files a repeat of a document indexed without an entity under the upload's entity",
    async () => {
      const bytes = new TextEncoder().encode("Lorem unassigned\n")
      const sha256 = createHash("sha256").update(bytes).digest("hex")
      // A row stored before the ledger migration added the entity trigger has no entity.
      db.exec("DROP TRIGGER documents_entity_on_insert")
      ingestBatch(db, {
        connector: "gmail",
        stream: "inbox",
        nextCursor: "1",
        documents: [
          {
            sha256,
            source: "gmail",
            sourceRef: "m1",
            mime: "text/plain",
            body: "Lorem unassigned",
          },
        ],
      })
      const response = await post({
        name: "a.txt",
        entity: property.id,
        body: bytes,
      })
      expect(response.status).toBe(200)
      expect(await resultOf(response)).toMatchObject({
        name: "a.txt",
        state: "indexed",
        document: { sha256, source: "gmail", entity: { id: property.id } },
      })
      expect(
        db.prepare("SELECT status FROM uploads WHERE sha256 = ?").all(sha256)
      ).toEqual([{ status: "duplicate" }])
    },
    CHILD
  )

  test("allows only GET and POST", async () => {
    const response = await handle(
      new Request("http://core.test/api/core/uploads", { method: "PUT" })
    )
    expect(response.status).toBe(405)
    expect(response.headers.get("allow")).toBe("GET, POST")
  })
})

describe("GET /uploads and POST /uploads/:sha256/remove", () => {
  test(
    "lists an upload, hides it on remove with 204, and 404s an unknown hash",
    async () => {
      const created = await resultOf(await ok())
      expect((await listed()).map((u) => u.sha256)).toEqual([created.sha256])

      const removed = await remove(created.sha256)
      expect(removed.status).toBe(204)
      expect(removed.headers.get("cache-control")).toBe("no-store")
      expect(await listed()).toEqual([])

      expect(await errorOf(await remove("d".repeat(64)))).toMatchObject({
        status: 404,
        code: "not_found",
      })
    },
    CHILD
  )

  test("allows only POST on remove", async () => {
    const response = await remove("d".repeat(64), "GET")
    expect(response.status).toBe(405)
    expect(response.headers.get("allow")).toBe("POST")
  })

  test("is not served when core has no parser", async () => {
    const plain = createApiHandler({
      profile,
      allowedHosts: ["core.test"],
      basePath: "/api/core",
    })
    const response = await plain(
      new Request("http://core.test/api/core/uploads")
    )
    expect(response.status).toBe(404)
  })
})
