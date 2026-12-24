import { afterEach, describe, expect, it } from "vitest"
import type {
  AccessHide,
  GateAccessGroup,
  GateAccessLine,
  GateAccessRules,
  GateAssistantLookFacts,
  GateAssistantLookTexts,
} from "@eido/schemas"
import { accessHash, accessState, closeAccess } from "../access/layers"
import { auditRows, loggedText, setup, signedAccess } from "../test-fixtures"
import type { Setup } from "../test-fixtures"
import { ArgumentError } from "./args"
import {
  FACTS_TIMEOUT_MS,
  look,
  LOOK_MOST,
  TEXT_MOST,
  TEXTS_TIMEOUT_MS,
} from "./look"
import { contextOf, workOf } from "./rules.test-support"
import type { ToolResult } from "./types"
import { WorkUnavailable } from "./work"
import type { WorkJob } from "./work"

let current: Setup | undefined
afterEach(() => {
  current?.cleanup()
  current = undefined
})

type Fact = GateAssistantLookFacts["items"][number]
type Text = GateAssistantLookTexts["items"][number]
type Item = { fact: Fact; text: Omit<Text, "id"> }

const item = (id: string, text: Omit<Text, "id"> = {}, fact = {}): Item => ({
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
    about: "The survey",
    text: "The survey is done. The hull is sound.",
    summary: "The survey went well.",
    names: ["Ada Byron"],
    ...text,
  },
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
  items: Item[],
  between?: (s: Setup) => void
) {
  current?.cleanup()
  const s = setup()
  current = s
  signedAccess(s.db, rules)
  const jobs: WorkJob[] = []
  const work = workOf((job) => {
    jobs.push(job)
    if (job.kind === "look")
      return Promise.resolve({
        items: items.map(({ fact }) => fact),
        more: false,
      })
    if (job.kind !== "look_texts") throw new Error(job.kind)
    between?.(s)
    return Promise.resolve({
      items: items
        .filter(({ fact }) => job.items.some(({ id }) => id === fact.id))
        .map(({ fact, text }) => ({ id: fact.id, ...text })),
    })
  })
  return { s, jobs, context: contextOf(s, { work }) }
}

function value(result: ToolResult): Record<string, unknown> {
  if (result.outcome !== "ok") throw new Error(JSON.stringify(result))
  return result.value
}

const looked = async (
  rules: Partial<GateAccessRules>,
  items: Item[],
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

describe("what core is asked", () => {
  it("has at least 10 seconds for each job", () => {
    expect(Math.min(FACTS_TIMEOUT_MS, TEXTS_TIMEOUT_MS)).toBeGreaterThanOrEqual(
      10_000
    )
  })

  it("names no more topics than one job may, and the rest only close", async () => {
    const topics = Array.from({ length: 300 }, (_, at) =>
      group({ id: `t${String(at)}`, kind: "topic", match: [], about: "a" })
    )
    const { s, jobs, context } = made({ ...mail(100), groups: topics }, [
      item("m1"),
    ])
    const closed = {
      edition: 1,
      dial: 0,
      groups: [group({ id: "last", kind: "topic", match: [], about: "a" })],
      lines: [line("area:email", 100), line("group:email/last", 0)],
    }
    closeAccess(s.db, {
      replaces: accessHash(accessState(s.db).layers),
      rules: closed,
    })
    expect(value(await look({ area: "email" }, context))["items"]).toEqual([])
    const [job] = jobs
    expect(job?.kind === "look" ? job.topics : []).toHaveLength(300)
  })
})

describe("look along the scale", () => {
  it("gives as much of an item as its place on the scale lets through, never its id", async () => {
    const who = { who: "Ada Byron", when: "2026-12-20T10:00:00Z" }
    const about = { ...who, about: "The survey" }
    const at = (see: number) => looked(mail(see), [item("m1")])
    expect(await at(10)).toEqual({ area: "email", items: [], onlyCounted: 1 })
    expect(await at(20)).toEqual({ area: "email", items: [who] })
    expect(await at(29)).toEqual({ area: "email", items: [about] })
    expect(await at(60)).toEqual({
      area: "email",
      items: [{ ...about, text: "The survey went well.", summarized: true }],
    })
    expect(await at(100)).toEqual({
      area: "email",
      items: [{ ...about, text: "The survey is done. The hull is sound." }],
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
      { id: "m1", part: "who", cap: 0, hide: [] },
    ])
    expect(await parts(29)).toEqual([
      { id: "m1", part: "about", cap: 0, hide: [] },
    ])
    expect(await parts(60)).toEqual([
      { id: "m1", part: "summary", cap: 450, hide: [] },
    ])
    // What core has to take out before the model reads it.
    expect(await parts(60, ["amounts"])).toMatchObject([{ hide: ["amounts"] }])
    expect(await parts(100)).toEqual([
      { id: "m1", part: "every", cap: 0, hide: [] },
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
        about: "The survey",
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
    expect(whole?.text.length).toBe(TEXT_MOST)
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
      groups: [group({ match: ["(555) 010-1234"], areas: [] })],
      lines: [line("area:texts", 100), line("group:g", 0)],
    }
    expect(await looked(rules, [chat], { area: "texts" })).toEqual({
      area: "texts",
      items: [],
    })
  })

  it("invariant: a topic the model did not judge can close an item and never open one", async () => {
    const topic = group({ kind: "topic", match: [], name: "Boats" })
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

  it("asks core to judge each topic of that area once, as the signed rules define it", async () => {
    const topic = group({
      kind: "topic",
      match: [],
      name: "Boats",
      about: "a boat",
    })
    const { jobs, context } = made(
      {
        groups: [topic, group({ ...topic, id: "docs", areas: ["docs"] })],
        lines: [line("area:email", 50)],
      },
      []
    )
    await look({ area: "email" }, context)
    expect(jobs).toEqual([
      {
        kind: "look",
        area: "email",
        days: 30,
        limit: 30,
        topics: [{ id: "g", name: "Boats", about: "a boat" }],
      },
    ])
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
      "The hull is sound.",
    ].join("\n")
    const answer = JSON.stringify(
      await looked(mail(100, ["contact"]), [item("m1", { text })])
    )
    expect(answer).not.toMatch(/example\.com|&#64;/)
    expect(answer).toContain("The hull is sound.")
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

  it("passes the words on, and answers only with items it may name", async () => {
    const { jobs, context } = made(mail(25), [item("m1")])
    expect(
      value(await look({ area: "email", about: "the hull", days: 7 }, context))[
        "items"
      ]
    ).toHaveLength(1)
    expect(jobs[0]).toMatchObject({ about: "the hull", days: 7 })
  })

  it.each([
    ["only counted", mail(10), "the hull", {}],
    ["shown as who and when", mail(20), "the hull", {}],
    ["private", mail(100, ["sensitive"]), "the hull", { sensitive: true }],
    ["found by a hidden name", mail(100, ["people"]), "Ada", {}],
    ["found by a hidden amount", mail(100, ["amounts"]), "$4,200", {}],
    ["found by a private word", mail(100, ["sensitive"]), "therapy", {}],
    [
      "found by a hidden address",
      mail(100, ["contact"]),
      "ada@example.com",
      {},
    ],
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
    const facts = { items: [item("m1").fact], more: false }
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
          ? { items: [item("m1").fact], more: false }
          : { items: [{ id: "m9", text: "Not asked for" }] }
      )
    )
    expect(
      value(await look({ area: "email" }, contextOf(s, { work })))
    ).toEqual({ area: "email", items: [] })
  })

  it("logs how many items went out, and nothing of them", async () => {
    const { s, context } = made(mail(100), [item("m1")])
    await look({ area: "email", about: "hull" }, context)
    expect(auditRows(s.db).at(-1)).toMatchObject({
      action: "assistant.looked.email",
      target: "items:1",
    })
    expect(loggedText(s.db)).not.toMatch(/survey|hull|Ada/)
  })
})
