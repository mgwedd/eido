import type { DatabaseSync } from "node:sqlite"
import {
  validatePasswordNotice,
  validatePasswordTidyResponse,
} from "@eido/schemas"
import type { PasswordNotice } from "@eido/schemas"
import { afterEach, beforeEach, describe, expect, test } from "vitest"
import { findPasswords } from "../access/passwords"
import { ingestBatch } from "../index/ingest"
import { syncTexts, text } from "../connectors/messages/messages.test-support"
import type { LedgerFixture } from "../ledger/ledger.test-support"
import { addDocs, ledgerFixture, sha } from "../ledger/ledger.test-support"
import { letters, NOW, OWNER } from "../mail/mail.test-support"
import type { Letter } from "../mail/mail.test-support"
import { fakeGate } from "../propose/propose.test-support"
import { createApiHandler } from "./handler"

const SECRET = "Maple7Lantern"
const WORD = "velvetorchard"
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

const call = (method: string, path: string, body?: unknown) =>
  handled(method, `/password-notice${path}`, body)

async function handled(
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
    new Request(`http://core.test${path}`, {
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

  test.each([
    `Password: ${SECRET}`,
    // Only the body says what these are.
    `Wifi ${SECRET}`,
    `Re: ${SECRET} for the cabin`,
    `password_${SECRET}.txt`,
    SECRET,
    `Notes\n${SECRET}`,
  ])(
    "invariant: a password in the title %j is in no answer, list or proposal",
    async (subject) => {
      await found({ id: "a", subject })
      expect(JSON.stringify(await notice())).not.toContain(SECRET)
      expect(JSON.stringify(await notice("a"))).not.toContain(SECRET)
      expect((await tidy("a", "trash")).status).toBe(201)
      expect(JSON.stringify(gate.proposals)).not.toContain(SECRET)
      // The approval names what it is based on from this list.
      const list = await handled("GET", `/documents?ids=${sha("a")}`)
      expect(list.body).toMatchObject({ documents: [{ sha256: sha("a") }] })
      expect(JSON.stringify(list.body)).not.toContain(SECRET)
    }
  )

  test.each([
    ["the text says it is in the title", "The password is in the subject."],
    ["the text says it stands above", "Use the password above."],
    ["the text says so the other way", "The subject is the wifi password."],
    ["the text says so in German", "Passwort: siehe Betreff"],
    [
      "only the end of a long text says what it is",
      `${"Notes about the cabin. ".repeat(1000)}The password is ${SECRET}.`,
    ],
  ])("gives no title when %s", async (_when, body) => {
    await found({ id: "a", subject: `Password ${SECRET}`, body })
    expect((await notice("a")).items[0]).not.toHaveProperty("title")
    const list = await handled("GET", `/documents?ids=${sha("a")}`)
    expect(list.body).toMatchObject({ documents: [{ name: null }] })
  })

  test("the owner's own long note keeps its name", async () => {
    const body = `${"Notes about the cabin. ".repeat(1000)}\npassword: ${SECRET}`
    ingestBatch(db, {
      connector: "files",
      stream: "notes",
      documents: [
        {
          sha256: sha("note"),
          source: "files",
          sourceRef: "cabin.md",
          mime: "text/markdown",
          entityId: fixture.property.id,
          title: "cabin.md",
          body,
        },
      ],
      heads: [{ source: "files", sourceRef: "cabin.md", sha256: sha("note") }],
      nextCursor: "1",
    })
    await find()
    expect((await notice("note")).items[0]?.title).toBe("cabin.md")
  })

  test.each([
    ["Cabin 2030 notes", "Cabin 2030 notes"],
    ["Slip from 6/14 on", "Slip from 6/14 on"],
    ["Cabin Birch4Moss", "Cabin [hidden]"],
    ["Gate 4829", "Gate [hidden]"],
  ])(
    "a word that could be another password is hidden: %j",
    async (subject, shown) => {
      await found({ id: "a", subject }, { id: "b", subject, body: "Hi." })
      expect((await notice("a")).items[0]?.title).toBe(shown)
      // Only where a password was found.
      expect(
        (await handled("GET", `/documents?ids=${sha("b")}`)).body
      ).toMatchObject({ documents: [{ name: subject }] })
    }
  )

  test("a title without the password is shown as it is", async () => {
    await found({ id: "a", subject: "The wifi password" })
    expect((await notice("a")).items[0]?.title).toBe("The wifi password")
    expect(
      (await handled("GET", `/documents?ids=${sha("a")}`)).body
    ).toMatchObject({ documents: [{ name: "The wifi password" }] })
  })

  test("is gone once the password was taken out, also after it was put away", async () => {
    const store = (body: string) => {
      ingestBatch(db, {
        connector: "files",
        stream: "notes",
        documents: [
          {
            sha256: sha(body),
            source: "files",
            sourceRef: "wifi.md",
            mime: "text/markdown",
            entityId: fixture.property.id,
            title: "wifi.md",
            body,
          },
        ],
        heads: [{ source: "files", sourceRef: "wifi.md", sha256: sha(body) }],
        nextCursor: body,
      })
      return find()
    }
    const first = `password: ${SECRET}`
    await store(first)
    await call("POST", "", { answer: "seen", documentId: sha(first) })
    expect(await notice(first)).toMatchObject({ count: 0, items: [{}] })
    await store("moved to my manager")
    expect((await call("GET", `?id=${sha(first)}`)).status).toBe(404)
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

  // Its Message-ID, or where it is when it has none: Bridge finds it by either.
  test.each(["<p@example.invalid>", "proton:INBOX:1:7"])(
    "names a Proton mail by its reference %s",
    async (reference) => {
      await found({ id: reference, source: "proton" })
      expect((await tidy(reference, "trash")).status).toBe(201)
      expect(gate.proposals[0]?.intent).toEqual({
        kind: "email.trash",
        args: { messageIds: [reference] },
        connector: "proton",
      })
    }
  )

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

  test("invariant: the mail it came with does not name the password either", async () => {
    await found({ id: "a", body: "Attached.", subject: `Cabin ${SECRET}` })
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
    const list = await handled(
      "GET",
      `/documents?ids=${["a", "file"].map(sha).join(",")}`
    )
    expect(JSON.stringify(list.body)).toContain("Cabin [hidden]")
    expect(JSON.stringify(list.body)).not.toContain(SECRET)
    db.prepare(
      `INSERT INTO links (src, dst, kind, confidence, origin) VALUES (?, ?, 'attachment_of', 1, 'header:attachment-of')`
    ).run(`doc:${sha("file")}`, `doc:${sha("a")}`)
    const one = await handled("GET", `/documents/${sha("file")}`)
    expect(one.body).toMatchObject({ linked: { documents: [{}] } })
    expect(JSON.stringify(one.body)).toContain("Cabin [hidden]")
  })

  test.each([
    {
      where: "an attachment",
      mail: { subject: `Cabin ${WORD}`, body: "Attached." },
      file: { title: "codes.txt", body: `password: ${WORD}` },
      names: ["Cabin [hidden]", "codes.txt"],
    },
    {
      where: "the mail",
      mail: { subject: "Cabin", body: `The password is ${WORD}.` },
      file: { title: `${WORD}.pdf`, body: "A map." },
      names: ["Cabin", "[hidden].pdf"],
    },
  ])(
    "invariant: a password of letters only that $where gives away is in neither name",
    async ({ mail, file, names }) => {
      await found({ id: "a", ...mail })
      addDocs(db, [
        {
          sha256: sha("file"),
          source: "gmail",
          sourceRef: "a#1",
          mime: "text/plain",
          entityId: fixture.property.id,
          headers: { attachmentOf: "a" },
          ...file,
        },
      ])
      await find()
      const ids = ["a", "file"].map(sha).join(",")
      const list = await handled("GET", `/documents?ids=${ids}`)
      expect(JSON.stringify(list.body)).not.toContain(WORD)
      for (const name of names)
        expect(JSON.stringify(list.body)).toContain(JSON.stringify(name))
    }
  )

  test("invariant: a long title is not cut inside a password", async () => {
    const subject = `${"cabin ".repeat(49)}${WORD}`
    await found({ id: "a", subject, body: `The password is ${WORD}.` })
    const title = (await notice("a")).items[0]?.title ?? ""
    expect(title).toMatch(/^cabin /u)
    expect(title).not.toContain("velvet")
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
