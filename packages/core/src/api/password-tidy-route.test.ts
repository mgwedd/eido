import type { DatabaseSync } from "node:sqlite"
import {
  validatePasswordNotice,
  validatePasswordTidyResponse,
} from "@eido/schemas"
import type { PasswordNotice } from "@eido/schemas"
import { afterEach, beforeEach, describe, expect, test } from "vitest"
import { findPasswords } from "../access/passwords"
import { syncTexts, text } from "../connectors/messages/messages.test-support"
import type { LedgerFixture } from "../ledger/ledger.test-support"
import { addDocs, ledgerFixture, sha } from "../ledger/ledger.test-support"
import { letters, NOW, OWNER } from "../mail/mail.test-support"
import type { Letter } from "../mail/mail.test-support"
import { fakeGate } from "../propose/propose.test-support"
import { createApiHandler } from "./handler"

const SECRET = "Maple7Lantern"
const FROM = "ada@example.invalid"

let fixture: LedgerFixture
let db: DatabaseSync
let gate: ReturnType<typeof fakeGate>

beforeEach(async () => {
  fixture = await ledgerFixture()
  db = fixture.db
  gate = fakeGate()
})
afterEach(() => db.close())

const find = (): Promise<number> =>
  findPasswords(db, new AbortController().signal)

/** Mail with a password in it, found. */
async function found(...list: (Partial<Letter> & { id: string })[]) {
  letters(
    db,
    fixture.property.id,
    list.map((letter) => ({
      from: FROM,
      body: `The wifi password is ${SECRET}.`,
      ...letter,
    }))
  )
  await find()
}

async function call(
  method: string,
  path: string,
  body?: unknown
): Promise<{ status: number; body: unknown }> {
  const handle = createApiHandler({
    profile: fixture.profile,
    allowedHosts: ["core.test"],
    now: () => NOW,
    documents: { db },
    mail: { db, owner: () => OWNER, gate },
  })
  const response = await handle(
    new Request(`http://core.test/password-notice${path}`, {
      method,
      ...(body === undefined
        ? {}
        : {
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          }),
    })
  )
  return { status: response.status, body: await response.json() }
}

async function notice(id?: string): Promise<PasswordNotice> {
  const { status, body } = await call(
    "GET",
    id === undefined ? "" : `?id=${sha(id)}`
  )
  expect(status).toBe(200)
  const checked = validatePasswordNotice(body)
  if (!checked.ok) throw new Error(checked.errors.join("; "))
  return checked.value
}

const tidy = (id: string, act: string) =>
  call("POST", "/tidy", { documentId: sha(id), act })

describe("one item of the password notice", () => {
  test("is given by its id, before and after it was put away", async () => {
    await found({ id: "a", inbox: "read" }, { id: "b" })
    expect(await notice("a")).toMatchObject({
      off: false,
      count: 1,
      items: [{ documentId: sha("a"), source: "gmail" }],
    })
    const after = await call("POST", "", {
      answer: "seen",
      documentId: sha("a"),
    })
    // Only that one: the other is still to be moved.
    expect(after.body).toMatchObject({
      count: 1,
      items: [{ documentId: sha("b") }],
    })
    expect(await notice("a")).toMatchObject({ count: 0, items: [{}] })
  })

  test("invariant: neither the item nor the proposal holds the password", async () => {
    await found({ id: "a", subject: `Password: ${SECRET}` })
    expect(JSON.stringify(await notice("a"))).not.toContain(SECRET)
    expect((await tidy("a", "trash")).status).toBe(201)
    expect(JSON.stringify(gate.proposals)).not.toContain(SECRET)
  })

  test.each([
    ["an item with no password in it", sha("plain")],
    ["an item that is not there", "0".repeat(64)],
    ["nothing", ""],
  ])("answers not_found for %s", async (_what, id) => {
    await found({ id: "plain", body: "See you there." })
    expect((await call("GET", `?id=${id}`)).status).toBe(404)
  })

  test("an answer names one item only to put it away", async () => {
    await found({ id: "a" })
    const answer = { answer: "off", documentId: sha("a") }
    expect(await call("POST", "", answer)).toMatchObject({
      status: 422,
      body: { error: { fields: [{ field: "documentId" }] } },
    })
    expect(await notice()).toMatchObject({ off: false, count: 1 })
  })

  test("says what can be proposed for it", async () => {
    await found(
      { id: "inbox", inbox: "read" },
      { id: "archived" },
      { id: "proton", source: "proton", inbox: "read" }
    )
    await syncTexts(db, fixture.property.id, [
      text("t1", "2030-01-06T09:00:00.000Z", `gate passcode: ${SECRET}`),
    ])
    await find()
    const { items } = await notice()
    expect(
      Object.fromEntries(
        items.map(({ documentId, source, acts }) => [
          source === "messages" ? "text" : documentId,
          acts,
        ])
      )
    ).toEqual({
      [sha("inbox")]: ["archive", "trash"],
      [sha("archived")]: ["trash"],
      [sha("proton")]: ["trash"],
      text: [],
    })
  })
})

describe("POST /password-notice/tidy", () => {
  test.each([
    ["archive", "email.archive"],
    ["trash", "email.trash"],
  ])("proposes one %s that the owner must approve", async (act, kind) => {
    await found({ id: "a", inbox: "read" }, { id: "b", inbox: "read" })
    const { status, body } = await tidy("a", act)
    expect(status).toBe(201)
    expect(validatePasswordTidyResponse(body).ok).toBe(true)
    expect(body).toEqual({
      intentId: "int_1",
      tier: "approval",
      state: "pending",
    })
    expect(gate.proposals).toEqual([
      {
        intent: { kind, args: { messageIds: ["a"] }, connector: "gmail" },
        origin: "reactive",
        // Without it the gate runs an archive on the auto tier, with no approval.
        sensitivity: "sensitive",
        sources: {
          contextPackId: expect.any(String) as string,
          documentIds: [sha("a")],
        },
      },
    ])
  })

  test("names a Proton mail by its Message-ID", async () => {
    await found({ id: "p", source: "proton" })
    expect((await tidy("p", "trash")).status).toBe(201)
    expect(gate.proposals[0]?.intent).toEqual({
      kind: "email.trash",
      args: { messageIds: ["<p@example.invalid>"] },
      connector: "proton",
    })
  })

  test("takes the whole mail when the password is in a file it came with", async () => {
    await found({ id: "a", body: "Attached.", file: "wifi.txt" })
    addDocs(db, [
      {
        sha256: sha("file"),
        source: "gmail",
        sourceRef: "a#1",
        mime: "text/plain",
        entityId: fixture.property.id,
        title: "codes.txt",
        body: `password: ${SECRET}`,
        headers: { attachmentOf: "a" },
      },
    ])
    await find()
    expect((await tidy("file", "trash")).status).toBe(201)
    expect(gate.proposals[0]).toMatchObject({
      intent: { args: { messageIds: ["a"] } },
      sources: { documentIds: [sha("a")] },
    })
  })

  test("invariant: proposes nothing for mail no password was found in", async () => {
    await found(
      { id: "plain", body: "See you there.", inbox: "read" },
      { id: "archived" },
      { id: "proton", source: "proton", inbox: "read" }
    )
    for (const [id, act] of [
      ["plain", "trash"],
      ["archived", "archive"],
      ["proton", "archive"],
      ["missing", "trash"],
    ] as const)
      expect(await tidy(id, act)).toMatchObject({
        status: 404,
        body: { error: { code: "not_found" } },
      })
    expect(gate.proposals).toEqual([])
  })

  test("a Proton mail without a Message-ID cannot be moved by eido", async () => {
    addDocs(db, [
      {
        sha256: sha("bare"),
        source: "proton",
        sourceRef: "proton:INBOX:1:7",
        mime: "message/rfc822",
        entityId: fixture.property.id,
        title: "Wifi",
        body: `password: ${SECRET}`,
      },
    ])
    await find()
    expect((await notice("bare")).items[0]?.acts).toEqual([])
    expect((await tidy("bare", "trash")).status).toBe(404)
  })

  test("says so when the gate refuses or the mailbox is paused", async () => {
    await found({ id: "a" })
    const rejected = {
      id: "int_1",
      tier: "forbidden",
      state: "rejected",
    } as const
    for (const [answer, code] of [
      [rejected, "gate_refused"],
      [{ ...rejected, reason: "connector_disabled" }, "connector_paused"],
    ] as const) {
      gate = fakeGate([answer])
      expect(await tidy("a", "trash")).toMatchObject({
        body: { error: { code } },
      })
    }
  })

  test("takes a POST with an act it knows, and nothing else", async () => {
    await found({ id: "a" })
    expect((await call("GET", "/tidy")).status).toBe(405)
    expect((await tidy("a", "delete")).status).toBe(422)
  })
})
