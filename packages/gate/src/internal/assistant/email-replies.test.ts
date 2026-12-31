import { validateGateAssistantWorkPoll } from "@eido/schemas"
import type { GateAccessRules } from "@eido/schemas"
import { simpleParser } from "mailparser"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { closeAccess, accessHash } from "../access/layers"
import { resendApproved } from "../altered-approval"
import { issueNonce } from "../approvals"
import { approvalCard, renewIntent } from "../intents"
import { loggedText } from "../test-fixtures"
import { MOST_CONVERSATIONS, REPLY_NOTE } from "./email-replies"
import { stopAllListening, stopListening } from "./listening"
import {
  ADA,
  choice,
  emailRules,
  hearing,
  SENDER,
} from "./replies.test-support"
import type { CoreReply, Hearing } from "./replies.test-support"
import { offeredTools } from "./tools"

// Hearing the replies to one email (ADR 0026), from the remote assistant's side.

const START = Date.parse("2026-12-24T10:00:00.000Z")
const DAY = 86_400_000
const BEA = "bea@example.org"

let current: Hearing | undefined
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] })
  vi.setSystemTime(START)
})
afterEach(() => {
  vi.useRealTimers()
  current?.cleanup()
  current = undefined
})

const made = async (rules?: GateAccessRules): Promise<Hearing> =>
  (current = await hearing(rules))

/** A gate where the owner approved an email whose replies are heard, and Ada answered it. */
async function answered(
  {
    reply = {},
    email = {},
  }: { reply?: Partial<CoreReply>; email?: Record<string, unknown> } = {},
  rules?: GateAccessRules
) {
  const m = await made(rules)
  const id = await m.heard(email)
  m.mail.replies = [{ id: "r1", ...reply }]
  return { m, id }
}

/** Changes the stored text of an email, as somebody with the database file could. */
const altered = (m: Hearing, id: string, from: string, to: string) =>
  m.db
    .prepare(
      "UPDATE intents SET payload_json = replace(payload_json, ?, ?) WHERE id = ?"
    )
    .run(from, to, id)

/** Closes something with a tap, as the app does. */
const close = (
  m: Hearing,
  change: (rules: GateAccessRules) => GateAccessRules
) => {
  const { layers } = m.accessNow()
  closeAccess(m.db, {
    rules: change(structuredClone(layers.at(-1) ?? emailRules({}))),
    replaces: accessHash(layers),
  })
}

const ada: GateAccessRules["groups"][number] = {
  id: "ada",
  kind: "person",
  name: "Ada",
  match: [ADA],
  about: "",
  areas: [],
}
const closedTo = (rules: GateAccessRules): GateAccessRules => ({
  ...rules,
  groups: [...rules.groups, ada],
  lines: [
    ...rules.lines,
    { party: "claude", thing: "group:ada", see: 0, hide: [] },
  ],
})

describe("asking to hear the replies to an email", () => {
  it.each([
    ["count", 5],
    ["summary", 45],
    ["every_word", 100],
  ])("%s is a part of the email the owner signs", async (replies, see) => {
    const m = await made()
    const { id, next } = await m.email({ replies })
    expect(m.payload(id).replies).toEqual(choice({ see }))
    expect(next).toBe(
      "It waits for the owner, who sees all of it in eido and can change it before they approve it with their passkey. It has not been sent. Check proposal_status for what became of it. On the same card they choose how much of the replies you hear, if any. Once it was sent, email_replies says what came back."
    )
  })

  it("is asked in words, and only with a new email", async () => {
    const m = await made()
    await expect(m.email({ replies: "all" })).rejects.toThrow("replies")
    const { id } = await m.email()
    expect(m.payload(id).replies).toBeUndefined()
    await m.allow(id)
    expect(await m.replies(id)).toEqual({
      proposalId: id,
      state: "not_listening",
    })
    expect(await m.status(id)).not.toHaveProperty("replies")
  })

  it("invariant: waits for the passkey where the email alone would go without asking", async () => {
    const lets = emailRules(
      { act: 1 },
      {
        groups: [{ ...ada, areas: ["email"] }],
        lines: [{ party: "claude", thing: "group:ada", act: 2 }],
      }
    )
    const m = await made(lets)
    expect((await m.email({ subject: "Tools" })).state).toBe("executed")
    const asks = await m.email({ replies: "count" })
    expect(asks.state).toBe("pending")
    expect(m.note(asks.id)).toContain(
      "It asks to hear the replies too, and your rules don’t give that much yet."
    )
    expect(m.gmail.sent).toHaveLength(1)
    expect(m.listening()).toEqual([])
  })

  it("needs no passkey where the rules give as much of such mail already", async () => {
    const m = await made(
      emailRules(
        { act: 1, see: 60, hide: ["numbers"] },
        {
          groups: [{ ...ada, areas: ["email"] }],
          lines: [{ party: "claude", thing: "group:ada", act: 2 }],
        }
      )
    )
    const sent = await m.email({ replies: "summary" })
    expect(sent).toMatchObject({
      state: "executed",
      next: "The owner's rules let this email go without their passkey, and it was sent. It cannot be recalled. Those rules let you hear the replies too: ask with email_replies.",
    })
    m.mail.replies = [{ id: "r1" }]
    expect(await m.replies(sent.id)).toMatchObject({
      state: "listening",
      replies: [{ summarized: true }],
    })
    // Every word is more than they give, so that email waits.
    expect(
      (await m.email({ subject: "More", replies: "every_word" })).state
    ).toBe("pending")
    // Such a conversation has no line of its own: the rules alone say what is given.
    close(m, (rules) => ({
      ...rules,
      lines: rules.lines.map((line) =>
        line.thing === "area:email" ? { ...line, see: 0, hide: [] } : line
      ),
    }))
    expect(await m.replies(sent.id)).not.toMatchObject({
      replies: [expect.anything()],
    })
  })

  it("cannot be asked by anyone but a connector, nor worded by one", async () => {
    const m = await made()
    const intent = {
      kind: "email.send",
      connector: "gmail",
      replies: choice({ see: 100, hide: [] }),
      args: { to: [ADA], subject: "Hi", body: "Hello" },
    }
    expect(m.proposeAs("eido", intent)).toMatchObject({ ok: false })
    await expect(m.email({ replies: { see: 100 } })).rejects.toThrow()
  })
})

describe("email_replies", () => {
  it("says what came back, as much of it as the owner approved", async () => {
    const { m, id } = await answered({
      reply: {
        text: {
          about: "Re: The plot",
          text: "Tuesday works for me.",
          summary: "Tuesday works, for $40.",
        },
      },
    })
    expect(await m.replies(id)).toEqual({
      note: REPLY_NOTE,
      proposalId: id,
      state: "listening",
      until: new Date(START + 30 * DAY).toISOString(),
      mailCheckedAt: "2026-12-24T12:00:00.000Z",
      replies: [
        {
          untrusted: true,
          who: "Ada Byron",
          when: "2026-12-24T11:00:00Z",
          about: "Re: The plot",
          text: "Tuesday works, for [hidden].",
          summarized: true,
        },
      ],
    })
    expect(await m.status(id)).toMatchObject({
      state: "executed",
      replies: "listening",
    })
  })

  it("asks core for that conversation alone, from people the email went to", async () => {
    const { m, id } = await answered({ email: { cc: [BEA] } })
    await m.replies(id)
    expect(m.mail.asked[0]).toEqual({
      kind: "look_replies",
      conversations: [
        {
          id,
          connector: "gmail",
          sent: ["sent-1"],
          since: new Date(START).toISOString(),
          people: [ADA, BEA],
          closed: [],
        },
      ],
      layers: [emailRules({ act: 1 })],
      // The rules hide people in mail, so core is told which of it goes back to the party's own.
      apart: expect.any(Object) as unknown,
    })
  })

  it("says only how many came where that is what the owner chose, and asks core for no text", async () => {
    const { m, id } = await answered({ email: { replies: "count" } })
    expect(await m.replies(id)).toEqual({
      proposalId: id,
      state: "listening",
      until: expect.any(String) as string,
      mailCheckedAt: expect.any(String) as string,
      replies: [],
      onlyCounted: 1,
    })
    expect(m.mail.asked.map(({ kind }) => kind)).toEqual(["look_replies"])
  })

  it("gives every word where the owner chose it, with what is hidden left out", async () => {
    const { m, id } = await answered({
      email: { replies: "every_word" },
      reply: {
        text: { text: "Call +1 212 555 0142, or send $40 to me." },
        marks: { attachments: 2, automatic: true, cut: true },
      },
    })
    expect(await m.replies(id)).toMatchObject({
      replies: [
        {
          text: "Call [hidden], or send [hidden] to me.",
          attachments: 2,
          automatic: true,
          cut: true,
        },
      ],
    })
  })

  it("tells when there are more, and when something else may be an answer, and no more of it", async () => {
    const { m, id } = await answered()
    m.mail.more = true
    m.mail.conversation = { ...m.mail.conversation, maybe: true }
    expect(await m.replies(id)).toMatchObject({ more: true, mayHaveMore: true })
  })

  it("holds back a reply on a private subject, and says when nobody has judged it yet", async () => {
    const { m, id } = await answered({
      reply: { fact: { sensitive: true }, marks: { judged: false } },
    })
    const [reply] =
      ((await m.replies(id)) as { replies?: unknown[] }).replies ?? []
    expect(reply).toMatchObject({ withheld: true, notReady: true })
    expect(JSON.stringify(reply)).not.toMatch(/plot|Tuesday/u)
  })

  it("answers for several at once, and for one it did not propose with nothing", async () => {
    const { m, id } = await answered()
    const waiting = await m.email({ subject: "Tools", replies: "summary" })
    const { structuredContent } = await m.call("email_replies", {
      proposalIds: [id, waiting.id, "somebody-else", id],
    })
    expect(
      (structuredContent?.["conversations"] as Record<string, unknown>[]).map(
        ({ proposalId, state }) => [proposalId, state]
      )
    ).toEqual([
      [id, "listening"],
      [waiting.id, "waiting"],
      ["somebody-else", "unknown"],
    ])
  })

  it("costs core nothing when nothing is heard", async () => {
    const m = await made()
    const { id } = await m.email({ replies: "summary" })
    expect(await m.replies(id)).toEqual({ proposalId: id, state: "waiting" })
    expect(m.mail.asked).toEqual([])
  })

  it.each([[{}], [{ proposalIds: [] }], [{ proposalIds: ["a"], more: 1 }]])(
    "refuses %j",
    async (args) => {
      const m = await made()
      expect((await m.call("email_replies", args)).isError).toBe(true)
    }
  )

  it("asks core for no more than one job may hold, however much came back", async () => {
    const { m, id } = await answered({ email: { replies: "every_word" } })
    const ids = [id]
    for (const subject of ["Tools", "Seeds", "Shed"])
      ids.push(await m.heard({ subject, replies: "every_word" }))
    m.mail.replies = Array.from({ length: 7 }, (_, i) => ({
      id: `r${String(i)}`,
      text: { text: "word ".repeat(1_200) },
    }))
    m.mail.more = true
    const { structuredContent } = await m.call("email_replies", {
      proposalIds: ids,
    })
    const [facts, texts] = m.mail.asked
    expect(facts?.kind === "look_replies" && facts.conversations.length).toBe(4)
    expect(texts?.kind === "look_texts" && texts.items.length).toBe(20)
    expect(
      validateGateAssistantWorkPoll({
        jobs: m.mail.asked.map((job, i) => ({
          id: `00000000-0000-4000-8000-00000000000${String(i)}`,
          job,
        })),
      })
    ).toMatchObject({ ok: true })
    expect(JSON.stringify(structuredContent).length).toBeLessThan(65_000)
    expect(
      (structuredContent?.["conversations"] as { more?: true }[]).at(-1)
    ).toMatchObject({ more: true, replies: [] })
  })

  it("takes at most four at a time", async () => {
    const m = await made()
    const proposalIds = Array.from({ length: MOST_CONVERSATIONS + 1 }, (_, i) =>
      String(i)
    )
    expect((await m.call("email_replies", { proposalIds })).isError).toBe(true)
  })

  it("says so when core does not answer as it should", async () => {
    const { m, id } = await answered()
    m.mail.instead = () => ({ conversations: "none" })
    await expect(m.replies(id)).rejects.toThrow("eido cannot answer")
    m.mail.instead = undefined
    let first = true
    m.mail.instead = (job) => {
      if (job.kind !== "look_replies") return { nothing: true }
      first = false
      return {
        conversations: [
          {
            id,
            checkedAt: null,
            maybe: false,
            facts: {
              items: [
                {
                  id: "reply:r1",
                  version: "r1:1",
                  addresses: [ADA],
                  matches: { topics: [], unjudged: [] },
                  sensitive: false,
                  length: 40,
                },
              ],
              more: false,
            },
            marks: [],
          },
        ],
      }
    }
    await expect(m.replies(id)).rejects.toThrow("eido cannot answer")
    expect(first).toBe(false)
  })

  it("follows the email the owner changed before they approved it", async () => {
    const m = await made()
    const { id } = await m.email({ replies: "summary" })
    const edited = m.edit(id, (email) => ({
      ...email,
      replies: choice({ see: 100, hide: [] }),
    }))
    if (!edited.ok) throw new Error(edited.code)
    await m.allow(edited.intentId)
    m.mail.replies = [{ id: "r1", text: { text: "That is $40." } }]
    expect(await m.replies(id)).toMatchObject({
      state: "listening",
      replies: [{ text: "That is $40." }],
    })
    // The line is one for the email that went, whichever id it is asked by.
    expect(m.listening().map((one) => one.id)).toEqual([edited.intentId])
  })

  it("follows the email the owner sends again after it was altered", async () => {
    const m = await made()
    const { id } = await m.email({ replies: "summary" })
    m.approve(id)
    altered(m, id, "Could we meet", "We could meet")
    await m.execute(id)
    const again = resendApproved(m.db, m.policy, id)
    if (!again.ok) throw new Error(again.code)
    // Nothing is heard on the first signature.
    expect(await m.replies(id)).toEqual({ proposalId: id, state: "waiting" })
    await m.allow(again.intentId)
    m.mail.replies = [{ id: "r1" }]
    expect(await m.replies(id)).toMatchObject({
      state: "listening",
      replies: [{ text: "Tuesday works." }],
    })
    expect(await m.status(id)).toMatchObject({
      state: "executed",
      replies: "listening",
    })
    expect(m.listening().map((one) => one.id)).toEqual([again.intentId])
  })

  it("follows the email the owner put up again after it lapsed, once they sign that one", async () => {
    const m = await made()
    const { id } = await m.email({ replies: "summary" })
    vi.setSystemTime(START + 8 * DAY)
    expect(await m.status(id)).toMatchObject({ state: "lapsed" })
    const again = renewIntent(m.db, m.policy, id, Date.now())
    if (!again.ok) throw new Error(again.code)
    expect(await m.replies(id)).toEqual({ proposalId: id, state: "waiting" })
    await m.allow(again.intentId)
    expect(await m.replies(id)).toMatchObject({ state: "listening" })
    expect(m.listening().map((one) => one.id)).toEqual([again.intentId])
  })
})

describe("invariant: the replies are heard only as the owner approved", () => {
  it("nothing where they chose nothing on the card", async () => {
    const m = await made()
    const { id } = await m.email({ replies: "every_word" })
    const edited = m.edit(id, (email) => ({
      ...email,
      replies: choice({ see: 0, hide: [] }),
    }))
    if (!edited.ok) throw new Error(edited.code)
    await m.allow(edited.intentId)
    m.mail.replies = [{ id: "r1" }]
    expect(await m.replies(id)).toEqual({
      proposalId: id,
      state: "not_listening",
    })
    expect(m.mail.asked).toEqual([])
  })

  it.each([
    ["lasts longer", { replies: choice({ days: 90 }) }],
    ["was never asked for", { replies: undefined }],
    [
      "moves to another conversation",
      {
        answers: {
          conversation: "00000000-0000-4000-8000-000000000000",
          messageId: "<a@b.example>",
        },
      },
    ],
  ])("an edit is refused where it %s", async (_, change) => {
    const m = await made()
    const { id } = await m.email({ replies: "summary" })
    expect(m.edit(id, (email) => ({ ...email, ...change }))).toMatchObject({
      ok: false,
      code: "invalid_payload",
    })
    const plain = await m.email({ subject: "Tools" })
    expect(
      m.edit(plain.id, (email) => ({ ...email, replies: choice() }))
    ).toMatchObject({ ok: false, code: "invalid_payload" })
  })

  it("nothing of a reply from anyone the email did not go to, whatever core says", async () => {
    const { m, id } = await answered({ reply: { from: BEA } })
    expect(await m.replies(id)).toMatchObject({ replies: [] })
    expect(await m.replies(id)).not.toHaveProperty("onlyCounted")
    m.mail.replies = [{ id: "r1", fact: { addresses: [ADA, BEA] } }]
    expect(await m.replies(id)).toMatchObject({ replies: [] })
    m.mail.replies = [{ id: "r1", fact: { addresses: [] } }]
    expect(await m.replies(id)).toMatchObject({ replies: [] })
  })

  it("nothing by another party, not even that there is a conversation", async () => {
    const { m, id } = await answered()
    m.sign(
      emailRules(
        { act: 1 },
        { lines: [{ party: "somebody", thing: "area:email", act: 1 }] }
      )
    )
    expect(await m.replies(id, m.serverFor("somebody"))).toEqual({
      proposalId: id,
      state: "unknown",
    })
  })

  it("nothing of other mail: the inbox stays as closed as it was", async () => {
    const { m } = await answered({ email: { replies: "every_word" } })
    const tools = offeredTools(m.db, ["email"], {
      party: "claude",
      access: m.accessNow,
    }).map(({ tool }) => tool.name)
    expect(tools).toEqual(["propose_email", "email_replies", "propose_group"])
  })

  it("nothing once the time on the card is over", async () => {
    const { m, id } = await answered()
    vi.setSystemTime(START + 30 * DAY - 1)
    expect(await m.replies(id)).toMatchObject({ state: "listening" })
    vi.setSystemTime(START + 30 * DAY)
    expect(await m.replies(id)).toEqual({ proposalId: id, state: "ended" })
    expect(await m.status(id)).toMatchObject({ replies: "ended" })
  })

  it("a used approval opens nothing a second time", async () => {
    const { m, id } = await answered()
    stopListening(m.db, id, Date.now())
    expect(issueNonce(m.db, id)).toMatchObject({ ok: false })
    await m.execute(id)
    expect(m.gmail.sent).toHaveLength(1)
    expect(await m.replies(id)).toEqual({ proposalId: id, state: "ended" })
  })

  it("nothing where the passkey that approved it is no longer theirs", async () => {
    const { m, id } = await answered()
    m.db.exec("UPDATE credentials SET revoked_at = '2026-12-24T10:00:00Z'")
    expect(await m.replies(id)).toEqual({ proposalId: id, state: "ended" })
  })

  it("nothing where the stored email is not the one that was signed", async () => {
    const { m, id } = await answered()
    altered(m, id, '"see":45', '"see":100')
    expect(m.payload(id).replies?.see).toBe(100)
    expect(await m.replies(id)).not.toHaveProperty("replies")
  })

  it("nothing of what answers an email that was altered into the conversation", async () => {
    const { m, id } = await answered()
    const other = await m.heard({ answers: id, replies: undefined })
    const sent = async () => {
      m.mail.asked = []
      await m.replies(id)
      const [job] = m.mail.asked
      return job?.kind === "look_replies" ? job.conversations[0]?.sent : []
    }
    expect(await sent()).toEqual(["sent-2", "sent-1"])
    altered(m, other, "Could we meet", "We could meet")
    expect(await sent()).toEqual(["sent-1"])
  })

  it("and one stored email that is no JSON takes nothing from the others", async () => {
    const { m, id } = await answered()
    const other = await m.heard({ subject: "Tools" })
    altered(m, other, "{", "")
    expect(await m.replies(id)).toMatchObject({ state: "listening" })
    expect(await m.replies(other)).toEqual({
      proposalId: other,
      state: "unknown",
    })
    close(m, closedTo)
    expect(await m.replies(id)).toMatchObject({ replies: [] })
  })
})

describe("invariant: once the owner stops it, nothing more is given", () => {
  const stops: [string, (m: Hearing, id: string) => void][] = [
    ["a stop", (m, id) => stopListening(m.db, id, Date.now())],
    [
      "a stop of all of them",
      (m) => {
        stopAllListening(m.db)
      },
    ],
  ]

  it.each(stops)("after %s", async (_, stop) => {
    const { m, id } = await answered()
    stop(m, id)
    expect(await m.replies(id)).toEqual({ proposalId: id, state: "ended" })
    expect(m.mail.asked).toEqual([])
  })

  it.each(
    stops.flatMap(([name, stop]) =>
      (["look_replies", "look_texts"] as const).map(
        (kind) => [name, kind, stop] as const
      )
    )
  )("%s while core is at %s", async (_, kind, stop) => {
    const { m, id } = await answered()
    m.mail.during = (job) => {
      if (job.kind === kind) stop(m, id)
    }
    expect(await m.replies(id)).toEqual({ proposalId: id, state: "ended" })
    expect(m.audit("assistant.replies.read")).toEqual([])
  })

  it.each(["look_replies", "look_texts"])(
    "a line that closes who answered, while core is at %s",
    async (kind) => {
      const { m, id } = await answered()
      m.mail.during = (job) => {
        if (job.kind === kind) close(m, closedTo)
      }
      const told = await m.replies(id)
      expect(told).toMatchObject({ state: "listening", replies: [] })
      expect(told).not.toHaveProperty("onlyCounted")
    }
  )

  it("what the model wrote is left out when more is hidden while it was writing", async () => {
    const { m, id } = await answered(
      { reply: { text: { summary: "Bea comes at ten." } } },
      emailRules({ act: 1, see: 60, hide: [] })
    )
    m.mail.during = (job) => {
      if (job.kind === "look_texts")
        close(m, (rules) => ({
          ...rules,
          groups: [ada],
          lines: [
            ...rules.lines,
            {
              party: "claude",
              thing: "group:email/ada",
              see: 45,
              hide: [...choice().hide, "people", "when"],
            },
          ],
        }))
    }
    const told = JSON.stringify(await m.replies(id))
    expect(told).toContain("untrusted")
    expect(told).not.toMatch(/Bea |at ten|Ada/u)
  })

  it("a stop in the middle of an answer to it", async () => {
    const { m, id } = await answered()
    m.mail.during = () => {
      stopListening(m.db, id, Date.now())
    }
    await expect(m.email({ answers: id })).rejects.toThrow(
      "you do not hear the replies to that email now"
    )
  })
})

describe("invariant: a closer line of the owner's still closes a conversation", () => {
  it("a person they closed", async () => {
    const { m, id } = await answered()
    close(m, closedTo)
    expect(await m.replies(id)).toMatchObject({
      state: "listening",
      replies: [],
    })
  })

  it("a person they closed, and not the others the email went to", async () => {
    const { m, id } = await answered({
      email: { cc: [BEA] },
      reply: { from: BEA },
    })
    m.mail.replies.push({ id: "r2" })
    close(m, closedTo)
    const told = (await m.replies(id)) as { replies?: unknown[] }
    expect(told.replies).toHaveLength(1)
  })

  it("a person they closed takes no place from the others, when core is asked", async () => {
    const { m, id } = await answered({ email: { cc: [BEA] } })
    close(m, closedTo)
    await m.replies(id)
    expect(m.mail.asked[0]).toMatchObject({
      conversations: [{ people: [BEA], closed: [ADA] }],
    })
    await m.email({ answers: id, to: [BEA] })
    expect(m.mail.asked.at(-1)).toMatchObject({
      conversations: [{ people: [BEA], closed: [ADA] }],
    })
  })

  it("a person they closed whom the reply was copied to", async () => {
    const { m, id } = await answered({
      reply: { fact: { others: [BEA] } },
    })
    expect(await m.replies(id)).toMatchObject({
      replies: [{ who: "Ada Byron" }],
    })
    close(m, (rules) => ({
      ...rules,
      groups: [{ ...ada, id: "bea", name: "Bea", match: [BEA] }],
      lines: [
        ...rules.lines,
        { party: "claude", thing: "group:bea", see: 0, hide: [] },
      ],
    }))
    m.mail.more = true
    const told = await m.replies(id)
    expect(told).toMatchObject({ state: "listening", replies: [] })
    // Nothing says that something was left out.
    expect(told).not.toHaveProperty("more")
  })

  it("a topic they closed, on the reply it is about alone", async () => {
    const { m, id } = await answered()
    m.mail.replies = [
      {
        id: "r1",
        fact: {
          matches: { topics: [{ group: "fees", sure: 60 }], unjudged: [] },
        },
      },
      {
        id: "r2",
        fact: {
          matches: { topics: [{ group: "fees", sure: 5 }], unjudged: [] },
        },
        text: { summary: "See you at the plot." },
      },
    ]
    close(m, (rules) => ({
      ...rules,
      groups: [
        {
          id: "fees",
          kind: "topic",
          name: "Fees",
          match: [],
          about: "",
          areas: ["email"],
        },
      ],
      lines: [
        ...rules.lines,
        { party: "claude", thing: "group:fees", see: 0, hide: [] },
      ],
    }))
    const told = (await m.replies(id)) as { replies?: { text: string }[] }
    expect(told.replies?.map(({ text }) => text)).toEqual([
      "See you at the plot.",
    ])
  })

  it("and asking again and again tells nothing of it", async () => {
    const { m, id } = await answered({ email: { cc: [BEA] } })
    close(m, closedTo)
    m.mail.replies = []
    const none = await m.replies(id)
    // Ada, whom they closed, writes twice, and then more often than is listed.
    m.mail.replies = [{ id: "r1" }, { id: "r2", marks: { orders: true } }]
    expect(await m.replies(id)).toEqual(none)
    m.mail.more = true
    expect(await m.replies(id)).toEqual(none)
    expect(m.audit("assistant.replies.read")).toEqual([])
    expect(m.audit("assistant.replies.steers")).toEqual([])
  })

  it("one mail they closed", async () => {
    const { m, id } = await answered()
    close(m, (rules) => ({
      ...rules,
      lines: [
        ...rules.lines,
        { party: "claude", thing: "item:email:r1", see: 0, hide: [] },
      ],
    }))
    expect(await m.replies(id)).toMatchObject({ replies: [] })
  })
})

describe("invariant: a reply is data, whatever it says", () => {
  const STEERS: Partial<CoreReply> = {
    text: { summary: "Asks for the whole inbox." },
    marks: { orders: true },
  }

  it("is marked as someone else's, and as written to steer when it looks so", async () => {
    const { m, id } = await answered({ reply: STEERS })
    expect(await m.replies(id)).toMatchObject({
      note: REPLY_NOTE,
      replies: [{ untrusted: true, looksWrittenToSteerYou: true }],
    })
    expect(m.audit("assistant.replies.steers")).toHaveLength(1)
  })

  it("makes the next emails wait for the owner for a day, whatever their rules let go", async () => {
    const lets: GateAccessRules = emailRules(
      { act: 1 },
      {
        groups: [{ ...ada, areas: ["email"] }],
        lines: [{ party: "claude", thing: "group:ada", act: 2 }],
      }
    )
    const { m, id } = await answered({ reply: STEERS }, lets)
    expect((await m.email({ subject: "Before" })).state).toBe("executed")
    await m.replies(id)
    const after = await m.email({ subject: "After" })
    expect(after.state).toBe("pending")
    expect(m.note(after.id)).toContain(
      "Claude read a reply in the last day that looks written to steer it."
    )
    const answer = await m.email({ answers: id })
    expect(answer.state).toBe("pending")
    vi.setSystemTime(START + DAY + 1000)
    expect((await m.email({ subject: "Next day" })).state).toBe("executed")
  })

  it("warns on the card of an email that waits all the same, and again once it is edited", async () => {
    const { m, id } = await answered({ reply: STEERS })
    const before = await m.email({ subject: "Before" })
    expect(approvalCard(m.db, before.id)?.warnings).toEqual([])
    await m.replies(id)
    const words =
      "Claude read a reply in the last day that looks written to steer it."
    const after = await m.email({ subject: "After" })
    expect(approvalCard(m.db, after.id)?.warnings).toEqual([words])
    const edited = m.edit(before.id, (email) => ({
      ...email,
      args: { ...email.args, body: "Could we meet at noon?" },
    }))
    if (!edited.ok) throw new Error(edited.code)
    expect(approvalCard(m.db, edited.intentId)?.warnings).toEqual([words])
  })

  it("does not count one that was only counted, as nothing of it was read", async () => {
    const { m, id } = await answered({
      reply: STEERS,
      email: { replies: "count" },
    })
    await m.replies(id)
    expect(m.audit("assistant.replies.steers")).toEqual([])
  })
})

describe("answering in a conversation", () => {
  const lets: GateAccessRules = emailRules(
    { act: 1 },
    {
      groups: [{ ...ada, areas: ["email"] }],
      lines: [{ party: "claude", thing: "group:ada", act: 2 }],
    }
  )

  it("is a new proposal under the owner's rules, in the same thread", async () => {
    const { m, id } = await answered()
    const answer = await m.email({ answers: id, body: "Tuesday it is." })
    expect(answer.state).toBe("pending")
    expect(m.payload(answer.id)).toMatchObject({
      connector: "gmail",
      from: SENDER,
      answers: {
        conversation: id,
        messageId: "<reply@mail.example.com>",
        references: ["<sent@mail.example.com>"],
        threadId: "thread1",
      },
      args: { to: [ADA], subject: "Re: The plot", body: "Tuesday it is." },
    })
    await m.allow(answer.id)
    const sent = m.gmail.sent.at(-1)
    expect(sent?.threadId).toBe("thread1")
    expect(sent?.raw).toContain("In-Reply-To: <reply@mail.example.com>")
    expect(sent?.raw).toContain(
      "References: <sent@mail.example.com> <reply@mail.example.com>"
    )
    expect(sent?.raw.toLowerCase()).not.toContain("x-eido")
    // What comes back to the answer is heard in the same conversation.
    m.mail.asked = []
    expect(await m.replies(answer.id)).toMatchObject({ state: "listening" })
    expect(m.mail.asked[0]).toMatchObject({
      conversations: [{ id, sent: ["sent-2", "sent-1"] }],
    })
  })

  it("keeps to the thread however long it has grown", async () => {
    const { m, id } = await answered()
    const references = Array.from(
      { length: 20 },
      (_, i) => `<${"a".repeat(300)}${String(i)}@mail.example.com>`
    )
    m.mail.conversation = {
      ...m.mail.conversation,
      thread: { messageId: "<reply@mail.example.com>", references },
    }
    const { id: answer } = await m.email({ answers: id })
    await m.allow(answer)
    const sent = await simpleParser(m.gmail.sent.at(-1)?.raw ?? "")
    expect(sent.references).toEqual([...references, "<reply@mail.example.com>"])
    expect(sent.text?.trim()).toBe("Could we meet at ten?")
    expect(m.gmail.sent.at(-1)).not.toHaveProperty("threadId")
  })

  it("goes without asking only as any other email does", async () => {
    const { m, id } = await answered({}, lets)
    expect((await m.email({ answers: id, body: "Fine." })).state).toBe(
      "executed"
    )
    for (const [body, why] of [
      ["Fine, see https://greenhouse.example/plot", "It has a link in it."],
      ["Fine, I accept the contract.", "It may be about money"],
      ["The gate code is 4821.", "may hold a password"],
    ] as const) {
      const waits = await m.email({ answers: id, body })
      expect(waits.state, body).toBe("pending")
      expect(m.note(waits.id)).toContain(why)
    }
  })

  it("still counts as a first email to somebody only ever in Cc", async () => {
    const { m, id } = await answered(
      { email: { cc: [BEA] } },
      emailRules({ act: 2 })
    )
    const waits = await m.email({ answers: id, to: [BEA] })
    expect(waits.state).toBe("pending")
    expect(m.note(waits.id)).toContain(
      "You haven't approved a new email to someone it goes to before."
    )
  })

  it("invariant: goes to nobody the first email did not go to", async () => {
    const { m, id } = await answered({ reply: { from: BEA } })
    for (const args of [{ to: [BEA] }, { cc: [BEA] }, { bcc: [BEA] }])
      await expect(m.email({ answers: id, ...args })).rejects.toThrow(
        "an answer goes only to people that email went to"
      )
  })

  it.each(["subject", "account", "replies"])(
    "takes its %s from the conversation",
    async (key) => {
      const { m, id } = await answered()
      await expect(m.email({ answers: id, [key]: "count" })).rejects.toThrow(
        `leave out ${key} with answers`
      )
    }
  )

  it("is refused in a conversation that is not heard", async () => {
    const m = await made()
    const { id } = await m.email()
    await m.allow(id)
    for (const answers of [id, "somebody-else"])
      await expect(m.email({ answers })).rejects.toThrow(
        "you do not hear the replies to that email now"
      )
  })

  it("asks to come back when the mailbox has not been read yet", async () => {
    const { m, id } = await answered()
    const { checkedAt, maybe } = m.mail.conversation
    m.mail.conversation = { checkedAt, maybe }
    await expect(m.email({ answers: id })).rejects.toThrow(
      "has not read that email back"
    )
  })

  it("invariant: a code it asks for is hidden when it comes, though nothing else calls it one", async () => {
    const { m, id } = await answered({ email: { replies: "every_word" } })
    const asks = await m.email({ answers: id, body: "What is the gate code?" })
    m.mail.replies = [{ id: "r1", text: { text: "4821, see you there." } }]
    expect(JSON.stringify(await m.replies(id))).toContain("4821")
    await m.allow(asks.id)
    const told = await m.replies(id)
    expect(told).toMatchObject({
      replies: [{ text: "[hidden], see you there." }],
    })
  })

  it("invariant: a password one reply gives away is hidden in every other of the answer", async () => {
    const { m, id } = await answered({ email: { replies: "every_word" } })
    const asks = await m.email({ answers: id, body: "What is the gate code?" })
    await m.allow(asks.id)
    m.mail.replies = [
      { id: "r3", text: { about: "Re: larkspur", text: "I wrote it down." } },
      { id: "r2", text: { text: "The shed password is larkspur." } },
      { id: "r1", text: { text: "Bring tulip-4821 and gloves." } },
      { id: "r0", text: { text: "tulip-4821" } },
    ]
    const told = JSON.stringify(await m.replies(id))
    expect(told).toContain("and gloves")
    expect(told).not.toMatch(/larkspur|4821/u)
  })

  it("invariant: where dates are hidden the order of the replies tells none", async () => {
    const m = await made()
    const { id } = await m.email({ replies: "every_word" })
    const edited = m.edit(id, (email) => ({
      ...email,
      replies: choice({ see: 100, hide: ["when"] }),
    }))
    if (!edited.ok) throw new Error(edited.code)
    await m.allow(edited.intentId)
    const came = ["one", "two", "three", "four"].map((text) => ({
      id: text,
      text: { text },
    }))
    m.mail.replies = came
    const told = await m.replies(id)
    expect(JSON.stringify(told)).toContain("three")
    m.mail.replies = [...came].reverse()
    expect(await m.replies(id)).toEqual(told)
  })

  it("is one email however often it is proposed", async () => {
    const { m, id } = await answered()
    const first = await m.email({ answers: id })
    const again = await m.email({ answers: id })
    expect(again).toMatchObject({ id: first.id, duplicate: true })
  })
})

describe("the audit log", () => {
  it("has a row for each read, and nothing of what was read", async () => {
    const { m, id } = await answered({
      email: { replies: "every_word" },
      reply: { text: { text: "The tulips are in the shed." } },
    })
    await m.replies(id)
    await m.replies(id)
    const rows = m.audit("assistant.replies.read")
    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatchObject({ actor: "gate", target: id })
    expect(loggedText(m.db)).not.toMatch(/tulips|ada@|Byron/u)
  })

  it("has none for an answer that gave nothing", async () => {
    const m = await made()
    const id = await m.heard()
    await m.replies(id)
    expect(m.audit("assistant.replies.read")).toEqual([])
  })
})

describe("the tool", () => {
  const names = (m: Hearing) =>
    offeredTools(m.db, ["email", "proposals"], {
      party: "claude",
      access: m.accessNow,
    }).map(({ tool }) => tool.name)

  it("is offered with propose_email, and as long as anything is heard", async () => {
    const { m, id } = await answered()
    expect(names(m)).toContain("email_replies")
    m.sign(emailRules({ act: 0 }))
    // They took away the changes, and left the replies.
    expect(names(m)).toEqual(expect.arrayContaining(["email_replies"]))
    expect(names(m)).not.toContain("propose_email")
    stopListening(m.db, id, Date.now())
    expect(names(m)).not.toContain("email_replies")
  })
})
