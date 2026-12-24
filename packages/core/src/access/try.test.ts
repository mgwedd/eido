import type { DatabaseSync } from "node:sqlite"
import {
  ACCESS_HIDES,
  maskedText,
  validateAccessTryAnswer,
} from "@eido/schemas"
import type {
  AccessHide,
  AccessTryAnswer,
  AccessTryRequest,
  GateAccessRules,
} from "@eido/schemas"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createApiHandler } from "../api/handler"
import { markSentComplete, recordSentMail } from "../connectors/mail/sent"
import { mail, sha } from "../context/context.test-support"
import { addDocs, ledgerFixture } from "../ledger/ledger.test-support"
import type { LedgerFixture } from "../ledger/ledger.test-support"
import { SENSITIVE_TERMS } from "../propose/sensitivity"
import {
  fakeModel,
  layer,
  line,
  nothingUnasked,
  personGroup,
  senderGroup,
  topicGroup,
} from "./access.test-support"
import type { FakeModel } from "./access.test-support"
import { createSenderReader } from "./senders"
import { tryAccess } from "./try"

let fixture: LedgerFixture
let logged: unknown[]

beforeEach(async () => {
  fixture = await ledgerFixture()
  logged = []
})
afterEach(() => {
  fixture.db.close()
})

const request = (
  rules: GateAccessRules,
  over: Partial<AccessTryRequest> = {}
): AccessTryRequest => ({
  area: "email",
  who: "Dana Whitlock <dana@example.com>",
  about: "Boat survey",
  text: "The survey is on Tuesday at noon. Bring the papers.",
  rules,
  party: "claude",
  ...over,
})

const handlerFor = (model: FakeModel | undefined) =>
  createApiHandler({
    profile: fixture.profile,
    allowedHosts: ["core.test"],
    documents: { db: fixture.db },
    log: (...entry) => logged.push(entry),
    ...(model === undefined
      ? {}
      : {
          tryAccess: (body, signal) =>
            tryAccess(
              body,
              model,
              SENSITIVE_TERMS,
              createSenderReader(fixture.db, () => new Set(), nothingUnasked),
              signal
            ),
        }),
  })

const post = (
  model: FakeModel | undefined,
  body: unknown,
  signal?: AbortSignal
): Promise<Response> =>
  handlerFor(model)(
    new Request("http://core.test/access/try", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      ...(signal === undefined ? {} : { signal }),
    })
  )

async function answer(
  model: FakeModel,
  body: AccessTryRequest
): Promise<AccessTryAnswer> {
  const response = await post(model, body)
  expect(response.status).toBe(200)
  const checked = validateAccessTryAnswer(await response.json())
  if (!checked.ok) throw new Error(checked.errors.join("; "))
  return checked.value
}

/** Segments as the reader would get them. */
const said = (segments: AccessTryAnswer["text"]): string =>
  maskedText(
    (segments ?? []).map((segment) =>
      segment.hidden === undefined
        ? { text: segment.text ?? "" }
        : { hidden: segment.hidden }
    )
  )

/** Every row of every table, to see that nothing at all was written. */
function dump(db: DatabaseSync): string {
  return JSON.stringify(
    db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name"
      )
      .all()
      .map(({ name }) => [
        name,
        db.prepare(`SELECT * FROM "${String(name)}"`).all(),
      ])
  )
}

/** A mail the owner sent to Dana, stored but not yet named as sent. */
const ingestMail = (): string[] =>
  addDocs(fixture.db, [
    {
      ...mail({ id: "sent", date: "2030-01-05T08:00:00.000Z", body: "Hi" }),
      addresses: [
        { role: "from", address: "owner@example.net" },
        { role: "to", address: "dana@example.com" },
      ],
      mailFacts: { listUnsubscribe: false },
      entityId: fixture.property.id,
    },
  ])

describe("POST /access/try", () => {
  it("runs the real judging, summing up, deciding and hiding", async () => {
    const model = fakeModel({
      topic: (topic) => (topic.includes("Boats") ? 0.93 : 0.02),
      summary: () => "The survey is on Tuesday.",
    })
    const got = await answer(
      model,
      request(
        layer(
          [line("area:email", 5), line("group:boats", 60, ["when"])],
          [
            topicGroup("boats", "Boats", ["email"]),
            topicGroup("tax", "Tax", ["docs"]),
          ]
        )
      )
    )
    expect(got).toMatchObject({
      matches: { topics: [{ group: "boats", sure: 93 }], unjudged: [] },
      sensitive: false,
      password: false,
      see: 60,
      hide: ["when"],
      act: 0,
      readFrom: "group:boats",
      actFrom: "dial",
      gets: "view",
      about: [{ text: "Boat survey" }],
      text: [{ text: "The survey is on " }, { hidden: "when" }, { text: "." }],
      summarized: true,
    })
    expect(new Set(model.requests.map(({ kind }) => kind))).toEqual(
      new Set(["extraction.document_type", "digest.summarize"])
    )
  })

  it("matches a person by the address typed beside the name", async () => {
    const rules = layer(
      [line("area:email", 100), line("group:dana", 0)],
      [personGroup("dana", ["dana@example.com"])]
    )
    expect(await answer(fakeModel(), request(rules))).toMatchObject({
      see: 0,
      readFrom: "group:dana",
      gets: "nothing",
      summarized: false,
    })
    expect(
      await answer(fakeModel(), request(rules, { who: "Dana Whitlock" }))
    ).toMatchObject({ see: 100, gets: "view" })
  })

  it("goes by what the owner did with the sender, not by what the bench says of them", async () => {
    const rules = layer(
      [
        line("area:email", 45),
        line("group:known", 100),
        line("group:stranger", 0),
      ],
      [senderGroup("known", ["written"]), senderGroup("stranger", ["new"])]
    )
    const see = async (who: string) =>
      (await answer(fakeModel(), request(rules, { who }))).see
    // Nothing is known of them before sent mail was read through, so a stranger's line closes.
    ingestMail()
    expect(await see("Dana <dana@example.com>")).toBe(0)
    markSentComplete(fixture.db, "gmail")
    expect(await see("Dana <dana@example.com>")).toBe(0)
    recordSentMail(fixture.db, [sha("sent")])
    expect(await see("Dana <dana@example.com>")).toBe(100)
    // A number beside the address is no second sender of a mail.
    expect(await see("Dana <dana@example.com>, 555-010-0123")).toBe(100)
    expect(await see("dana@example.com <eve@example.org>")).toBe(0)
  })

  it("takes a made-up example for the kind of sender it stands for", async () => {
    const rules = layer(
      [
        line("area:email", 45),
        line("group:known", 100),
        line("group:stranger", 0),
      ],
      [senderGroup("known", ["written"]), senderGroup("stranger", ["new"])]
    )
    const see = async (senderKinds: string[]) =>
      (
        await answer(
          fakeModel(),
          request(rules, { who: "Someone <hello@friend.example>", senderKinds })
        )
      ).see
    expect(await see(["written"])).toBe(100)
    expect(await see(["new"])).toBe(0)
    expect(await see([])).toBe(45)
  })

  it.each<[string, number, AccessHide[], Partial<AccessTryAnswer>]>([
    ["only a count", 8, [], { gets: "count" }],
    ["who and when", 15, [], { gets: "view", summarized: false }],
    ["withheld whole", 100, ["sensitive"], { gets: "withheld" }],
  ])("says %s", async (_, see, hide, expected) => {
    const model = fakeModel({ topic: () => 0.9 })
    const got = await answer(
      model,
      request(layer([line("area:email", see, hide)]))
    )
    expect(got).toMatchObject(expected)
    expect(got.text).toBeUndefined()
    // Nothing of it would be shown, so no summary was written.
    expect(model.summarized()).toBe(0)
  })

  it("cuts a summary to what the line allows, between words", async () => {
    const model = fakeModel({ summary: () => "survey booked ".repeat(40) })
    const got = await answer(
      model,
      request(layer([line("area:email", 30)]), { text: "word ".repeat(100) })
    )
    expect(said(got.text)).toBe(
      "survey booked survey booked survey booked survey booked survey booked survey"
    )
  })

  it("hides before the model writes the summary, as a reader's look does", async () => {
    const model = fakeModel({ summary: (item) => item.slice(-200) })
    const got = await answer(
      model,
      request(layer([line("area:email", 60, ["numbers", "contact"])]), {
        text: "The survey is paid to account 4471 2290. Write to eve@example.org.",
      })
    )
    expect(model.summarized()).toBe(1)
    // The judging before it reads the whole item, and gives only how sure it is.
    const written = model.prompts.at(-1)
    expect(written).toContain("The survey is paid to")
    expect(written).not.toMatch(/4471|eve@example/)
    expect(got.summarized).toBe(true)
    expect(JSON.stringify(got)).not.toMatch(/4471|eve@example/)
  })

  it("gives a payment as its own line, and says what a text is about", async () => {
    const model = fakeModel({ summary: () => "Cake for Sunday" })
    const paid = await answer(
      model,
      request(layer([line("area:money", 50)]), {
        area: "money",
        text: "Payment: 12.00 USD to BAKERY.",
      })
    )
    expect(said(paid.text)).toBe("Payment: 12.00 USD to BAKERY.")
    expect(model.summarized()).toBe(0)
    const texted = await answer(
      model,
      request(layer([line("area:texts", 25)]), {
        area: "texts",
        about: "",
        text: "Can you bring the cake on Sunday?",
      })
    )
    expect(said(texted.about)).toBe("Cake for Sunday")
    expect(texted.text).toBeUndefined()
  })

  it("invariant: a topic it could not judge can only close", async () => {
    const odd = () => fakeModel({ reply: () => "yes" })
    const rules = (area: number, topic: number) =>
      layer(
        [line("area:email", area), line("group:boats", topic)],
        [topicGroup("boats", "Boats", ["email"])]
      )
    expect(await answer(odd(), request(rules(10, 100)))).toMatchObject({
      matches: { topics: [], unjudged: ["boats"] },
      see: 10,
    })
    expect(await answer(odd(), request(rules(100, 0)))).toMatchObject({
      see: 0,
    })
  })

  const SECRET = "Maple7Lantern"
  it.each(
    [100, 96, 95, 60, 30, 25, 15].flatMap((see) =>
      ([[], ["numbers"], [...ACCESS_HIDES]] as AccessHide[][]).map(
        (hide) => [see, hide] as const
      )
    )
  )(
    "invariant: never gives a password at %i with %j hidden",
    async (see, hide) => {
      const model = fakeModel({ summary: (item) => item.slice(-200) })
      const response = await post(
        model,
        request(layer([line("area:email", see, hide)]), {
          who: `Dana, password is ${SECRET}`,
          about: `Password: ${SECRET}`,
          text: `Hi. The wifi password is ${SECRET}. See you.`,
        })
      )
      const body = await response.text()
      expect(response.status).toBe(200)
      expect(JSON.parse(body)).toMatchObject({ password: true })
      expect(body).not.toContain(SECRET)
      expect(model.prompts.join("\n")).not.toContain(SECRET)
    }
  )

  it("invariant: saves and logs nothing, also when it fails", async () => {
    const before = dump(fixture.db)
    const rules = layer([line("area:email", 60)])
    expect((await post(fakeModel(), request(rules))).status).toBe(200)
    const failing = fakeModel({
      before: () => {
        throw new Error("could not read: The survey is on Tuesday")
      },
    })
    const failed = await post(failing, request(rules))
    expect(failed.status).toBe(503)
    expect(await failed.json()).toEqual({
      error: { code: "busy", message: "the model is not ready" },
    })
    expect(dump(fixture.db)).toBe(before)
    expect(logged).toEqual([])
  })

  it("answers that the model is not ready without one", async () => {
    const response = await post(undefined, request(layer([])))
    expect(response.status).toBe(503)
  })

  it("refuses rules that contradict themselves, and a body that is not a try", async () => {
    const twice = layer([line("area:email", 10), line("area:email", 90)])
    const model = fakeModel()
    const refused = await post(model, request(twice))
    expect(refused.status).toBe(422)
    expect(await refused.json()).toMatchObject({
      error: {
        fields: [
          { field: "rules", message: "two lines join the same two things" },
        ],
      },
    })
    expect((await post(model, { text: "hello" })).status).toBe(422)
    expect(model.requests).toEqual([])
    const get = await handlerFor(model)(
      new Request("http://core.test/access/try")
    )
    expect(get.status).toBe(405)
  })

  it("takes a whole set of rules, which is more than another request may send", async () => {
    const lines = Array.from({ length: 999 }, (_, i) =>
      line(`item:email:${"x".repeat(60)}${String(i)}`, 50)
    )
    const rules = layer([line("area:email", 100), ...lines])
    expect(JSON.stringify(rules).length).toBeGreaterThan(64 * 1024)
    expect((await post(fakeModel(), request(rules))).status).toBe(200)
  })

  it("gives the model back when the owner has typed on", async () => {
    const stop = new AbortController()
    const model = fakeModel({
      before: (_, options) =>
        new Promise((_resolve, reject) => {
          options?.signal?.addEventListener("abort", () =>
            reject(new Error("given up"))
          )
          stop.abort()
        }),
    })
    await post(model, request(layer([line("area:email", 60)])), stop.signal)
    expect(model.requests).toHaveLength(1)
    expect(
      await model.queue.run("foreground", () => Promise.resolve("free"))
    ).toBe("free")
  })
})
