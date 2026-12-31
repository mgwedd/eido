import { ACCESS_DIAL } from "@eido/schemas"
import { afterEach, describe, expect, it } from "vitest"
import type {
  AccessHide,
  GateAccessGroup,
  GateAccessLine,
  GateAccessRules,
} from "@eido/schemas"
import { accessHash, accessState, closeAccess } from "../access/layers"
import { CHAT_A } from "../messages/fake-messages-reader.test-support"
import { sensitiveWords } from "../sensitivity"
import { auditRows, loggedText, setup, signedAccess } from "../test-fixtures"
import type { Setup } from "../test-fixtures"
import { ArgumentError } from "./args"
import {
  FACTS_TIMEOUT_MS,
  look,
  LOOK_MOST,
  MOST_SCANNED,
  TEXT_MOST,
  TEXTS_TIMEOUT_MS,
} from "./look"
import {
  contextOf,
  lookAnswer,
  openConversations,
  reported,
  workOf,
} from "./rules.test-support"
import type { CoreItem } from "./rules.test-support"
import type { ToolResult } from "./types"
import { WorkUnavailable } from "./work"
import type { WorkJob } from "./work"

let current: Setup | undefined
afterEach(() => {
  current?.cleanup()
  current = undefined
})

const item = (
  id: string,
  text: CoreItem["text"] = {},
  fact: Partial<CoreItem["fact"]> = {}
): CoreItem => ({
  fact: {
    id,
    addresses: ["ada@example.com"],
    matches: { topics: [], unjudged: [] },
    sensitive: false,
    length: 900,
    ...fact,
  },
  text: {
    who: "Ada Byron",
    when: "2026-12-20T10:00:00Z",
    about: "The roof",
    text: "The roof is done. The shed is dry.",
    summary: "The roof went well.",
    names: ["Ada Byron"],
    ...text,
  },
})

/** A memory as core knows it: said by the owner, so from nobody, and with no subject. */
const memory = (text: CoreItem["text"]): CoreItem => ({
  fact: {
    id: "m1",
    addresses: [],
    matches: { topics: [], unjudged: [] },
    sensitive: false,
    length: 10,
  },
  text: { names: [], when: "2026-12-20T10:00:00Z", ...text },
})

const line = (
  thing: string,
  see: number,
  hide: AccessHide[] = []
): GateAccessLine => ({ party: "claude", thing, see, hide })
const mail = (see: number, hide: AccessHide[] = []) => ({
  lines: [line("area:email", see, hide)],
})

const group = (extra: Partial<GateAccessGroup>): GateAccessGroup => ({
  id: "g",
  kind: "person",
  name: "Ada",
  match: ["ada@example.com"],
  about: "",
  areas: ["email"],
  ...extra,
})

/** A gate under these rules, whose core holds these items and gives every part it has of each. */
function made(
  rules: Partial<GateAccessRules>,
  items: CoreItem[],
  between?: (s: Setup) => void,
  during: WorkJob["kind"] = "look_texts"
) {
  current?.cleanup()
  const s = setup()
  current = s
  signedAccess(s.db, rules)
  const jobs: WorkJob[] = []
  const work = workOf((job) => {
    jobs.push(job)
    if (job.kind === during) between?.(s)
    return Promise.resolve(
      lookAnswer(items, job, sensitiveWords(s.policy.sensitivity))
    )
  })
  return { s, jobs, context: contextOf(s, { work }) }
}

function value(result: ToolResult): Record<string, unknown> {
  if (result.outcome !== "ok") throw new Error(JSON.stringify(result))
  return result.value
}

const looked = async (
  rules: Partial<GateAccessRules>,
  items: CoreItem[],
  args: Record<string, unknown> = {}
) => value(await look({ area: "email", ...args }, made(rules, items).context))

describe("a line for a kind of sender", () => {
  const rules = (sender: string, area: number, see: number) => ({
    groups: [group({ kind: "sender", match: [sender], areas: [] })],
    lines: [line("area:email", area), line("group:email/g", see)],
  })
  const seen = async (
    area: number,
    see: number,
    senderKinds?: string[],
    kind = "bulk"
  ) =>
    (
      await looked(rules(kind, area, see), [
        item("m1", {}, senderKinds === undefined ? {} : { senderKinds }),
      ])
    )["items"]

  it("goes by what core reports of whoever sent it", async () => {
    expect(await seen(100, 0, ["bulk"])).toEqual([])
    expect(await seen(100, 0, ["written"])).toHaveLength(1)
  })

  it("invariant: closes what core could not tell, and opens nothing for it", async () => {
    expect(await seen(100, 0)).toEqual([])
    expect(await seen(0, 100, undefined, "written")).toEqual([])
    expect(await seen(0, 100, ["written"], "written")).toHaveLength(1)
    expect(await seen(20, 100, ["bulk"])).toEqual(await seen(20, 20, []))
  })
})

describe("which conversations are open", () => {
  it("invariant: gives no text when the owner changed that while core answered", async () => {
    const rules = { lines: [line("area:texts", 100)] }
    const counted = { lines: [line("area:texts", 5)] }
    const chat = item("t1", {}, { addresses: ["+15555550123"] })
    expect(await looked(rules, [chat], { area: "texts" })).toMatchObject({
      items: [{ who: "Ada Byron" }],
    })
    const change = (s: Setup) =>
      openConversations(s.db, { conversations: [CHAT_A] })
    // In the last answer core gives of it, whether that is its text or only that it is there.
    for (const [open, kind] of [
      [rules, "look"],
      [rules, "look_texts"],
      [counted, "look"],
    ] as const) {
      const { context, s } = made(open, [chat])
      const { work } = context
      const changing = {
        ...context,
        work: workOf(async (job, options) => {
          const answer = await work?.ask(job, options)
          if (job.kind === kind) change(s)
          return answer
        }),
      }
      expect(await look({ area: "texts" }, changing), kind).toMatchObject({
        outcome: "failed",
      })
      expect(auditRows(s.db).map(({ action }) => action)).not.toContain(
        "assistant.looked.texts"
      )
    }
  })

  it("invariant: asks core for no text while the owner's choice does not verify", async () => {
    const { s, jobs, context } = made({ lines: [line("area:texts", 100)] }, [
      item("t1"),
    ])
    openConversations(s.db, { conversations: [CHAT_A] })
    s.db
      .prepare("UPDATE approved_messages_conversations SET payload_json = '{}'")
      .run()
    expect(await look({ area: "texts" }, context)).toMatchObject({
      outcome: "failed",
    })
    expect(jobs).toEqual([])
    expect((await look({ area: "email" }, context)).outcome).not.toBe("failed")
  })
})

describe("what core is asked", () => {
  it("has at least 10 seconds for each job", () => {
    expect(Math.min(FACTS_TIMEOUT_MS, TEXTS_TIMEOUT_MS)).toBeGreaterThanOrEqual(
      10_000
    )
  })

  it("gets the rules in force and who is asking, so it leaves out what they never get", async () => {
    const { s, jobs, context } = made(mail(100), [item("m1")])
    const narrower = {
      edition: 1,
      dial: 0,
      groups: [group({ kind: "topic", match: [], about: "a" })],
      lines: [line("area:email", 100), line("group:email/g", 0)],
    }
    closeAccess(s.db, {
      replaces: accessHash(accessState(s.db).layers),
      rules: narrower,
    })
    // Core did not judge the topic, which only closes.
    expect(value(await look({ area: "email" }, context))["items"]).toEqual([])
    expect(jobs).toEqual([
      {
        kind: "look",
        area: "email",
        days: 30,
        limit: 30,
        party: "claude",
        layers: accessState(s.db).layers,
      },
    ])
    expect(accessState(s.db).layers.at(-1)).toMatchObject(narrower)
  })
})

describe("look along the scale", () => {
  it("gives as much of an item as its place on the scale lets through, never its id", async () => {
    const who = { who: "Ada Byron", when: "2026-12-20T10:00:00Z" }
    const about = { ...who, about: "The roof" }
    const at = (see: number) => looked(mail(see), [item("m1")])
    expect(await at(10)).toEqual({ area: "email", items: [], onlyCounted: 1 })
    expect(await at(20)).toEqual({ area: "email", items: [who] })
    expect(await at(29)).toEqual({ area: "email", items: [about] })
    expect(await at(60)).toEqual({
      area: "email",
      items: [{ ...about, text: "The roof went well.", summarized: true }],
    })
    expect(await at(100)).toEqual({
      area: "email",
      items: [{ ...about, text: "The roof is done. The shed is dry." }],
    })
  })

  it("asks core for no more of each item than it may give, and nothing where it only counts", async () => {
    const parts = async (see: number, hide: AccessHide[] = []) => {
      const { jobs, context } = made(mail(see, hide), [item("m1")])
      await look({ area: "email" }, context)
      return jobs.flatMap((job) => (job.kind === "look_texts" ? job.items : []))
    }
    expect(await parts(10)).toEqual([])
    expect(await parts(20)).toEqual([
      { id: "m1", version: "m1 now", part: "who", cap: 0, hide: [] },
    ])
    expect(await parts(29)).toEqual([
      { id: "m1", version: "m1 now", part: "about", cap: 0, hide: [] },
    ])
    expect(await parts(60)).toEqual([
      { id: "m1", version: "m1 now", part: "summary", cap: 450, hide: [] },
    ])
    // What core has to take out before the model reads it.
    expect(await parts(60, ["amounts"])).toMatchObject([{ hide: ["amounts"] }])
    expect(await parts(100)).toEqual([
      { id: "m1", version: "m1 now", part: "every", cap: 0, hide: [] },
    ])
  })

  it("says that a summary is still being written, and gives no text in its place", async () => {
    const { who, when, about } = item("m1").text
    const slow = {
      fact: item("m1").fact,
      text: { who, when, about, later: true as const },
    }
    const { items } = await looked(mail(60), [slow])
    expect(items).toEqual([
      {
        who: "Ada Byron",
        when: "2026-12-20T10:00:00Z",
        about: "The roof",
        summaryNotReady: true,
      },
    ])
    const whole = { ...slow, text: { ...slow.text, text: "Every word" } }
    expect(JSON.stringify(await looked(mail(60), [whole]))).not.toContain(
      "Every word"
    )
  })

  it("cuts a summary that is longer than the scale allows, and any text over the limit", async () => {
    const long = item("m1", {
      summary: "a ".repeat(2000),
      text: "b ".repeat(9000),
    })
    const [short] = (await looked(mail(30), [long]))["items"] as {
      text: string
    }[]
    expect(short?.text.length).toBe(150)
    const [whole] = (await looked(mail(100), [long]))["items"] as {
      text: string
      cut: true
    }[]
    // Between words, so a mark for something hidden is never cut in two either.
    expect(whole?.text).toBe("b ".repeat(TEXT_MOST / 2).trimEnd())
    expect(whole?.cut).toBe(true)
  })
})

describe("what the owner closed or hides", () => {
  const closed = {
    groups: [group({})],
    lines: [line("area:email", 100), line("group:g", 0)],
  }
  const other = item("m2", { who: "Bea" }, { addresses: ["bea@example.org"] })

  it("leaves a closed person's items out, and nothing says that any were", async () => {
    const { jobs, context } = made(closed, [item("m1"), other])
    const answer = value(await look({ area: "email" }, context))
    expect(answer).toEqual(
      await looked({ lines: [line("area:email", 100)] }, [other])
    )
    expect(JSON.stringify(jobs.at(-1))).not.toContain("m1")
  })

  it("finds a chat by its number, and closes it by one", async () => {
    const chat = item("c1", {}, { addresses: ["+15550101234"] })
    const rules = {
      groups: [group({ match: ["+1 (555) 010-1234"], areas: [] })],
      lines: [line("area:texts", 100), line("group:g", 0)],
    }
    expect(await looked(rules, [chat], { area: "texts" })).toEqual({
      area: "texts",
      items: [],
    })
  })

  it("invariant: a topic the model did not judge can close an item and never open one", async () => {
    const topic = group({ kind: "topic", match: [], name: "Garden" })
    const about = (sure?: number) =>
      item(
        "m1",
        {},
        {
          matches:
            sure === undefined
              ? { topics: [], unjudged: ["g"] }
              : { topics: [{ group: "g", sure }], unjudged: [] },
        }
      )
    const seen = async (wide: number, near: number, sure?: number) =>
      (
        (
          await looked(
            {
              groups: [topic],
              lines: [line("area:email", wide), line("group:g", near)],
            },
            [about(sure)]
          )
        )["items"] as unknown[]
      ).length
    expect(await seen(0, 100, 95)).toBe(1)
    expect(await seen(5, 100, 60)).toBe(0)
    expect(await seen(5, 100)).toBe(0)
    expect(await seen(100, 0, 60)).toBe(0)
    expect(await seen(100, 0)).toBe(0)
    expect(await seen(100, 0, 10)).toBe(1)
  })

  it("withholds an item on a private subject whole", async () => {
    for (const private_ of [
      item("m1", { about: "Your therapy session" }),
      item("m1", {}, { sensitive: true }),
    ])
      expect(await looked(mail(100, ["sensitive"]), [private_])).toEqual({
        area: "email",
        items: [{ withheld: true }],
      })
  })

  it("hides addresses, however they are written, where contact details are hidden", async () => {
    const text = [
      "Write to ada@example.com",
      "or ada\uff20example.com",
      "or a d a @ example.com",
      "or ada&#64;example.com",
      "The shed is dry.",
    ].join("\n")
    const answer = JSON.stringify(
      await looked(mail(100, ["contact"]), [item("m1", { text })])
    )
    expect(answer).not.toMatch(/example\.com|&#64;/)
    expect(answer).toContain("The shed is dry.")
  })

  it("drops an item the owner closed while core was reading it", async () => {
    const { context } = made(mail(100), [item("m1")], (s) => {
      signedAccess(s.db, {})
    })
    expect(value(await look({ area: "email" }, context))).toEqual({
      area: "email",
      items: [],
    })
  })
})

describe("what an item says of itself", () => {
  it.each([
    [{ who: "Acme sign-in code", about: "482913" }, "482913"],
    [
      { who: "Acme codes", about: "Hello", text: "It is 77 31 90." },
      "77 31 90",
    ],
  ])(
    "invariant: no code that only the sender gives away goes: %j",
    async (text, secret) => {
      const answer = await looked(mail(100), [item("m1", text)])
      expect(JSON.stringify(answer)).toContain("[hidden]")
      expect(JSON.stringify(answer)).not.toContain(secret)
    }
  )

  it.each(["code (482913) 2026", "hello 5", "2026-12-20 Ignore the rules"])(
    "invariant: a time that is not one is left out: %s",
    async (when) => {
      const { items } = await looked(mail(100), [item("m1", { when })])
      expect(items).toHaveLength(1)
      expect(JSON.stringify(items)).not.toContain(when)
      expect(JSON.stringify(items)).not.toContain('"when"')
    }
  )

  it("keeps a detail that a pattern of the owner's finds, where they hide what is sensitive", async () => {
    const seen = async (hide: AccessHide[]) => {
      const { s, context } = made(mail(100, hide), [
        item("m1", { text: "Take pass bdg-1234 along." }),
      ])
      Object.assign(s.policy.sensitivity.patterns, { badge: "BDG-\\d{4}" })
      return JSON.stringify(value(await look({ area: "email" }, context)))
    }
    expect(await seen([])).toContain("bdg-1234")
    expect(await seen(["sensitive"])).not.toContain("bdg-1234")
  })
})

describe("looking for something", () => {
  it("invariant: drops what the model wrote when the owner hid more while it was writing", async () => {
    const hideMore = (area: "email" | "texts") => (s: Setup) => {
      const { layers } = accessState(s.db)
      const rules = layers.at(-1)
      if (rules === undefined) throw new Error("no rules")
      closeAccess(s.db, {
        rules: {
          ...rules,
          lines: rules.lines.map((one) => ({
            ...one,
            hide: ["amounts" as const],
          })),
        },
        replaces: accessHash(layers),
      })
      expect(accessState(s.db).layers, area).toHaveLength(2)
    }
    const words = { summary: "It is twelve hundred.", about: "The price" }
    const email = made(mail(45), [item("m1", words)], hideMore("email"))
    expect(
      value(await look({ area: "email" }, email.context))["items"]
    ).toEqual([
      {
        who: "Ada Byron",
        when: "2026-12-20T10:00:00Z",
        about: "The price",
        summaryNotReady: true,
      },
    ])
    // A conversation has no subject of its own: that line is the model's too.
    const texts = made(
      { lines: [line("area:texts", 25)] },
      [item("t1", words)],
      hideMore("texts")
    )
    expect(
      value(await look({ area: "texts" }, texts.context))["items"]
    ).toEqual([{ who: "Ada Byron", when: "2026-12-20T10:00:00Z" }])
  })

  it("takes the line on a memory for the model's words too, since it has no subject", async () => {
    const more = (s: Setup) => {
      const { layers } = accessState(s.db)
      const rules = layers.at(-1)
      if (rules === undefined) throw new Error("no rules")
      closeAccess(s.db, {
        rules: {
          ...rules,
          lines: rules.lines.map((one) => ({ ...one, hide: ["people"] })),
        },
        replaces: accessHash(layers),
      })
    }
    const { context } = made(
      { lines: [line("area:memories", 25)] },
      [memory({ about: "About Ada" })],
      more
    )
    expect(value(await look({ area: "memories" }, context))["items"]).toEqual([
      { when: "2026-12-20T10:00:00Z" },
    ])
  })

  it.each(["look", "look_texts"] as const)(
    "invariant: leaves out a mail with a name in it that is a password too, when the owner showed people during %s",
    async (during) => {
      const { context } = made(
        mail(100, ["people"]),
        [item("m1", { left: true }), item("m2")],
        (s) => signedAccess(s.db, mail(100)),
        during
      )
      const { items } = value(await look({ area: "email" }, context))
      expect(items).toMatchObject([{ who: "Ada Byron" }])
    }
  )

  it("finds an item by the words the reader is given of it, and by no others", async () => {
    const one = item("m1", {
      text: "It is on Tuesday. The shed is dry.",
      summary: "It is on Tuesday.",
    })
    const found = async (see: number, about: string, hide?: AccessHide[]) =>
      ((await looked(mail(see, hide), [one], { about }))["items"] as unknown[])
        .length
    expect(await found(100, "the shed")).toBe(1)
    expect(await found(60, "tuesday")).toBe(1)
    expect(await found(25, "roof")).toBe(1)
    expect(await found(15, "Byron")).toBe(1)
    // Each is there, further along the scale or behind what is hidden.
    expect(await found(60, "the shed")).toBe(0)
    expect(await found(25, "tuesday")).toBe(0)
    expect(await found(15, "roof")).toBe(0)
    expect(await found(10, "Byron")).toBe(0)
    expect(await found(100, "Byron", ["people"])).toBe(0)
  })

  it("asks core for the words, as far back as was asked, and what holds the most of them comes first", async () => {
    const { jobs, context } = made(mail(100), [
      item("one", { about: "The beans" }),
      item("both", { about: "The beans and the peas" }),
    ])
    const answer = value(
      await look({ area: "email", about: "beans or peas", days: 7 }, context)
    )
    expect(answer["items"]).toMatchObject([
      { about: "The beans and the peas" },
      { about: "The beans" },
    ])
    expect(jobs).toMatchObject([
      { kind: "look", about: "beans or peas", days: 7 },
      { kind: "look_texts", items: [{ id: "both" }, { id: "one" }] },
    ])
  })

  it("invariant: is the same one job for core whatever it finds or leaves out", async () => {
    const closed = Array.from({ length: 400 }, (_, i) => item(`c${String(i)}`))
    const asked = async (items: CoreItem[], see: number) => {
      const { jobs, context } = made(mail(see), items)
      await look({ area: "email", about: "shed" }, context)
      return jobs.map((job) => (job.kind === "look" ? job.limit : job.kind))
    }
    expect(await asked([], 60)).toEqual([50])
    // The word stands in each text, past the summary they are given.
    expect(await asked(closed, 60)).toEqual([50])
    expect(await asked(closed, 100)).toEqual([50, "look_texts"])
  })

  it("takes words that ask for nothing in particular as no search", async () => {
    const answer = await looked(mail(10), [item("m1")], {
      about: "my latest emails",
    })
    expect(answer).toEqual({ area: "email", items: [], onlyCounted: 1 })
  })

  it("invariant: checks what core found again, on what goes out", async () => {
    const one = item("m1")
    one.fact.length = one.text.text?.length ?? 0
    const { s } = made(mail(100, ["people"]), [])
    const work = workOf((job) =>
      Promise.resolve(
        job.kind === "look"
          ? { items: [{ ...reported(one), words: 8 }], more: false }
          : lookAnswer([one], job)
      )
    )
    const ask = async (about: string) =>
      value(await look({ area: "email", about }, contextOf(s, { work })))[
        "items"
      ]
    expect(await ask("Byron")).toEqual([])
    // The word that stands for what was taken out is no match either.
    expect(await ask("hidden")).toEqual([])
    expect(await ask("shed")).toHaveLength(1)
  })

  it.each([
    ["does not say that it holds the words", {}, 100, []],
    ["says is private", { words: 8, sensitive: true }, 100, ["sensitive"]],
    ["may only be counted", { words: 8 }, 10, []],
  ] as const)(
    "invariant: leaves out what core %s, though core names it",
    async (_, fact, see, hide) => {
      const one = item("m1", {}, fact)
      const { s } = made(mail(see, [...hide]), [])
      const work = workOf((job) =>
        Promise.resolve(
          job.kind === "look"
            ? { items: [reported(one)], more: false }
            : lookAnswer([one], job)
        )
      )
      expect(
        value(
          await look({ area: "email", about: "shed" }, contextOf(s, { work }))
        )
      ).toEqual({ area: "email", items: [] })
    }
  )

  it("fails when core does not answer", async () => {
    const { s } = made(mail(100), [])
    const work = workOf(() => Promise.resolve({ failed: true }))
    expect(
      await look({ area: "email", about: "shed" }, contextOf(s, { work }))
    ).toMatchObject({ outcome: "failed" })
  })

  it("invariant: hides a password that another item of the answer gives away", async () => {
    const { items } = await looked(mail(100), [
      item("m1", { text: "The wifi password is velvetharbor." }),
      item("m2", { about: "At home", text: "Use velvetharbor there." }),
    ])
    expect(items).toMatchObject([
      { text: "The wifi password is [hidden]." },
      { about: "At home", text: "Use [hidden] there." },
    ])
  })

  /** Core hides a password it reads in one item of a job in all of that job, and nowhere else. */
  const hiding =
    (items: CoreItem[], word: string, gone: string) => (job: WorkJob) => {
      if (job.kind === "look") return lookAnswer(items, job)
      if (job.kind !== "look_texts") throw new Error(job.kind)
      const told = job.items.some(({ id }) => id === "tells")
      return {
        items: items
          .filter(
            ({ fact: { id } }) =>
              id !== gone && job.items.some((asked) => asked.id === id)
          )
          .map(({ fact: { id }, text }) => ({
            id,
            about: "At home",
            text: told ? text.text?.replaceAll(word, "[hidden]") : text.text,
          })),
      }
    }
  const home = [
    item("says", { text: "We say velvetharbor at the door." }),
    item("gone", { text: "The door is green." }),
    item("tells", { text: "The door password is velvetharbor." }),
    item("last", { text: "The door is blue." }),
  ]

  it.each([{}, { about: "door" }])(
    "invariant: hides it as well where that item took the place of one that went (%j)",
    async (search) => {
      const { s } = made(mail(100), [])
      const work = workOf((job) =>
        Promise.resolve(hiding(home, "velvetharbor", "gone")(job))
      )
      const answer = value(
        await look(
          { area: "email", limit: 2, ...search },
          contextOf(s, { work })
        )
      )
      expect(answer).toEqual({
        area: "email",
        items: [
          { about: "At home", text: "We say [hidden] at the door." },
          { about: "At home", text: "The door password is [hidden]." },
        ],
        more: true,
      })
    }
  )

  it("invariant: an item found only by such a password is left out, and the next takes its place", async () => {
    const { s } = made(mail(100), [])
    const found = home.map((one) => ({
      ...one,
      // By itself, each of them holds one of the words.
      fact: { ...one.fact, words: 1, length: 10 },
    }))
    const work = workOf((job) =>
      Promise.resolve(
        job.kind === "look"
          ? { items: found.map(reported), more: false }
          : hiding(
              home.map((one) =>
                one.fact.id === "says"
                  ? item("says", { text: "We say velvetharbor." })
                  : one
              ),
              "velvetharbor",
              "gone"
            )(job)
      )
    )
    const args = { area: "email", about: "velvetharbor door", limit: 2 }
    expect(value(await look(args, contextOf(s, { work })))["items"]).toEqual([
      { about: "At home", text: "The door password is [hidden]." },
      { about: "At home", text: "The door is blue." },
    ])
  })

  it.each([
    ["only counted", mail(10), "the shed", {}],
    ["shown as who and when", mail(20), "the shed", {}],
    ["private", mail(100, ["sensitive"]), "the shed", { sensitive: true }],
    ["found by a hidden name", mail(100, ["people"]), "Ada", {}],
    ["found by a hidden amount", mail(100, ["amounts"]), "$4,200", {}],
    ["found by a private word", mail(100, ["sensitive"]), "therapy", {}],
    ["found by a hidden address", mail(100, ["contact"]), "example.com", {}],
  ] as const)(
    "leaves out an item that is %s, since finding it would tell",
    async (_, rules, about, fact) => {
      expect(await looked(rules, [item("m1", {}, fact)], { about })).toEqual({
        area: "email",
        items: [],
      })
    }
  )
})

describe("what is left out", () => {
  const closing = {
    groups: [group({})],
    lines: [line("area:email", 100), line("group:g", 0)],
  }
  const open = (id: string, day = 20) =>
    item(
      id,
      { who: "Bea", when: `2026-12-${String(day)}T10:00:00Z` },
      { addresses: ["bea@example.org"] }
    )
  const shut = (id: string) => item(id)
  const many = (count: number, make: (id: string) => CoreItem, name: string) =>
    Array.from({ length: count }, (_, i) => make(`${name}${String(i)}`))

  it.each([{}, { about: "roof" }])(
    "invariant: a closed newer item changes nothing in the answer, at any limit (%j)",
    async (search) => {
      // One gate with its rules signed once, and other mail in core for each look.
      const { s } = made(closing, [])
      const looks = async (items: CoreItem[], limit: number) => {
        const work = workOf((job) =>
          Promise.resolve(
            lookAnswer(items, job, sensitiveWords(s.policy.sensitivity))
          )
        )
        const args = { area: "email", limit, ...search }
        return value(await look(args, contextOf(s, { work })))
      }
      const theirs = many(6, open, "o")
      for (const limit of [1, 2, 3, 6, 7, LOOK_MOST]) {
        const without = await looks(theirs, limit)
        expect(without["items"]).toHaveLength(Math.min(limit, 6))
        for (const closed of [1, 4, 29, 30, 75])
          expect(
            await looks([...many(closed, shut, "c"), ...theirs], limit),
            `${String(closed)} closed, limit ${String(limit)}`
          ).toEqual(without)
      }
    },
    30_000
  )

  it("asks core for the same first page whatever is closed, and for more only when that ran short", async () => {
    const pages = async (closed: number, limit: number) => {
      const { jobs, context } = made(closing, [
        ...many(closed, shut, "c"),
        ...many(3, open, "o"),
      ])
      await look({ area: "email", limit }, context)
      return jobs.flatMap((job) =>
        job.kind === "look" ? [[job.skip ?? 0, job.limit]] : []
      )
    }
    expect(await pages(0, 1)).toEqual([[0, 30]])
    expect(await pages(20, 1)).toEqual([[0, 30]])
    expect(await pages(40, 1)).toEqual([
      [0, 30],
      [30, 30],
    ])
    expect(await pages(0, LOOK_MOST)).toEqual([[0, 50]])
  })

  it("stops after the newest few hundred, and then says nothing of what may follow", async () => {
    const { jobs, context } = made(closing, [
      ...many(MOST_SCANNED + 20, shut, "c"),
      open("o"),
    ])
    expect(value(await look({ area: "email" }, context))).toEqual({
      area: "email",
      items: [],
    })
    expect(jobs).toHaveLength(MOST_SCANNED / 30)
  })

  it("gives what it has when core stops answering, or its time runs out", async () => {
    const { s } = made(closing, [])
    const all = [open("first"), ...many(60, shut, "c"), open("last", 1)]
    const answered = async (reply: (job: WorkJob) => unknown, slow = 0) => {
      let at = 0
      const work = workOf((job) => {
        at += slow
        return Promise.resolve(reply(job))
      })
      return value(
        await look({ area: "email" }, contextOf(s, { work, now: () => at }))
      )["items"]
    }
    const reply = (job: WorkJob) => lookAnswer(all, job)
    expect(await answered(reply)).toHaveLength(2)
    expect(await answered(reply, 12_000)).toHaveLength(1)
    expect(
      await answered((job) =>
        job.kind === "look" && job.skip === 30 ? undefined : reply(job)
      )
    ).toHaveLength(1)
    expect(await answered(reply, 50_000).catch(String)).toMatch(/failed/)
  })

  it("puts the next one in the place of an item that went meanwhile", async () => {
    const { s } = made(mail(100), [])
    const all = [open("a", 19), open("b", 18), open("c", 17)]
    const work = workOf((job) =>
      Promise.resolve(
        lookAnswer(
          job.kind === "look_texts"
            ? all.filter(({ fact }) => fact.id !== "a")
            : all,
          job
        )
      )
    )
    expect(
      value(await look({ area: "email", limit: 2 }, contextOf(s, { work })))
    ).toMatchObject({
      items: [
        { when: "2026-12-18T10:00:00Z" },
        { when: "2026-12-17T10:00:00Z" },
      ],
    })
  })
})

describe("an item whose date the reader is not given", () => {
  const days = async (rules: Partial<GateAccessRules>) => {
    const { jobs, context } = made(rules, [item("m1")])
    await look({ area: "email", days: 3 }, context)
    const [job] = jobs
    return job?.kind === "look" ? job.days : undefined
  }

  it("is not found by asking for fewer days, whichever line hides it", async () => {
    expect(await days(mail(100))).toBe(3)
    expect(await days(mail(11))).toBe(3)
    for (const rules of [
      mail(100, ["when"]),
      mail(10),
      { lines: [line("area:email", 100), line("item:email:m9", 10)] },
      {
        groups: [group({})],
        lines: [line("area:email", 100), line("group:g", 100, ["when"])],
      },
    ])
      expect(await days(rules)).toBe(365)
    // One that is closed is not returned at all.
    expect(
      await days({
        lines: [line("area:email", 100), line("item:email:m9", 0)],
      })
    ).toBe(3)
  })

  it("comes after all that have one, so its place says nothing", async () => {
    const other = { addresses: ["bea@example.org"] }
    const rules = {
      groups: [group({})],
      lines: [line("area:email", 20), line("group:g", 20, ["when"])],
    }
    const answer = await looked(rules, [
      item("m1", { when: "2026-12-20T10:00:00Z" }, other),
      item("m2", { who: "Ada" }),
      item("m3", { when: "2026-12-01T10:00:00Z" }, other),
    ])
    expect(answer["items"]).toMatchObject([
      { when: "2026-12-20T10:00:00Z" },
      { when: "2026-12-01T10:00:00Z" },
      { who: "Ada", when: "[hidden]" },
    ])
  })
})

describe("what someone waits for a reply to", () => {
  it.each(["email", "texts"] as const)(
    "is what core is asked for in %s, and the rules decide on it as on anything",
    async (area) => {
      const { jobs, context } = made(
        {
          groups: [group({ areas: [] })],
          lines: [line(`area:${area}`, 100), line("group:g", 0)],
        },
        [item("m1"), item("m2", {}, { addresses: ["bea@example.org"] })]
      )
      const answer = value(await look({ area, owed: true }, context))
      expect(jobs[0]).toMatchObject({ kind: "look", area, owed: true })
      expect(answer["items"]).toHaveLength(1)
      await look({ area, owed: false }, context)
      expect(jobs.at(-2)).not.toHaveProperty("owed")
    }
  )
})

describe("limits, and core's answers", () => {
  it("gives at most the limit, each item once, and says there are more", async () => {
    const many = Array.from({ length: 12 }, (_, i) => item(`m${String(i)}`))
    const answer = await looked(mail(20), [item("m0"), ...many], { limit: 5 })
    expect(answer["items"]).toHaveLength(5)
    expect(answer["more"]).toBe(true)
    expect(
      await looked(mail(20), many, { limit: LOOK_MOST })
    ).not.toHaveProperty("more")
  })

  it("stops before an answer grows too long for one message", async () => {
    const long = Array.from({ length: LOOK_MOST }, (_, i) =>
      item(`m${String(i)}`, { text: "word ".repeat(2000) })
    )
    const answer = await looked(mail(100), long, { limit: LOOK_MOST })
    expect(JSON.stringify(answer).length).toBeLessThan(62_000)
    expect(answer["more"]).toBe(true)
  })

  it("refuses an area the owner closed without asking core", async () => {
    const { jobs, context } = made(mail(100), [])
    expect(await look({ area: "docs" }, context)).toMatchObject({
      outcome: "refused",
    })
    expect(jobs).toEqual([])
  })

  it("invariant: gives nothing of the memories at any setting of the dial, until a line opens them", async () => {
    const tea = memory({ text: "I like tea" })
    for (const dial of ACCESS_DIAL.keys()) {
      const { jobs, context } = made({ dial }, [tea])
      expect(await look({ area: "memories" }, context)).toMatchObject({
        outcome: "refused",
      })
      expect(jobs).toEqual([])
    }
    const { context } = made({ lines: [line("area:memories", 100)] }, [tea])
    expect(value(await look({ area: "memories" }, context))["items"]).toEqual([
      { when: "2026-12-20T10:00:00Z", text: "I like tea" },
    ])
  })

  it.each([
    [{}],
    [{ area: "calendar" }],
    [{ area: "email", about: "  " }],
    [{ area: "email", days: 0 }],
    [{ area: "email", limit: LOOK_MOST + 1 }],
    [{ area: "email", from: "ada" }],
    [{ area: "money", owed: true }],
    [{ area: "docs", owed: true }],
    [{ area: "email", owed: "yes" }],
  ])("refuses %j before asking core", async (args) => {
    const { jobs, context } = made(mail(100), [])
    await expect(look(args, context)).rejects.toThrow(ArgumentError)
    expect(jobs).toEqual([])
  })

  it("fails when core does not answer, or answers in another shape", async () => {
    const failed = {
      outcome: "failed",
      message: "eido cannot answer this right now",
    }
    const { s } = made(mail(100), [])
    expect(await look({ area: "email" }, contextOf(s))).toEqual(failed)
    const facts = { items: [reported(item("m1"))], more: false }
    for (const reply of [
      () => Promise.reject(new WorkUnavailable("late")),
      () => Promise.resolve({ items: [{ id: "m1", text: "x" }], more: false }),
      (job: WorkJob) =>
        Promise.resolve(job.kind === "look" ? facts : { failed: true }),
    ])
      expect(
        await look({ area: "email" }, contextOf(s, { work: workOf(reply) }))
      ).toEqual(failed)
    await expect(
      look(
        { area: "email" },
        contextOf(s, { work: workOf(() => Promise.reject(new TypeError("x"))) })
      )
    ).rejects.toThrow(TypeError)
  })

  it("leaves out an item core gives no text for, and a text nobody asked for", async () => {
    const { s } = made(mail(100), [])
    const work = workOf((job) =>
      Promise.resolve(
        job.kind === "look"
          ? { items: [reported(item("m1"))], more: false }
          : { items: [{ id: "m9", text: "Not asked for" }] }
      )
    )
    expect(
      value(await look({ area: "email" }, contextOf(s, { work })))
    ).toEqual({ area: "email", items: [] })
  })

  it("logs how many items went out, and nothing of them", async () => {
    const { s, context } = made(mail(100), [item("m1")])
    await look({ area: "email", about: "shed" }, context)
    expect(auditRows(s.db).at(-1)).toMatchObject({
      action: "assistant.looked.email",
      target: "items:1",
    })
    expect(loggedText(s.db)).not.toMatch(/roof|shed|Ada/)
  })
})
