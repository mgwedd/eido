import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { AccessHide, KnownPerson } from "@eido/schemas"
import { fakePeople } from "../stand-ins/reader.test-support"
import type { ReaderPeople } from "../stand-ins/types"
import { ADA, emailRules, hearing } from "./replies.test-support"
import type { CoreReply, Hearing } from "./replies.test-support"

// Hearing the replies to an email (ADR 0026) that names people by their stand-ins (ADR 0025), and
// answering them. Whoever is behind a stand-in is in the mail that comes back, so nothing an answer
// says may tell who that is, whatever the party guessed. Every person is made up.

const START = Date.parse("2026-12-24T10:00:00.000Z")
const DANA = { address: "dana@yard.example", name: "Dana Whitlock" }
const DIRK = { address: "dirk@yard.example", name: "Dirk Whitby" }
const D = "[Person KQR13]"
const NAMED = /dana|whitlock|dirk|whitby|yard\.example/iu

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

type Options = {
  who?: KnownPerson
  hide?: AccessHide[]
  see?: number
  act?: 1 | 2
  people?: ReaderPeople
}
/** A gate where all mail is open but for `hide`, and the first stand-in stands for `who`. */
async function made({
  who = DANA,
  hide = [],
  see = 100,
  act = 1,
  people,
}: Options = {}) {
  current?.cleanup()
  return (current = await hearing(
    emailRules({ act, see, hide }),
    people ?? fakePeople([who])
  ))
}

/** A reply from this person, as core reports it. */
const from = (
  { address = "", name = "" }: KnownPerson,
  about: string,
  text: string,
  id = "r1"
): CoreReply => ({
  id,
  from: address,
  fact: { titled: about, length: text.length },
  text: {
    who: name,
    names: [name],
    people: [{ address, name, who: true }],
    about,
    text,
    summary: `${name} says: ${text}`,
    when: "2026-12-24T11:00:00Z",
  },
})

const EMAIL = { to: [D], subject: `Fence panel, ${D}`, body: `Hi ${D}, ten?` }
const repliesIn = (heard: Record<string, unknown>) =>
  heard["replies"] as Record<string, unknown>[]

describe("the replies to an email with stand-ins", () => {
  it("invariant: name nobody, where other mail shows names", async () => {
    for (const replies of ["count", "summary", "every_word"]) {
      const m = await made()
      const id = await m.heard({ ...EMAIL, replies })
      expect(m.payload(id).args.to).toEqual([DANA.address])
      m.mail.replies = [
        from(DANA, "Re: Fence panel, Dana Whitlock", "Ten is fine. Dana"),
      ]
      const heard = await m.replies(id)
      expect(JSON.stringify(heard)).not.toMatch(NAMED)
      if (replies === "count") {
        expect(heard).toMatchObject({ onlyCounted: 1 })
        continue
      }
      expect(repliesIn(heard)).toMatchObject([
        {
          untrusted: true,
          who: "[hidden]",
          about: "Re: Fence panel, [hidden]",
        },
      ])
      expect(JSON.stringify(heard)).toContain("is fine")
      expect(m.mail.asked.at(-1)).toMatchObject({
        kind: "look_texts",
        items: [{ own: true }],
      })
      expect(m.mail.asked[0]).toHaveProperty("apart")
    }
  })

  it("invariant: read the same whoever is behind the stand-in, with a guess at the name in the email", async () => {
    for (const hide of [[], ["people", "contact"]] satisfies AccessHide[][]) {
      const heard = async (who: KnownPerson) => {
        const m = await made({ who, hide })
        const id = await m.heard({
          ...EMAIL,
          body: `Hi ${D}, is Dana Whitlock your name?\nThe password is ${D}`,
          replies: "every_word",
        })
        m.mail.replies = [
          from(
            who,
            `Re: Fence panel, ${who.name ?? ""}`,
            `Ten is fine.\n> Hi ${who.name ?? ""}, is Dana Whitlock your name?`
          ),
        ]
        return { ...(await m.replies(id)), proposalId: "" }
      }
      const right = await heard(DANA)
      expect(right).toEqual(await heard(DIRK))
      expect(JSON.stringify(right)).not.toMatch(NAMED)
      expect(repliesIn(right)).toMatchObject([
        { who: hide.length === 0 ? "[hidden]" : D },
      ])
    }
  })

  it("invariant: leave out one with another subject, as other tools show whom that is from", async () => {
    const m = await made()
    const id = await m.heard(EMAIL)
    m.mail.replies = [from(DANA, "The panel", "Ten is fine.")]
    const heard = await m.replies(id)
    expect(heard).toMatchObject({ replies: [], mayHaveMore: true })
    expect(JSON.stringify(heard)).not.toContain("Ten")

    const plain = await m.heard({ to: [DANA.address], subject: "The gate" })
    expect(repliesIn(await m.replies(plain))).toMatchObject([
      { who: "Dana Whitlock", about: "The panel" },
    ])
  })

  it("invariant: hide no name elsewhere that the email calls a password", async () => {
    const m = await made()
    const id = await m.heard({ ...EMAIL, body: `The wifi password is ${D}` })
    const plain = await m.heard({ to: [ADA], subject: "The gate" })
    m.mail.replies = [
      {
        ...from(
          { address: ADA, name: "Ada" },
          "Re: The gate",
          "Ask Dana Whitlock."
        ),
      },
    ]
    const { structuredContent } = await m.call("email_replies", {
      proposalIds: [id, plain],
    })
    expect(JSON.stringify(structuredContent)).toContain("Ask Dana Whitlock.")
  })

  it("invariant: give no stand-in for someone the party wrote to by address", async () => {
    const m = await made({ hide: ["people", "contact"] })
    const id = await m.heard({ to: [DANA.address], subject: "The gate" })
    expect(m.payload(id).replies?.hide).toContain("people")
    m.mail.replies = [from(DANA, "Re: The gate", "It is for Dana Whitlock")]
    const heard = await m.replies(id)
    expect(repliesIn(heard)).toMatchObject([{ who: "[hidden]" }])
    expect(JSON.stringify(heard)).not.toMatch(NAMED)
    expect(JSON.stringify(heard)).not.toContain("KQR")
    // Under another subject other tools show the same mail with the stand-in.
    m.mail.replies = [from(DANA, "Another subject", "Ten is fine.")]
    expect(await m.replies(id)).toMatchObject({
      replies: [],
      mayHaveMore: true,
    })
  })

  it("invariant: leave out one under the subject of another conversation, whichever names somebody", async () => {
    // By address here, and by stand-in under the other subject.
    for (const hide of [[], ["people", "contact"]] satisfies AccessHide[][])
      for (const body of ["Ten?", `Is ${D} there?`]) {
        const m = await made({ hide })
        await m.heard(EMAIL)
        const plain = await m.heard({
          to: [DANA.address],
          subject: "The gate",
          body,
        })
        m.mail.replies = [
          from(DANA, "Re: Fence panel, Dana Whitlock", "Ten is fine."),
        ]
        const heard = await m.replies(plain)
        expect(heard).toMatchObject({ replies: [], mayHaveMore: true })
      }
    // And the other way round, with people hidden in the replies alone.
    const m = await made()
    const { id } = await m.email({ ...EMAIL, replies: "every_word" })
    const edited = m.edit(id, (email) => ({
      ...email,
      replies: { ...email.replies, hide: ["people", "contact"] },
    }))
    if (!edited.ok) throw new Error(edited.code)
    await m.allow(edited.intentId)
    await m.heard({ to: [DANA.address], subject: "The gate" })
    m.mail.replies = [from(DANA, "Re: The gate", "Ten is fine.")]
    expect(await m.replies(id)).toMatchObject({
      state: "listening",
      replies: [],
      mayHaveMore: true,
    })
  })

  it("invariant: leave out one under another subject where only some mail hides people", async () => {
    const m = await made()
    const id = await m.heard({ to: [DANA.address], subject: "The gate" })
    m.mail.replies = [from(DANA, "Another subject", "Ten is fine.")]
    expect(repliesIn(await m.replies(id))).toHaveLength(1)
    m.sign(
      emailRules(
        { act: 1, see: 100, hide: [] },
        {
          groups: [
            {
              id: "garden",
              kind: "topic",
              name: "Garden",
              match: [],
              about: "Gardens",
              areas: ["email"],
            },
          ],
          lines: [
            {
              party: "claude",
              thing: "group:garden",
              see: 100,
              hide: ["people", "contact"],
            },
          ],
        }
      )
    )
    expect(await m.replies(id)).toMatchObject({
      replies: [],
      mayHaveMore: true,
    })
  })

  it("invariant: leave out one where only lines together hide people", async () => {
    const m = await made()
    const id = await m.heard({ to: [DANA.address], subject: "The gate" })
    const line = (thing: string, see: number, hide: AccessHide[] = []) => ({
      party: "claude",
      thing,
      see,
      hide,
    })
    m.sign(
      emailRules(
        { act: 1, see: 0, hide: [] },
        {
          groups: [
            {
              id: "garden",
              kind: "topic",
              name: "Garden",
              match: [],
              about: "Gardens",
              areas: ["email"],
            },
            {
              id: "bulk",
              kind: "sender",
              name: "Automatic mail",
              match: ["bulk"],
              about: "",
              areas: [],
            },
          ],
          lines: [
            line("group:garden", 100),
            line("group:bulk", 100, ["people", "contact"]),
          ],
        }
      )
    )
    const away = from(DANA, "Away until Monday", "Ten is fine.")
    m.mail.replies = [
      {
        ...away,
        fact: {
          ...away.fact,
          senderKinds: ["bulk"],
          matches: { topics: [{ group: "garden", sure: 100 }], unjudged: [] },
        },
      },
    ]
    expect(await m.replies(id)).toMatchObject({
      replies: [],
      mayHaveMore: true,
    })
  })

  it("invariant: give no stand-in where the owner gave an email with one the subject of another", async () => {
    const m = await made({ hide: ["people", "contact"] })
    const { id } = await m.email({ ...EMAIL, replies: "every_word" })
    const edited = m.edit(id, (email) => ({
      ...email,
      args: { ...email.args, subject: "The gate" },
    }))
    if (!edited.ok) throw new Error(edited.code)
    await m.allow(edited.intentId)
    const plain = await m.heard({ to: [DANA.address], subject: "The gate" })
    m.mail.replies = [from(DANA, "Re: The gate", "Ten is fine.")]
    for (const one of [id, plain])
      expect(repliesIn(await m.replies(one))).toMatchObject([
        { who: "[hidden]" },
      ])
  })

  it("give one under another subject where no other tool shows mail", async () => {
    const m = await made({ see: 0, hide: ["people", "contact"] })
    const id = await m.heard({ to: [DANA.address], subject: "The gate" })
    m.mail.replies = [from(DANA, "Another subject", "Ten is fine.")]
    expect(repliesIn(await m.replies(id))).toHaveLength(1)
  })

  it("invariant: say of no other mail that it may be an answer, as that goes by the addresses", async () => {
    const m = await made()
    m.mail.conversation = { ...m.mail.conversation, maybe: true }
    const id = await m.heard(EMAIL)
    expect(await m.replies(id)).not.toHaveProperty("mayHaveMore")
    // Nor in a conversation of the same name with somebody the party guesses it is.
    const guess = await m.heard({
      to: [DANA.address],
      subject: "Fence panel, my friend",
    })
    expect(await m.replies(guess)).not.toHaveProperty("mayHaveMore")
    const other = await m.heard({ to: [DANA.address], subject: "The gate" })
    expect(await m.replies(other)).toMatchObject({ mayHaveMore: true })
  })
})

describe("an answer in a conversation with stand-ins", () => {
  /** A conversation the party hears, begun by stand-in, and one reply to it. */
  async function begun(options: Options = {}) {
    const m = await made(options)
    const id = await m.heard(EMAIL)
    const { name = "" } = options.who ?? DANA
    m.mail.replies = [
      from(options.who ?? DANA, `Re: Fence panel, ${name}`, "Ten is fine."),
    ]
    return { m, id }
  }
  const row = (m: Hearing, id: string) =>
    m.db
      .prepare("SELECT wording, written, filled_in FROM intents WHERE id = ?")
      .get(id)

  it("goes to whom that email was to, under its subject, and is one with stand-ins too", async () => {
    // Every email may go unasked, but not one that eido filled somebody in on.
    const { m, id } = await begun({ act: 2 })
    const answer = await m.email({ answers: id, body: "See you then." })
    expect(answer).toMatchObject({ state: "pending" })
    expect(m.payload(answer.id).args).toMatchObject({
      to: [DANA.address],
      subject: "Re: Fence panel, Dana Whitlock",
    })
    expect(JSON.stringify(answer)).not.toMatch(NAMED)
    expect(row(m, answer.id)?.["wording"]).not.toBeNull()
    expect(String(row(m, answer.id)?.["filled_in"])).toContain(DANA.address)
    // The same words are the same answer, and those of an email to the address are not.
    expect(await m.email({ answers: id, body: "See you then." })).toMatchObject(
      {
        id: answer.id,
        duplicate: true,
      }
    )
    await m.allow(answer.id)
    const heard = await m.replies(answer.id)
    expect(heard).toMatchObject({ state: "listening", replies: [{}] })
    expect(JSON.stringify(heard)).not.toMatch(NAMED)
  })

  it("invariant: is refused in the same words for an address, right or wrong, and for a stand-in", async () => {
    const { m, id } = await begun()
    const refusal = async (args: Record<string, unknown>, answers = id) => {
      const reply = await m.call("propose_email", {
        answers,
        body: "See you then.",
        ...args,
      })
      expect(reply.isError).toBe(true)
      return reply.content[0]?.text
    }
    const said = await refusal({ to: [DANA.address] })
    expect(said).toContain("leave out to, cc and bcc")
    expect(await refusal({ to: [DIRK.address] })).toBe(said)
    expect(await refusal({ to: [D] })).toBe(said)
    expect(await refusal({ cc: [DANA.address] })).toBe(said)
    // Nor does a conversation begun by address say whether a stand-in is somebody on it.
    for (const to of [DANA.address, DIRK.address]) {
      const plain = await m.heard({ to: [to], subject: `To ${to}` })
      expect(await refusal({ to: [D] }, plain)).toBe(said)
    }
  })

  it("invariant: is called the same whoever it is to, however long the subject", async () => {
    const subject = `${"Fence ".repeat(22)}${D}`
    const long = {
      ...DANA,
      name: "Dana Whitlock of the Very Long Yard Company",
    }
    const reads = async (who: KnownPerson) => {
      const m = await made({ who })
      const id = await m.heard({ ...EMAIL, subject })
      const answer = await m.email({ answers: id, body: "See you then." })
      await m.allow(answer.id)
      m.mail.replies = [from(who, m.payload(answer.id).args.subject, "Yes.")]
      return repliesIn(await m.replies(id))
    }
    const short = await reads(DIRK)
    expect(short).toEqual(await reads(long))
    expect(short).toHaveLength(1)
  })

  it("hides who writes from then on, when only the answer names somebody", async () => {
    const m = await made()
    const id = await m.heard({ to: [ADA], subject: "The gate" })
    const ada = { address: ADA, name: "Ada Byron" }
    m.mail.replies = [from(ada, "Re: The gate", "Fine.")]
    expect(repliesIn(await m.replies(id))).toMatchObject([{ who: "Ada Byron" }])
    const answer = await m.email({
      answers: id,
      to: [ADA],
      body: `Then ask ${D} for the key.`,
    })
    expect(m.payload(answer.id).args.body).toContain("Dana Whitlock")
    await m.allow(answer.id)
    m.mail.replies = [from(ada, "Re: The gate", "Dana Whitlock has it.")]
    const heard = await m.replies(id)
    expect(repliesIn(heard)).toMatchObject([
      { who: "[hidden]", about: "Re: The gate" },
    ])
  })

  it("is refused while the table cannot be read, and the replies name nobody", async () => {
    const m = await made()
    const id = await m.heard(EMAIL)
    m.mail.replies = [from(DANA, "Re: Fence panel, Dana Whitlock", "Ten.")]
    const locked = m.serverFor("claude", true)
    expect(JSON.stringify(await m.replies(id, locked))).not.toMatch(NAMED)
    const reply = await m.call(
      "propose_email",
      { answers: id, body: "See you then." },
      locked
    )
    expect(reply.content[0]?.text).toBe("eido cannot look that up right now")
  })
})
