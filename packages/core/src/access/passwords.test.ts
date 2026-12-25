import type { DatabaseSync } from "node:sqlite"
import { validatePasswordNotice } from "@eido/schemas"
import type { PasswordNotice } from "@eido/schemas"
import { beforeEach, describe, expect, it } from "vitest"
import { createApiHandler } from "../api/handler"
import { syncTexts, text } from "../connectors/messages/messages.test-support"
import { mail, sha } from "../context/context.test-support"
import type { MailSpec } from "../context/context.test-support"
import { ingestBatch } from "../index/ingest"
import { MIGRATIONS } from "../index/schema"
import { addDocs, ledgerFixture } from "../ledger/ledger.test-support"
import type { LedgerFixture } from "../ledger/ledger.test-support"
import { cachedText } from "./access.test-support"
import { findPasswords } from "./passwords"

const never = new AbortController().signal
const SECRET = "Maple7Lantern"
let fixture: LedgerFixture
let db: DatabaseSync
let entityId: string

beforeEach(async () => {
  fixture = await ledgerFixture()
  db = fixture.db
  entityId = fixture.property.id
})

const letters = (...specs: (Partial<MailSpec> & { id: string })[]): void => {
  addDocs(
    db,
    specs.map((spec) => ({
      ...mail({
        date: "2030-01-05T08:00:00.000Z",
        subject: `Note ${spec.id}`,
        body: `The wifi password is ${SECRET}.`,
        ...spec,
      }),
      entityId,
    }))
  )
}

function storeNote(body: string): string {
  const sha256 = sha(body)
  ingestBatch(db, {
    connector: "files",
    stream: "notes",
    documents: [
      {
        sha256,
        source: "files",
        sourceRef: "notes/wifi.md",
        mime: "text/markdown",
        entityId,
        title: "wifi.md",
        body,
      },
    ],
    heads: [{ source: "files", sourceRef: "notes/wifi.md", sha256 }],
    nextCursor: body,
  })
  return sha256
}

async function call(answer?: "seen" | "off" | "on"): Promise<PasswordNotice> {
  const handler = createApiHandler({
    profile: fixture.profile,
    allowedHosts: ["core.test"],
    documents: { db },
  })
  const response = await handler(
    new Request("http://core.test/password-notice", {
      ...(answer === undefined
        ? {}
        : {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ answer }),
          }),
    })
  )
  expect(response.status).toBe(200)
  const checked = validatePasswordNotice(await response.json())
  if (!checked.ok) throw new Error(checked.errors.join("; "))
  return checked.value
}

describe("the password notice", () => {
  it("names the items someone wrote a password in, and no others", async () => {
    letters(
      { id: "a" },
      { id: "b", body: "Your password was changed." },
      { id: "c", body: "Your sign-in code is 482913." }
    )
    await syncTexts(db, entityId, [
      text("t1", "2030-01-06T09:00:00.000Z", `gate passcode: ${SECRET}`),
    ])
    expect(await findPasswords(db, never)).toBe(2)
    const notice = await call()
    expect(notice).toMatchObject({
      off: false,
      count: 2,
      items: [
        { source: "messages", occurredAt: "2030-01-06T09:00:00.000Z" },
        { documentId: sha("a"), source: "gmail", title: "Note a" },
      ],
    })
    // A second look at the same mail finds nothing new.
    expect(await findPasswords(db, never)).toBe(0)
  })

  it("invariant: keeps and gives only which item it was, never the password", async () => {
    letters({ id: "a", subject: `Password: ${SECRET}` })
    await findPasswords(db, never)
    expect(JSON.stringify(await call())).not.toContain(SECRET)
    expect(cachedText(db)).not.toContain(SECRET)
    expect(
      Object.keys(db.prepare("SELECT * FROM password_finds").get() ?? {})
    ).toEqual(["document_id", "found_at", "seen_at"])
  })

  it("lists five at most and counts them all", async () => {
    letters(...Array.from({ length: 7 }, (_, i) => ({ id: `m${String(i)}` })))
    await findPasswords(db, never)
    const notice = await call()
    expect([notice.count, notice.items.length]).toEqual([7, 5])
  })

  it("raises only what is new once the last ones were put away", async () => {
    letters({ id: "a" })
    await findPasswords(db, never)
    expect(await call("seen")).toEqual({ off: false, count: 0, items: [] })
    letters({ id: "b" })
    await findPasswords(db, never)
    expect((await call()).items.map(({ documentId }) => documentId)).toEqual([
      sha("b"),
    ])
  })

  it("looks for none while it is off, and starts afresh when turned on", async () => {
    letters({ id: "a" })
    await findPasswords(db, never)
    expect(await call("off")).toEqual({ off: true, count: 0, items: [] })
    letters({ id: "b" })
    expect(await findPasswords(db, never)).toBe(0)
    expect(await call("on")).toEqual({ off: false, count: 0, items: [] })
    letters({ id: "c" })
    await findPasswords(db, never)
    expect((await call()).count).toBe(1)
  })

  it("forgets a note that lost its password while reminders were off", async () => {
    storeNote(`password: ${SECRET}`)
    await findPasswords(db, never)
    db.prepare("UPDATE password_notice SET off_at = ? WHERE id = 1").run("x")
    storeNote("moved to the password manager")
    await findPasswords(db, never)
    expect((await call("on")).count).toBe(0)
  })

  it("follows a note through its edits: not raised twice, and gone with the password", async () => {
    storeNote(`password: ${SECRET}`)
    await findPasswords(db, never)
    const second = storeNote(`wifi password: ${SECRET}`)
    await findPasswords(db, never)
    expect(await call()).toMatchObject({
      count: 1,
      items: [{ documentId: second }],
    })
    storeNote("moved to the password manager")
    await findPasswords(db, never)
    expect((await call()).count).toBe(0)
  })

  it("forgets a text that was unsent", async () => {
    await syncTexts(db, entityId, [
      text("t1", "2030-01-06T09:00:00.000Z", `password: ${SECRET}`),
    ])
    await findPasswords(db, never)
    await syncTexts(db, entityId, [
      text("t1", "2030-01-06T09:00:00.000Z", { kind: "unsent" }),
    ])
    expect((await call()).count).toBe(0)
  })

  it("says nothing of a file that is not something the owner wrote down", async () => {
    addDocs(db, [
      {
        sha256: sha("bill"),
        source: "drive",
        sourceRef: "f1",
        mime: "application/pdf",
        entityId,
        body: `The password is ${SECRET}`,
      },
    ])
    expect(await findPasswords(db, never)).toBe(0)
  })

  it("starts at what is stored when it first runs, so old mail raises nothing", () => {
    letters({ id: "a" })
    // The last migration again, on a file that already holds mail.
    for (const table of [
      "password_notice",
      "password_finds",
      "access_topics",
      "access_summaries",
      "access_sources",
      "access_items",
      "mail_sent",
      "mail_checks",
    ])
      db.exec(`DROP TABLE ${table}`)
    db.exec("DROP TRIGGER transactions_drop_access")
    db.exec(MIGRATIONS.at(-1) ?? "")
    return expect(findPasswords(db, never)).resolves.toBe(0)
  })

  it("stops between reads when core stops, and goes on from there", async () => {
    letters({ id: "a" })
    const stopped = new AbortController()
    stopped.abort()
    expect(await findPasswords(db, stopped.signal)).toBe(0)
    expect(await findPasswords(db, never)).toBe(1)
  })
})
