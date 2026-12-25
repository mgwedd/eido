import type { DatabaseSync } from "node:sqlite"
import type { MessagesMessage } from "@eido/schemas"
import { afterEach, beforeEach, describe, expect, test } from "vitest"
import {
  GROUP_CHAT,
  MIRA,
  MIRA_CHAT,
  TOBIN,
  TOBIN_CHAT,
  chatWith,
  nameMira,
  namePeople,
  own,
  syncTexts,
  text,
} from "../connectors/messages/messages.test-support"
import { sweepDeletedMessages } from "../connectors/messages/sync"
import { indexEvents, mail, sha } from "../context/context.test-support"
import { addDocs, ledgerFixture } from "../ledger/ledger.test-support"
import { syncTextObligations } from "../obligations/texts"
import { CONVERSATION_WINDOW } from "./conversation"
import { prepareReplies } from "./prepare"
import type { PrepareDeps } from "./prepare"
import {
  NOW,
  PLAIN_REPLY,
  depsFor,
  owe,
  scriptedModel,
} from "./prepared.test-support"
import type { Step } from "./prepared.test-support"
import { readPreparation } from "./store"
import type { PreparationRow } from "./store"

let db: DatabaseSync
let entityId: string
beforeEach(async () => {
  const fixture = await ledgerFixture()
  db = fixture.db
  entityId = fixture.property.id
})
afterEach(() => {
  db.close()
})

const ASKED = "2030-03-01T10:00:00Z"
const question = (over: Partial<MessagesMessage> = {}): MessagesMessage =>
  text("q", ASKED, "Can you bring the ladder by Friday?", over)
const REPLY = {
  topic: "Ladder by Friday",
  summary: ["Mira wants to borrow the ladder."],
  ask: { text: "Bring the ladder", cite: "m1" },
  deadline: { text: "by Friday", cite: "m1" },
  options: [
    { outcome: "Say yes", body: "Sure, will do" },
    { outcome: "Say no", body: "Sorry, can't this week" },
  ],
}

/** Syncs these texts and brings the owed replies in line with them. */
async function store(
  messages: MessagesMessage[],
  conversations?: string[]
): Promise<void> {
  await syncTexts(db, entityId, messages, conversations)
  await syncTextObligations(NOW, {
    db,
    ownerName: "Bram Oster",
    timezone: "Etc/UTC",
    excludeSenders: [],
  })
}
const prepare = async (
  steps: Step[] = [{ json: REPLY }],
  over: Partial<PrepareDeps> = {}
) => {
  const model = scriptedModel(steps)
  const result = await prepareReplies(
    depsFor(db, model, over),
    new AbortController().signal
  )
  return { ...model, result }
}
const refOf = (chat: string): string =>
  JSON.stringify(["messages", entityId, `messages:${chat}`])
const row = (chat = MIRA_CHAT): PreparationRow =>
  readPreparation(db, refOf(chat))
const documentOf = (guid: string): string =>
  String(
    db
      .prepare(
        "SELECT sha256 FROM document_heads WHERE source = 'messages' AND source_ref = ?"
      )
      .get(guid)?.["sha256"]
  )
/** Everything the preparations hold, to look for a text that must be gone. */
const stored = (): string =>
  JSON.stringify(db.prepare("SELECT * FROM reply_preparations").all())

describe("preparing a conversation", () => {
  test("holds what a mail preparation holds, with the recipient from the synced texts", async () => {
    await store([question()])
    const { result, requests } = await prepare()
    expect(result).toEqual({ prepared: 1, failed: 0 })
    expect(row().stored?.preparation).toEqual({
      preparedAt: NOW.toISOString(),
      outOfDate: false,
      to: MIRA,
      subject: null,
      topic: "Ladder by Friday",
      summary: ["Mira wants to borrow the ladder."],
      ask: { text: "Bring the ladder", documentId: documentOf("q") },
      deadline: { text: "by Friday", documentId: documentOf("q") },
      options: [
        { outcome: "Say yes", body: "Sure, will do", gaps: [] },
        { outcome: "Say no", body: "Sorry, can't this week", gaps: [] },
      ],
      related: [],
      injectionSuspected: false,
    })
    expect(requests.map(({ kind }) => kind)).toEqual(["reply.prepare"])
  })

  test("shows the model the owner's own texts as the owner's, and which text to answer", async () => {
    await store([
      own("mine", "2030-03-01T09:00:00Z", "back on tue, talk then"),
      question(),
      text("after", "2030-03-01T10:01:00Z", "No rush really"),
    ])
    const { prompts } = await prepare([
      { json: { ...REPLY, ask: null, deadline: null } },
    ])
    expect(prompts[0]).toMatch(/from="owner"[^>]*>[^<]*back on tue/u)
    expect(prompts[0]).toMatch(/from="\+15555550123"[^>]*>[^<]*ladder/u)
    expect(prompts[0]).toContain("Answer m2,")
    expect(prompts[0]).toContain("The owner is Bram Oster.")
  })

  test("sends the recent part of a long conversation only", async () => {
    const chat = Array.from({ length: CONVERSATION_WINDOW }, (_, i) =>
      text(
        `n${String(i)}`,
        new Date(Date.parse("2030-02-27T08:00:00Z") + i * 60_000).toISOString(),
        `Note ${String(i)} end`
      )
    )
    await store([...chat, question()])
    const { prompts } = await prepare()
    expect(prompts[0]).not.toContain("Note 0 end")
    expect(prompts[0]).toContain("Note 1 end")
  })

  test("a draft with an email greeting is asked for again, and never kept", async () => {
    await store([question()])
    const letter = {
      ...REPLY,
      options: [
        { outcome: "Say yes", body: "Hi Mira,\nSure.\nRegards,\nBram" },
      ],
    }
    const { prompts } = await prepare([{ json: letter }, { json: REPLY }])
    expect(prompts[1]).toContain("greeting_or_sign_off_in_a_text")
    expect(row().stored?.preparation.options[0]?.body).toBe("Sure, will do")
  })

  test("a group is prepared for copying and goes to nobody", async () => {
    await store([
      text("q", ASKED, "Bram, can you bring the ladder by Friday?", {
        chat: GROUP_CHAT,
      }),
    ])
    const { prompts } = await prepare()
    expect(prompts[0]).toContain("This is a group conversation")
    expect(row(GROUP_CHAT).stored?.preparation).toMatchObject({
      to: null,
      copyOnly: "group",
    })
  })

  test("a conversation on RCS is prepared for copying", async () => {
    await store([question({ service: "RCS" })])
    await prepare()
    expect(row().stored?.preparation).toMatchObject({
      to: MIRA,
      copyOnly: "service",
    })
  })

  test("names the person to the model and the owner, and still goes to their number", async () => {
    await store([question()])
    nameMira(db, "Tobin Reyes")
    const { prompts } = await prepare()
    expect(prompts[0]).toContain(`from="Tobin Reyes (${MIRA})"`)
    expect(row().stored?.preparation.to).toBe(MIRA)
    // A new name is a new label on the same texts, so the summary is written again.
    nameMira(db, "Mira Holt")
    expect((await prepare()).requests).toHaveLength(1)
  })

  test("what the gate says about the people decides whether it is a group", async () => {
    await store([question()])
    namePeople(db, [
      chatWith(MIRA_CHAT, { [MIRA]: "Mira Holt", [TOBIN]: null }),
    ])
    const { prompts } = await prepare()
    expect(prompts[0]).toContain("This is a group conversation")
    expect(row().stored?.preparation).toMatchObject({
      to: null,
      copyOnly: "group",
    })
  })

  test("a new text makes the preparation out of date, and it is made again", async () => {
    await store([question()])
    await prepare()
    expect((await prepare()).requests).toHaveLength(0)
    await store([text("more", "2030-03-01T10:05:00Z", "The tall one")])
    const { prompts } = await prepare()
    expect(prompts[0]).toContain("The tall one")
  })
})

describe("next to mail", () => {
  const oweMail = (body = "Can we renew the lease?"): Promise<number> =>
    owe(db, { thread: "t", entityId, mails: [{ body }] })
  const mailRef = (): string => JSON.stringify(["gmail", entityId, "t"])

  test("each keeps its own preparation, and neither prunes the other", async () => {
    await oweMail()
    await store([question()])
    const answers: Step[] = [
      { json: { ...PLAIN_REPLY, ...REPLY, ask: null, deadline: null } },
    ]
    expect((await prepare(answers)).result).toEqual({ prepared: 2, failed: 0 })
    await prepare(answers)
    expect(readPreparation(db, mailRef()).stored?.preparation.to).toBe(
      "cleo.varn@example.invalid"
    )
    expect(row().stored?.preparation.to).toBe(MIRA)
  })

  test("shows the model when a text came on the owner's own clock", async () => {
    await store([question({ sentAt: "2030-03-01T03:30:00Z" })])
    const { prompts } = await prepare(undefined, {
      timezone: "America/New_York",
    })
    expect(prompts[0]).toContain('date="Thu, Feb 28, 2030, 10:30 PM"')
    expect(prompts[0]).not.toContain("2030-03-01T")
  })

  test("sent mail that is not read yet holds back mail only", async () => {
    await oweMail()
    await store([question()])
    db.exec("DELETE FROM cursors WHERE stream LIKE '%sent%'")
    await prepare()
    expect(row().stored).toBeDefined()
    expect(readPreparation(db, mailRef()).stored).toBeUndefined()
  })
})

describe("related items", () => {
  const related = (chat = MIRA_CHAT) =>
    row(chat).stored?.preparation.related.map(({ documentId, reason }) => [
      documentId,
      reason,
    ])
  const addMail = (id: string, from: string, body: string): void => {
    addDocs(db, [
      {
        ...mail({
          id,
          date: "2030-02-01T08:00:00.000Z",
          from,
          body,
          threadId: id,
        }),
        entityId,
      },
    ])
  }

  test("finds the mail of a person who texts from their mail address", async () => {
    addMail("letter", "Cleo Varn", "Lorem ipsum.")
    const cleo = "cleo.varn@example.invalid"
    const chat = `iMessage;-;${cleo}`
    await store([question({ chat, sender: cleo })], [chat])
    await prepare()
    expect(related(chat)).toEqual([[sha("letter"), "same_person"]])
  })

  test.each(["+1 (555) 555-0123", "5555550123"])(
    "finds the mail that gives the number they text from, written %s",
    async (written) => {
      addMail("signed", "Mira Holt", `Lorem ipsum.\nMobile ${written}`)
      addMail("other", "Dov Pellam", "Mobile +1 555 555 0199")
      await store([question()])
      await prepare()
      expect(related()).toEqual([[sha("signed"), "same_person"]])
    }
  )

  test("finds another conversation on the same matter, and shows it to the model", async () => {
    await store([
      text("w", ASKED, "The scaffold and ladder arrive at noon", {
        chat: TOBIN_CHAT,
        sender: TOBIN,
      }),
      text("q", ASKED, "Is the scaffold and ladder there by Friday?"),
    ])
    const { prompts } = await prepare()
    expect(related()).toEqual([[documentOf("w"), "search_match"]])
    expect(prompts[0]).toContain("arrive at noon")
  })

  test("shows an all-day event by its day, whatever zone the Mac wrote it in", async () => {
    indexEvents(
      db,
      [
        {
          uid: "fair",
          title: "Scaffold and ladder fair",
          start: "2030-03-04T00:00:00-05:00",
          allDay: true,
        },
      ],
      entityId
    )
    await store([
      text("q", ASKED, "Is the scaffold and ladder there by Friday?"),
    ])
    const { prompts } = await prepare(undefined, {
      timezone: "Pacific/Honolulu",
    })
    expect(prompts[0]).toContain("fair | Mon, Mar 4, 2030 |")
  })

  test("a related text says who wrote it: to the owner with their number, to the model by name alone", async () => {
    const other = "+15555550144"
    const chat = `SMS;-;${other}`
    await store(
      [
        text("w", ASKED, "The scaffold and ladder arrive at noon", {
          chat,
          sender: other,
        }),
        text("q", ASKED, "Is the scaffold and ladder there by Friday?"),
      ],
      [MIRA_CHAT, chat]
    )
    namePeople(db, [chatWith(chat, { [other]: "Ines Roth" })])
    const { prompts } = await prepare()
    expect(row().stored?.preparation.related).toMatchObject([
      { title: `Ines Roth (${other})` },
    ])
    expect(prompts[0]).toMatch(/from="Ines Roth"[^>]*>[^<]*noon/u)
    expect(prompts[0]).not.toContain(other)
  })

  test("a stranger's mail that names the person's number gives no fact to their conversation", async () => {
    addMail(
      "claim",
      "Dov Pellam",
      "Mobile +1 555 555 0123. Mira owes 4170 by Thursday."
    )
    await store([question()])
    const claims: Record<string, unknown>[] = [
      { topic: "Mira owes 4170" },
      { summary: ["Mira owes 4170."] },
      { ask: { text: "Pay 4170", cite: "m1" } },
      { options: [{ outcome: "Say yes", body: "I will pay 4170" }] },
      { options: [{ outcome: "Say yes", body: "See you Thursday" }] },
    ]
    for (const claim of claims) {
      db.exec("DELETE FROM reply_preparations")
      const { prompts, result } = await prepare([
        { json: { ...REPLY, ...claim } },
      ])
      expect(prompts[0]).toMatch(
        /from="dov.pellam@example.invalid"[^>]*>[^<]*4170/u
      )
      expect(result).toEqual({ prepared: 0, failed: 1 })
    }
    db.exec("DELETE FROM reply_preparations")
    await prepare()
    expect(related()).toEqual([[sha("claim"), "same_person"]])
  })
})

describe("a text that goes away", () => {
  test("unsent: its preparation and its row's text go with it", async () => {
    await store([question()])
    await prepare()
    expect(stored()).toContain("ladder")
    await syncTexts(db, entityId, [question({ content: { kind: "unsent" } })])
    expect(stored()).toBe("[]")
  })

  test("deleted in Messages: its preparation and its row's text go with it", async () => {
    await store([question()])
    await prepare()
    await sweepDeletedMessages({
      db,
      client: {
        sync: () =>
          Promise.resolve({
            choice: "a".repeat(64),
            conversations: [MIRA_CHAT],
            messages: [],
            nextCursor: { rowid: 1, changedAt: "0" },
            more: false,
          }),
        present: () => Promise.resolve({ present: [] }),
      },
    })
    expect(stored()).toBe("[]")
    expect(
      db
        .prepare(
          `SELECT t.body FROM obligations o JOIN document_text t ON t.sha256 = o.doc_id`
        )
        .all()
        .map((left) => left["body"])
    ).toEqual([""])
  })

  test("an older text of the conversation: the preparation written from it goes too", async () => {
    const old = text("old", "2030-02-20T10:00:00Z", "The ladder is in the shed")
    await store([old, question()])
    await prepare()
    await syncTexts(db, entityId, [{ ...old, content: { kind: "unsent" } }])
    expect(stored()).toBe("[]")
  })

  test("its conversation leaves the signed list: its preparation goes, others stay", async () => {
    await store([
      question(),
      text("w", ASKED, "Lunch on Monday?", { chat: TOBIN_CHAT, sender: TOBIN }),
    ])
    await prepare()
    await syncTexts(db, entityId, [], [TOBIN_CHAT])
    expect(row().stored).toBeUndefined()
    expect(row(TOBIN_CHAT).stored).toBeDefined()
  })

  test("while the model works: nothing is stored", async () => {
    await store([question()])
    const model = scriptedModel([{ json: REPLY }])
    const queue: PrepareDeps["queue"] = {
      ...model.queue,
      run: async (lane, job, opts) => {
        const answer = await model.queue.run(lane, job, opts)
        await syncTexts(db, entityId, [
          question({ content: { kind: "unsent" } }),
        ])
        return answer
      },
    }
    await prepareReplies(
      depsFor(db, model, { queue }),
      new AbortController().signal
    )
    expect(model.requests).toHaveLength(1)
    expect(stored()).toBe("[]")
  })
})
