import {
  joinReading,
  validateGateAccessPrepared,
  validateGateAssistantListening,
  validateGatePrepareApproval,
} from "@eido/schemas"
import type { GateAccessRules, GateAssistantListening } from "@eido/schemas"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { accessHash } from "../access/layers"
import type { Reply } from "../http"
import { phoneHandler } from "../phone-routes"
import { SESSION_COOKIE, startSession } from "../sessions"
import { WEBAUTHN, controlAuthorization } from "../test-fixtures"
import { canonicalize } from "../canonical"
import { InMemoryVault } from "../vault/vault"
import {
  decideReply,
  endsListening,
  givenOf,
  listeningVerified,
  stopAllListening,
  stopListening,
} from "./listening"
import type { Listening } from "./listening"
import { ADA, choice, emailRules, hearing } from "./replies.test-support"
import type { Hearing } from "./replies.test-support"

// What is heard, as the owner sees and stops it (ADR 0026): over the phone's routes, with a session
// and no passkey.

const HOST = "gate.example.invalid"
const DAY = 86_400_000
const ADA_LINE = { party: "claude", thing: "group:ada" }
const ada: GateAccessRules["groups"][number] = {
  id: "ada",
  kind: "person",
  name: "Ada",
  match: [ADA],
  about: "",
  areas: [],
}

let m: Hearing
beforeEach(async () => {
  m = await hearing()
})
afterEach(() => {
  m.cleanup()
})

async function call(
  method: "GET" | "POST",
  path: string,
  body: unknown = {},
  { session = true, at = Date.now() } = {}
): Promise<Reply> {
  const credential = m.db
    .prepare("SELECT credential_id FROM credentials WHERE revoked_at IS NULL")
    .get()?.["credential_id"]
  const { token } = startSession(m.db, String(credential), new Date(at))
  return phoneHandler({
    gate: () => ({
      vault: new InMemoryVault(),
      db: m.db,
      policy: m.policy,
      webAuthn: WEBAUTHN,
    }),
    allowedHosts: [HOST],
    basePath: "",
    now: () => new Date(at),
  })({
    method,
    path,
    query: new URLSearchParams(),
    headers: {
      host: HOST,
      contentType: "application/json",
      ...(session ? { cookie: `${SESSION_COOKIE}=${token}` } : {}),
    },
    body: () => Promise.resolve({ ok: true, text: JSON.stringify(body) }),
  })
}

function listOf(reply: Reply): GateAssistantListening {
  const checked = validateGateAssistantListening(reply.body)
  if (reply.status !== 200 || !checked.ok)
    throw new Error(JSON.stringify(reply))
  return checked.value
}
const listed = async (at?: number) =>
  listOf(
    await call(
      "GET",
      "/assistant/listening",
      {},
      at === undefined ? {} : { at }
    )
  )
const ids = (list: GateAssistantListening) =>
  list.conversations.map(({ id }) => id)

/** Closes over the route, as the app does. */
const closeTo = (rules: GateAccessRules) =>
  call("POST", "/access/close", {
    rules,
    replaces: accessHash(m.accessNow().layers),
  })

describe("what is heard", () => {
  it("is listed newest first, with who, how much and until when", async () => {
    const first = await m.heard()
    const second = await m.heard({
      subject: "Tools",
      cc: ["bea@example.org"],
      replies: "count",
    })
    m.mail.replies = [{ id: "r1" }]
    await m.replies(first)
    const list = await listed()
    expect(list).toMatchObject({
      verified: true,
      conversations: [
        {
          id: second,
          party: "claude",
          to: [ADA, "bea@example.org"],
          subject: "Tools",
          see: 5,
          byRules: false,
          lastReadAt: null,
        },
        {
          id: first,
          subject: "The plot",
          see: 45,
          hide: choice().hide,
          lastReadAt: expect.any(String) as string,
        },
      ],
    })
    const [one] = list.conversations
    expect(Date.parse(one?.until ?? "") - Date.parse(one?.since ?? "")).toBe(
      30 * DAY
    )
    expect(ids(await listed(Date.now() + 31 * DAY))).toEqual([])
  })

  it("says so where the rules would let the assistant read them anyway", async () => {
    await m.heard()
    m.sign(emailRules({ act: 1, see: 60, hide: [] }))
    expect((await listed()).conversations).toMatchObject([{ byRules: true }])
  })

  it("leaves out an email that is on its way, and one that was not sent", async () => {
    const waiting = await m.email({ replies: "summary" })
    m.approve(waiting.id)
    expect(ids(await listed())).toEqual([])
    m.gmail.answer = () => new Response("no", { status: 400 })
    await m.execute(waiting.id)
    expect(ids(await listed())).toEqual([])
    expect(await m.replies(waiting.id)).toMatchObject({ state: "not_sent" })
  })
})

describe("stopping", () => {
  it("ends one with a session alone, and leaves the others", async () => {
    const first = await m.heard()
    const second = await m.heard({ subject: "Tools" })
    const stop = () => call("POST", "/assistant/listening/stop", { id: first })
    expect(ids(listOf(await stop()))).toEqual([second])
    // A second tap on the same one is no error.
    expect(ids(listOf(await stop()))).toEqual([second])
    expect(await m.replies(first)).toMatchObject({ state: "ended" })
    expect(m.audit("access.narrowed").map(({ target }) => target)).toEqual([
      "email-replies",
    ])
  })

  it("ends all of them, one whose email is on its way included, and none that comes after", async () => {
    await m.heard()
    const going = await m.email({ subject: "Tools", replies: "summary" })
    m.approve(going.id)
    const waiting = await m.email({ subject: "Seeds", replies: "summary" })
    expect(
      ids(listOf(await call("POST", "/assistant/listening/stop")))
    ).toEqual([])
    await m.execute(going.id)
    expect(ids(await listed())).toEqual([])
    // The owner signs this one after the stop, with the choice in view.
    await m.allow(waiting.id)
    expect(ids(await listed())).toEqual([waiting.id])
  })

  it.each([
    ["GET", "/assistant/listening"],
    ["POST", "/assistant/listening/stop"],
  ] as const)("%s %s needs a session", async (method, path) => {
    expect(await call(method, path, {}, { session: false })).toMatchObject({
      status: 401,
    })
  })

  it("refuses a body it cannot read, and stops nothing", async () => {
    const id = await m.heard()
    expect(
      await call("POST", "/assistant/listening/stop", { conversation: id })
    ).toMatchObject({ status: 400 })
    expect(ids(await listed())).toEqual([id])
  })
})

describe("invariant: a stop that cannot be verified opens nothing", () => {
  it.each([
    [
      "changed",
      'UPDATE control_narrowed SET payload_json = \'{"stopped":[],"upTo":0}\'',
    ],
    ["gone", "DELETE FROM control_narrowed"],
  ])("where it is %s", async (_, change) => {
    const first = await m.heard()
    const second = await m.heard({ subject: "Tools" })
    stopListening(m.db, first, Date.now())
    m.db.exec(change)
    expect(listeningVerified(m.db)).toBe(false)
    expect(await listed()).toEqual({ verified: false, conversations: [] })
    for (const id of [first, second])
      expect(await m.replies(id)).toMatchObject({ state: "ended" })
    expect(m.mail.asked).toEqual([])
    // Nor is one said to be stopped. Stopping all of them starts over.
    expect(
      await call("POST", "/assistant/listening/stop", { id: second })
    ).toMatchObject({ status: 503, body: { code: "unavailable" } })
    expect(listOf(await call("POST", "/assistant/listening/stop"))).toEqual({
      verified: true,
      conversations: [],
    })
  })

  it("and neither do rules that do not verify", async () => {
    const id = await m.heard()
    m.db.exec("UPDATE approved_access_rules SET payload_json = '{}'")
    expect(await listed()).toEqual({ verified: false, conversations: [] })
    expect(m.listening()).toEqual([])
    await expect(m.replies(id)).rejects.toThrow("Unknown tool")
    expect(
      await call("POST", "/assistant/listening/stop", { id })
    ).toMatchObject({ status: 503 })
  })
})

describe("invariant: what ends a conversation once and for all", () => {
  /** Signs over the routes, as the app does. */
  const signOver = async (rules: GateAccessRules): Promise<Reply> => {
    const prepared = validateGateAccessPrepared(
      (
        await call("POST", "/access/prepare", {
          rules,
          replaces: accessHash(m.accessNow().layers),
        })
      ).body
    )
    if (!prepared.ok) throw new Error(prepared.errors.join("; "))
    const { value } = prepared.value
    const { request } = controlAuthorization(m.db, {
      ...prepared.value,
      purpose: "policy.set",
      target: "access-rules",
      payload: canonicalize(value),
    })
    return call("POST", "/access/complete", { value, authorization: request })
  }

  it("signing rules after ones that did not verify", async () => {
    const id = await m.heard()
    const same = emailRules({ act: 1, see: 0, hide: [] })
    m.db.exec("UPDATE approved_access_rules SET payload_json = '{}'")
    expect(await signOver(same)).toMatchObject({ status: 200 })
    expect(await listed()).toEqual({ verified: true, conversations: [] })
    expect(await m.replies(id)).toMatchObject({ state: "ended" })
  })

  it("but not signing the same rules again", async () => {
    const rules = emailRules({ act: 1, see: 0, hide: [] })
    m.sign(rules)
    const id = await m.heard()
    expect(await signOver(rules)).toMatchObject({ status: 200 })
    expect(ids(await listed())).toEqual([id])
  })

  const remove = (connector: string) =>
    call("POST", `/admin/connectors/${connector}/remove`)

  it("removing the mail account they are in", async () => {
    const id = await m.heard()
    const going = await m.email({ subject: "Tools", replies: "summary" })
    m.approve(going.id)
    expect(await remove("proton-mail")).toMatchObject({ status: 200 })
    expect(ids(await listed())).toEqual([id])
    expect(await remove("gmail")).toMatchObject({ status: 200 })
    await m.execute(going.id)
    expect(ids(await listed())).toEqual([])
    for (const ended of [id, going.id])
      expect(await m.replies(ended)).toMatchObject({ state: "ended" })
    // Only an email approved after it opens another.
    const later = await m.heard({ subject: "Seeds" })
    expect(ids(await listed())).toEqual([later])
  })

  it("removing it while the rules do not verify", async () => {
    await m.heard()
    const kept = m.db
      .prepare("SELECT payload_json FROM approved_access_rules")
      .get()?.["payload_json"]
    m.db.exec("UPDATE approved_access_rules SET payload_json = '{}'")
    expect(await remove("gmail")).toMatchObject({ status: 200 })
    m.db
      .prepare("UPDATE approved_access_rules SET payload_json = ?")
      .run(String(kept))
    expect(await listed()).toEqual({ verified: true, conversations: [] })
  })
})

describe("the approval card", () => {
  const prepared = async (id: string) => {
    const reply = await call("POST", `/approvals/${id}/nonce`)
    const checked = validateGatePrepareApproval(reply.body)
    if (!checked.ok) throw new Error(JSON.stringify(reply))
    return checked.value
  }

  it("has the choice in what is signed, and takes the passkey", async () => {
    const { id } = await m.email({ replies: "summary" })
    const card = await prepared(id)
    expect(card.confirm).toBe("passkey")
    expect(card.repliesMost).toBeUndefined()
    expect(JSON.parse(card.payload)).toMatchObject({ replies: choice() })
  })

  it("says the most the owner's own rules leave of any choice", async () => {
    m.sign(
      emailRules(
        { act: 1 },
        { groups: [ada], lines: [{ ...ADA_LINE, see: 60, hide: ["when"] }] }
      )
    )
    const { id } = await m.email({ replies: "summary" })
    expect((await prepared(id)).repliesMost).toEqual({
      see: 60,
      hide: ["when"],
    })
    const plain = await m.email({ subject: "Tools" })
    expect((await prepared(plain.id)).repliesMost).toBeUndefined()
  })

  it("has it again where an email that was altered is sent as it was approved", async () => {
    m.sign(
      emailRules(
        { act: 1 },
        { groups: [ada], lines: [{ ...ADA_LINE, see: 60, hide: ["when"] }] }
      )
    )
    const { id } = await m.email({ replies: "summary" })
    m.approve(id)
    m.db
      .prepare(
        "UPDATE intents SET payload_json = replace(payload_json, '\"see\":45', '\"see\":100') WHERE id = ?"
      )
      .run(id)
    await m.execute(id)
    const reply = await call("POST", `/executions/${id}/altered/resend`)
    const checked = validateGatePrepareApproval(reply.body)
    if (!checked.ok) throw new Error(JSON.stringify(reply))
    expect(checked.value).toMatchObject({
      party: "claude",
      confirm: "passkey",
      repliesMost: { see: 60, hide: ["when"] },
    })
    expect(JSON.parse(checked.value.payload)).toMatchObject({
      replies: choice(),
    })
    expect(m.listening()).toEqual([])
  })
})

describe("turning email down", () => {
  const open = emailRules({ act: 1, see: 60, hide: [] })

  it("ends every conversation", async () => {
    m.sign(open)
    await m.heard()
    const rules = emailRules({ act: 1, see: 20, hide: [] })
    expect(await closeTo(rules)).toMatchObject({ status: 200 })
    expect(ids(await listed())).toEqual([])
  })

  it.each<[string, GateAccessRules, GateAccessRules]>([
    [
      "Claude may do nothing in it any more",
      emailRules({ act: 1, see: 0, hide: [] }),
      emailRules({ act: 0, see: 0, hide: [] }),
    ],
    [
      "the dial is at nothing and no line is left",
      emailRules({ act: 1, see: 0, hide: [] }),
      { ...emailRules({}), dial: 0, lines: [] },
    ],
  ])("ends every conversation once %s", async (_, before, after) => {
    m.sign(before)
    const id = await m.heard()
    expect(ids(await listed())).toEqual([id])
    expect(await closeTo(after)).toMatchObject({ status: 200 })
    expect(ids(await listed())).toEqual([])
    // Opening email again opens none of them.
    m.sign(before)
    expect(ids(await listed())).toEqual([])
    expect(await m.replies(id)).toMatchObject({ state: "ended" })
  })

  it.each([
    ["see", { see: 0, hide: [] }],
    ["act", { act: 0 as const }],
  ])("closes one person's replies by their %s alone", async (_, line) => {
    const rules = emailRules({ act: 1, see: 0, hide: [] })
    m.sign(rules)
    const both = await m.heard({ cc: ["bea@example.org"] })
    const alone = await m.heard({ subject: "Tools" })
    m.mail.replies = [{ id: "r1" }, { id: "r2", from: "bea@example.org" }]
    const from = async (id: string) =>
      ((await m.replies(id)) as { replies?: unknown[] }).replies
    expect(await from(both)).toHaveLength(2)
    await closeTo({
      ...rules,
      groups: [ada],
      lines: [...rules.lines, { ...ADA_LINE, ...line }],
    })
    expect(await from(both)).toHaveLength(1)
    expect(await from(alone)).toEqual([])
    expect((await listed()).conversations).toMatchObject([
      { id: alone, see: 0 },
      { id: both, see: 45 },
    ])
  })

  it("ends one whose email is still on its way", async () => {
    m.sign(open)
    const { id } = await m.email({ replies: "summary" })
    m.approve(id)
    await closeTo(emailRules({ act: 1, see: 0, hide: [] }))
    await m.execute(id)
    expect(ids(await listed())).toEqual([])
  })

  it("leaves them where something else is closed", async () => {
    m.sign(open)
    const id = await m.heard()
    const person: GateAccessRules = {
      ...open,
      groups: [{ ...ada, match: ["cy@example.net"] }],
      lines: [...open.lines, { ...ADA_LINE, see: 0, hide: [] }],
    }
    await closeTo(person)
    expect(ids(await listed())).toEqual([id])
  })

  it.each<[string, GateAccessRules, boolean]>([
    ["less", emailRules({ see: 20, hide: [] }), true],
    ["more hidden", emailRules({ see: 60, hide: ["people"] }), true],
    ["the same", emailRules({ see: 60, hide: [] }), false],
    ["more", emailRules({ see: 100, hide: [] }), false],
    [
      "nothing for somebody else",
      emailRules(
        { see: 60, hide: [] },
        { lines: [{ party: "eido", thing: "area:email", see: 0, hide: [] }] }
      ),
      false,
    ],
  ])("counts %s as %s", (_, after, ends) => {
    expect(
      endsListening([emailRules({ see: 60, hide: [] })], [after], ["claude"])
    ).toBe(ends)
  })

  it.each([
    [2, 1, true],
    [1, 0, true],
    [1, 1, false],
    [1, 2, false],
  ] as const)("goes from what may be done, %s, to %s", (was, is, ends) => {
    expect(
      endsListening(
        [emailRules({ act: was })],
        [emailRules({ act: is })],
        ["claude"]
      )
    ).toBe(ends)
  })
})

describe("what the owner's lines leave of a choice", () => {
  const heard = (over: Partial<Listening> = {}): Listening => ({
    id: "one",
    party: "claude",
    connector: "gmail",
    from: undefined,
    people: [ADA, "bea@example.org"],
    to: [ADA],
    subject: "The plot",
    choice: choice({ see: 100, hide: [] }),
    signed: true,
    since: "",
    until: "",
    ...over,
  })
  const closed: GateAccessRules = emailRules(
    { act: 1 },
    { groups: [ada], lines: [{ ...ADA_LINE, see: 5, hide: [] }] }
  )
  const from = (address: string) => ({
    facts: { addresses: [address] },
    matches: { topics: [], unjudged: [] },
  })

  it("invariant: a line drawn from the email never outweighs a closer one, in either layer", () => {
    const layersOf = [
      [closed],
      [emailRules({ act: 1 }), closed],
      [closed, emailRules({ act: 1 })],
    ]
    for (const layers of layersOf) {
      expect(decideReply(layers, heard(), from(ADA)).see).toBe(5)
      expect(decideReply(layers, heard(), from("bea@example.org")).see).toBe(
        100
      )
    }
  })

  it("is said by the most that anyone's reply gives, and by nothing once all are closed", () => {
    const layers = [closed]
    expect(givenOf({ layers }, heard())).toMatchObject({ see: 100, hide: [] })
    expect(givenOf({ layers }, heard({ people: [ADA] })).see).toBe(5)
    const shut = emailRules(
      { act: 1 },
      {
        groups: [ada],
        lines: [{ ...ADA_LINE, see: 0, hide: [] }],
      }
    )
    const some = heard({ choice: choice() })
    expect(givenOf({ layers: [shut] }, some)).toMatchObject({
      see: 45,
      hide: choice().hide,
    })
    expect(givenOf({ layers: [shut] }, heard({ people: [ADA] })).see).toBe(0)
  })

  it("is what the choice and the most they leave of any have in common", () => {
    const layers = [
      closed,
      emailRules(
        { act: 1 },
        { lines: [{ ...ADA_LINE, see: 60, hide: ["when"] }] }
      ),
      emailRules(
        { act: 1 },
        {
          groups: [ada],
          lines: [
            { ...ADA_LINE, see: 60, hide: ["when"] },
            { party: "claude", thing: "group:email/ada", hide: ["people"] },
          ],
        }
      ),
    ]
    for (const layer of layers) {
      const most = givenOf({ layers: [layer] }, heard())
      for (const see of [5, 25, 45, 60, 100])
        for (const hide of [[], ["numbers"], ["amounts", "when"]] as const)
          expect(
            givenOf(
              { layers: [layer] },
              heard({ choice: choice({ see, hide: [...hide] }) })
            )
          ).toMatchObject(joinReading({ see, hide: [...hide] }, most))
    }
  })

  it("invariant: an email nobody signed opens nothing", () => {
    expect(
      decideReply([emailRules({ act: 1 })], heard({ signed: false }), from(ADA))
        .see
    ).toBe(0)
    expect(
      decideReply(
        [emailRules({ see: 60, hide: ["people"] })],
        heard({ signed: false, choice: choice() }),
        from(ADA)
      )
    ).toMatchObject({
      see: 45,
      hide: expect.arrayContaining(["people", "numbers"]) as string[],
    })
  })
})

describe("many stops", () => {
  it("are kept as one place in the log once all are stopped", async () => {
    const id = await m.heard()
    stopListening(m.db, id, Date.now())
    stopAllListening(m.db)
    const row = m.db.prepare("SELECT payload_json FROM control_narrowed").all()
    expect(JSON.stringify(row)).not.toContain(id)
    expect(m.listening()).toEqual([])
  })
})
