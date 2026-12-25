import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { describe, expect, test } from "vitest"
import { UNREAD_MIME } from "../connectors/mail/parse"
import { ingestBatch } from "../index/ingest"
import type { IndexedDocument } from "../index/ingest"
import type { InferenceRequest, ModelClient } from "../inference/index"
import {
  createInferenceQueue,
  ESTIMATE_BOUNDARY,
  plainContent,
} from "../inference/index"
import { openDataDb } from "../ledger/db"
import { MERGE_SYSTEM, SECTION_SYSTEM } from "./build"
import { fakeModel } from "./digest.test-support"
import { protonMailOrigin } from "./origin"
import { createDigestService } from "./service"
import { loadThread } from "./thread"
import type { DigestSubject } from "./types"

// Synthetic people at reserved example domains. OWNER stands for the owner's Bridge account.

const OWNER = "owner@proton.me"

type Person = { name?: string; address: string }
const DANA: Person = { name: "Dana Reyes", address: "dana.reyes@example.com" }
const ME: Person = { name: "Owner Example", address: OWNER }

function message(
  id: string,
  from: Person,
  to: Person[],
  over: Partial<IndexedDocument> = {}
): IndexedDocument {
  const roles = [
    { role: "from" as const, people: [from] },
    { role: "to" as const, people: to },
  ]
  return {
    sha256: createHash("sha256").update(id).digest("hex"),
    source: "proton",
    sourceRef: id,
    mime: "message/rfc822",
    entityId: "personal",
    body: `Body of ${id}`,
    title: "Roof",
    headers: { messageId: id, threadId: "t1" },
    names: roles.flatMap(({ role, people }) =>
      people.map(({ name, address }) => ({ role, name: name ?? address }))
    ),
    addresses: roles.flatMap(({ role, people }) =>
      people.map(({ address }) => ({ role, address }))
    ),
    mailboxId: OWNER,
    content: new TextEncoder().encode(id),
    ...over,
  }
}

function originOf(
  documents: IndexedDocument[],
  own: string[] = [OWNER],
  source = "proton"
) {
  const db = openDataDb(":memory:")
  db.prepare(
    "INSERT INTO entities (id, kind, name, tag, created_at) VALUES ('personal', 'personal', 'Example', 'ME', '2026-01-01T00:00:00Z')"
  ).run()
  ingestBatch(db, {
    connector: source,
    stream: "INBOX",
    documents,
    nextCursor: "1",
  })
  const thread = loadThread(db, {
    source,
    entityId: "personal",
    threadId: "t1",
  })
  if (thread === undefined) throw new Error("the thread was not stored")
  return protonMailOrigin(db, thread.subject, own)
}

describe("protonMailOrigin", () => {
  test("invariant: a message known only by its headers counts, and so does a name without end", () => {
    expect(
      originOf([
        message("m1", DANA, [ME]),
        message("m2", DANA, [ME], {
          title: "The wifi password is velvetharbor",
          mime: UNREAD_MIME,
        }),
      ])
    ).toBeUndefined()
    expect(
      originOf([
        message("m1", { ...DANA, name: `${"Dana ".repeat(80)}Reyes` }, [ME]),
      ])
    ).toBeUndefined()
  })

  test("names everyone on a thread with someone outside Proton", () => {
    const origin = originOf([
      message("m1", DANA, [ME]),
      message("m2", ME, [DANA, { address: "sam.lee@example.org" }]),
    ])
    expect(origin?.source).toBe("proton-mail")
    expect(origin?.names).toEqual(
      expect.arrayContaining(["Dana Reyes", "Owner Example", "sam", "lee"])
    )
    expect(origin?.names.some((name) => name.includes("@"))).toBe(false)
  })

  test.each([
    ["Roof", "The wifi password is velvetharbor."],
    ["Wifi password cabin", "velvetharbor"],
    ["Roof", "The gate code is Maple7Lantern."],
  ])(
    "invariant: keeps a thread with a password or a code in it on the Mac: %j over %j",
    (title, body) => {
      expect(
        originOf([
          message("m1", DANA, [ME], { title, body }),
          message("m2", ME, [DANA], { body: "velvetharbor did not work." }),
        ])
      ).toBeUndefined()
    }
  )

  test.each([
    ["What's the wifi password at the cabin?", "velvetharbor"],
    ["Can you send me the alarm code?", "It's 4829. See you there"],
    ["Do you still have the PIN?", "velvetharbor, I think"],
    ["How do I log in to the forum?", "dana, velvetharbor"],
    ["Wie lautet das WLAN-Passwort?", "velvetharbor"],
    ["C'est quoi le mot de passe ?", "velvetharbor"],
    ["What's the wifi passw\u043Erd?", "velvetharbor"],
    ["What opens the keypad?", "Try 48 29"],
  ])(
    "invariant: keeps a thread on the Mac when one mail asks %j and another answers %j",
    (asked, answered) => {
      const mails = [
        message("m1", ME, [DANA], { body: asked }),
        message("m2", DANA, [ME], { body: answered }),
        message("m3", ME, [DANA], { body: "Thanks!" }),
      ]
      expect(originOf(mails)).toBeUndefined()
      expect(originOf([...mails].reverse())).toBeUndefined()
      // Without the question nothing says that the answer is one, and the thread may go.
      expect(originOf(mails.slice(2))).toBeDefined()
      expect(
        originOf([message("m1", DANA, [ME], { title: asked, body: answered })])
      ).toBeUndefined()
    }
  )

  test.each([
    ["Guest wifi password: tulipwagon9", "tulipwagon9 works upstairs too."],
    ["The gate code is 4417.", "4417 did not work on Sunday."],
  ])(
    "invariant: keeps a thread on the Mac when an attached file says %j and a mail %j",
    (file, body) => {
      const mails = [
        message("m1", DANA, [ME]),
        message("m2", ME, [DANA], { body }),
      ]
      const attached = (to: string, text: string) => ({
        ...message(`${to}#0`, DANA, [ME], {
          mime: "text/plain",
          title: "notes.txt",
          body: text,
        }),
        headers: { attachmentOf: to },
      })
      for (const to of ["m1", "m2"])
        expect(originOf([...mails, attached(to, file)])).toBeUndefined()
      // One that gives nothing away, or is another mail's, changes nothing.
      expect(
        originOf([...mails, attached("m1", "The shed is dry.")])
      ).toBeDefined()
      expect(originOf([...mails, attached("m9", file)])).toBeDefined()
    }
  )

  test("keeps Gmail on the Mac", () => {
    expect(
      originOf(
        [message("m1", DANA, [ME], { source: "gmail" })],
        [OWNER],
        "gmail"
      )
    ).toBeUndefined()
  })

  test.each([
    "sam@proton.me",
    "Sam@ProtonMail.com",
    "sam@pm.me",
    "sam@protonmail.ch",
  ])(
    "keeps a thread with another Proton user (%s) on the Mac, whoever else is on it",
    (address) => {
      expect(
        originOf([message("m1", DANA, [ME, { name: "Sam Lee", address }])])
      ).toBeUndefined()
    }
  )

  test("keeps the owner's mail to themself on the Mac", () => {
    expect(
      originOf([message("m1", DANA, [ME]), message("m2", ME, [ME])])
    ).toBeUndefined()
  })

  test("keeps the thread on the Mac when the owner's address is not known", () => {
    expect(originOf([message("m1", DANA, [ME])], [])).toBeUndefined()
  })

  test("keeps the thread on the Mac when a name could not be stored for masking", () => {
    // The index has no sound key for this script, so it stores no name to mask.
    expect(
      originOf([
        message("m1", { name: "王伟", address: "w@example.com" }, [ME]),
      ])
    ).toBeUndefined()
  })

  test("keeps a message with no stored addresses on the Mac", () => {
    expect(
      originOf([message("m1", DANA, [ME], { addresses: [], names: [] })])
    ).toBeUndefined()
  })

  test("names no origin for a document or a subject id it did not write", () => {
    const db = openDataDb(":memory:")
    const subjects: DigestSubject[] = [
      { kind: "document", docSha256: "a".repeat(64), pages: [] },
      ...["not json", "{}", '["proton",3,"t"]', '["proton",null,"none"]'].map(
        (threadId) => ({ kind: "thread" as const, threadId, messages: [] })
      ),
    ]
    for (const subject of subjects)
      expect(protonMailOrigin(db, subject, [OWNER])).toBeUndefined()
  })
})

describe("digests of Proton mail", () => {
  function recording() {
    const model = fakeModel()
    const requests: InferenceRequest[] = []
    const client: ModelClient = {
      complete(req, opts) {
        requests.push(req)
        return model.client.complete(req, opts)
      },
    }
    return { client, requests }
  }

  test("the origin goes on the sections, and the merge of the whole thread stays local", async () => {
    const db = openDataDb(":memory:")
    const { client, requests } = recording()
    const origin = { source: "proton-mail" as const, names: ["Dana Reyes"] }
    const service = createDigestService({
      db,
      queue: createInferenceQueue(client),
      modelId: "test-model",
      config: { sectionTokens: 200 },
      origin: () => origin,
    })
    service.scheduleDigest({
      kind: "thread",
      threadId: "t",
      messages: [1, 2, 3].map((n) => ({
        id: `m${n}`,
        body: "roof repair ".repeat(30),
      })),
    })
    await service.whenIdle()
    const sections = requests.filter((r) => r.system === SECTION_SYSTEM)
    const merges = requests.filter((r) => r.system === MERGE_SYSTEM)
    expect(sections.length).toBeGreaterThan(1)
    expect(merges.length).toBeGreaterThan(0)
    for (const request of sections) expect(request.origin).toEqual(origin)
    for (const request of merges) expect(request).not.toHaveProperty("origin")
  })

  test("invariant: a section cut where a number may go on names no origin, so it stays local", async () => {
    const db = openDataDb(":memory:")
    const { client, requests } = recording()
    const origin = { source: "proton-mail" as const, names: ["Dana Reyes"] }
    const service = createDigestService({
      db,
      queue: createInferenceQueue(client),
      modelId: "test-model",
      config: { sectionTokens: 200 },
      origin: () => origin,
    })
    service.scheduleDigest({
      kind: "thread",
      threadId: "t",
      messages: [
        { id: "m1", body: "roof repair ".repeat(30) },
        { id: "m2", body: "4821".repeat(300) },
      ],
    })
    await service.whenIdle()
    const sections = requests.filter((r) => r.system === SECTION_SYSTEM)
    const text = (request: InferenceRequest) =>
      request.messages
        .map((each) => plainContent(each.content, ESTIMATE_BOUNDARY))
        .join()
    const cut = sections.filter((request) => text(request).includes("4821"))
    const whole = sections.filter((request) => !text(request).includes("4821"))
    expect(cut.length).toBeGreaterThan(1)
    expect(whole.length).toBeGreaterThan(0)
    for (const request of cut) expect(request).not.toHaveProperty("origin")
    for (const request of whole) expect(request.origin).toEqual(origin)
  })

  test("the section prompt holds no word the shipped sensitivity rules refuse", () => {
    // The gate checks the system text too: one listed word here would keep every summary local.
    const config: unknown = JSON.parse(
      readFileSync(
        new URL(
          "../../../gate/config/sensitivity.default.json",
          import.meta.url
        ),
        "utf8"
      )
    )
    const terms: unknown = Reflect.get(Object(config), "terms")
    if (typeof terms !== "object" || terms === null) throw new Error("no terms")
    const words = Object.values(terms).flat().map(String)
    expect(words.length).toBeGreaterThan(20)
    expect(
      words.filter((word) =>
        new RegExp(`\\b${word}\\b`, "i").test(SECTION_SYSTEM)
      )
    ).toEqual([])
  })
})
