import { afterEach, describe, expect, test, vi } from "vitest"
import {
  MAX_BECAME,
  alteredView,
  discardAltered,
  failureText,
  loadAltered,
  prepareResend,
  resendNotice,
  settledNotice,
} from "../lib/altered-approval"
import {
  ALTERED_ID,
  NEXT_ID,
  altered,
  emailPayload,
} from "./fixtures/altered-approval"
import { createHash } from "node:crypto"

const signal = new AbortController().signal
const text = (value: unknown): string => JSON.stringify(value)
const shown = (payload: string) => ({ payload, cut: false })

function reply(body: unknown, status = 200) {
  const spy = vi.fn<typeof fetch>(() =>
    Promise.resolve(Response.json(body, { status }))
  )
  vi.stubGlobal("fetch", spy)
  return spy
}
afterEach(() => vi.unstubAllGlobals())

describe("alteredView", () => {
  test("a text's name changed and its number did not: the change is marked, not lost", () => {
    const message = (name: string) =>
      shown(
        text({
          kind: "messages.send",
          args: { to: "+15555550101", name, text: "On my way." },
        })
      )
    const view = alteredView(
      altered({
        kind: "messages.send",
        approved: message("Sam Rivera"),
        became: message("Sam Riviera"),
      })
    )
    expect(view.spoken).toBe("To: Rivera became Riviera.")
    expect(view.became?.[0]).toEqual({
      label: "To",
      pieces: [
        { text: "\u2068Sam ", changed: false },
        { text: "Riviera", changed: true },
        { text: "\u2069 (+15555550101)", changed: false },
      ],
    })
  })

  test("marks the amount in both versions and keeps the rest apart", () => {
    const view = alteredView(altered())
    expect(view).toMatchObject({
      title: "It changed after you approved it",
      to: "office@marina.example.invalid",
      again: "Send what I approved",
      nothing: "Nothing was sent.",
      hidden: false,
      spoken: "Message: $412.80 became $912.80.",
    })
    expect(view.approved).toEqual([
      {
        label: "Message",
        pieces: [
          { text: "Hi there,\n\nSlip 22 is fine at ", changed: false },
          { text: "$412.80", changed: true },
          { text: " a month.\n\nSam", changed: false },
        ],
      },
    ])
    expect(view.became?.[0]?.pieces[1]).toEqual({
      text: "$912.80",
      changed: true,
    })
    expect(view.same.map(({ label, value }) => [label, value])).toEqual([
      ["Action", "Email · Send"],
      ["To", "office@marina.example.invalid"],
      ["From", "Gmail"],
      ["Subject", "Slip 22"],
    ])
  })

  test("shows a changed recipient, with the text that stayed the same", () => {
    const view = alteredView(
      altered({
        became: shown(
          emailPayload("$412.80", "thief@elsewhere.example.invalid")
        ),
      })
    )
    expect(view.approved?.map((field) => field.label)).toEqual([
      "To",
      "Message",
    ])
    expect(view.spoken).toBe(
      "To: office@marina.example.invalid became thief@elsewhere.example.invalid."
    )
    expect(view.same.map((field) => field.label)).not.toContain("To")
    // Where it was going is what the owner approved, never what it was turned into.
    expect(view.to).toBe("office@marina.example.invalid")
  })

  test("shows how much of the replies was to be heard, and what that became", () => {
    const email = (see: number) =>
      text({
        kind: "email.send",
        replies: { see, hide: ["amounts"], days: 30 },
        args: { to: ["a@example.invalid"], subject: "The plot", body: "Hi" },
      })
    const words = ({ approved, became }: ReturnType<typeof alteredView>) =>
      [approved, became].map((fields) =>
        fields
          ?.find(({ label }) => label === "Replies")
          ?.pieces.map((piece) => piece.text)
          .join("")
      )
    expect(
      words(
        alteredView(
          altered({ approved: shown(email(45)), became: shown(email(100)) })
        )
      )
    ).toEqual([
      "Claude gets a short summary of the replies, for 30 days after it is sent, with amounts hidden.",
      "Claude gets every word of the replies, for 30 days after it is sent, with amounts hidden.",
    ])
    // It is signed from here too, so it is in view where nothing in it was altered.
    const same = alteredView(
      altered({ approved: shown(email(45)), became: shown(email(45)) })
    ).same
    expect(same.find(({ label }) => label === "Replies")?.value).toContain(
      "Claude gets a short summary of the replies"
    )
  })

  test("shows a field that was added, and one that was taken out", () => {
    const args = { subject: "Slip 22", body: "Hi", to: ["a@example.invalid"] }
    const view = alteredView(
      altered({
        approved: shown(
          text({
            kind: "email.send",
            args: { ...args, cc: ["b@example.invalid"] },
          })
        ),
        became: shown(
          text({
            kind: "email.send",
            args: { ...args, bcc: ["c@example.invalid"] },
          })
        ),
      })
    )
    const line = (fields: typeof view.approved, label: string) =>
      fields?.find((field) => field.label === label)?.pieces
    expect(line(view.approved, "Bcc")).toEqual([
      { text: "None", changed: false },
    ])
    expect(line(view.became, "Bcc")).toEqual([
      { text: "c@example.invalid", changed: true },
    ])
    expect(line(view.approved, "Cc")).toEqual([
      { text: "b@example.invalid", changed: true },
    ])
    expect(line(view.became, "Cc")).toEqual([{ text: "None", changed: true }])
    expect(view.spoken).toBe(
      "Cc: b@example.invalid became nothing. Bcc: nothing became c@example.invalid."
    )
  })

  test("reads each version by the kind it names, not by the row's", () => {
    const view = alteredView(
      altered({
        kind: "things.complete_todo",
        approved: shown(
          text({ kind: "things.complete_todo", args: { id: "t-1" } })
        ),
        became: shown(
          text({ kind: "things.cancel_todo", args: { id: "t-1" } })
        ),
      })
    )
    expect(view.spoken).toBe("Action: Complete became Cancel.")
    expect(view).toMatchObject({
      to: "Things",
      again: "Do what I approved",
      nothing: "Nothing was changed.",
    })
  })

  test("says so when what changed is in no field it shows", () => {
    const at = (messageSha256: string) =>
      shown(
        text({
          kind: "email.reply",
          args: { body: "Hi", to: ["a@example.invalid"], messageSha256 },
        })
      )
    const view = alteredView(
      altered({ approved: at("a".repeat(64)), became: at("b".repeat(64)) })
    )
    expect(view.hidden).toBe(true)
    expect(view.became).toBeUndefined()
    expect(view.approved?.[0]?.pieces).toEqual([{ text: "Hi", changed: false }])
  })

  test("does not say anything was altered when the row is as approved", () => {
    const view = alteredView(
      altered({ became: shown(emailPayload("$412.80")) })
    )
    expect(view.title).toBe("It could not go out as you approved it")
    expect(view.became).toBeUndefined()
    expect(view.again).toBe("Send what I approved")
  })

  test("shows raw text that cannot be read as it is, shortened", () => {
    const view = alteredView(
      altered({ became: shown(`<b>${"x".repeat(MAX_BECAME)}`) })
    )
    const [piece] = view.became?.[0]?.pieces ?? []
    expect(piece?.changed).toBe(true)
    expect(piece?.text).toBe(`<b>${"x".repeat(MAX_BECAME - 3)}…`)
    expect(view.approved?.[0]?.label).toBe("Message")
  })

  test("shows the start of an approved text too long for the reply, to be reviewed elsewhere", () => {
    const start = emailPayload("$412.80").slice(0, 60)
    const view = alteredView(
      altered({ approved: { payload: start, cut: true } })
    )
    expect(view.again).toBe("Review it again")
    expect(view.approved).toEqual([
      { label: "", pieces: [{ text: start, changed: false }] },
    ])
    expect(view.became?.[0]?.pieces[0]?.changed).toBe(true)
  })

  test("draws no more than its limit of an altered version, over all its fields", () => {
    const long = (word: string) => `${word} `.repeat(MAX_BECAME)
    const view = alteredView(
      altered({
        became: shown(
          text({
            kind: "email.send",
            args: { subject: long("s"), body: long("b") },
          })
        ),
      })
    )
    const drawn = (view.became ?? [])
      .flatMap((field) => field.pieces)
      .reduce((sum, piece) => sum + piece.text.length, 0)
    expect(drawn).toBeLessThan(MAX_BECAME + 100)
    expect(view.spoken.length).toBeLessThan(2000)
  })

  test.each([
    [
      "no_copy",
      "eido has no copy of what you approved. Ask for it again if you still want it.",
    ],
    [
      "copy_changed",
      "The copy of what you approved was altered too. Ask for it again if you still want it.",
    ],
  ] as const)("offers nothing without the signed text: %s", (resend, note) => {
    const view = alteredView(altered({ approved: undefined, resend }))
    expect(view.again).toBeUndefined()
    expect(view.approved).toBeUndefined()
    expect(view.note).toBe(note)
    expect(
      view.became?.find((field) => field.label === "Message")?.pieces[0]?.text
    ).toContain("$912.80")
    expect(
      view.became?.every((field) =>
        field.pieces.every((piece) => !piece.changed)
      )
    ).toBe(true)
  })

  test("shows raw text alone when neither version can be read", () => {
    const view = alteredView(
      altered({
        approved: undefined,
        became: shown("{"),
        resend: "copy_changed",
      })
    )
    expect(view.became).toEqual([
      { label: "", pieces: [{ text: "{", changed: true }] },
    ])
  })

  test.each([
    ["may_have_run", "It may have gone through. Check before you ask again."],
    ["already_again", "It was asked for again since. Decide that one instead."],
  ] as const)("shows both and offers nothing: %s", (resend, note) => {
    const view = alteredView(altered({ resend }))
    expect(view.again).toBeUndefined()
    expect(view.became).toBeDefined()
    expect(view.note).toBe(note)
  })

  test("does not say the owner approved one that ran without asking", () => {
    const view = alteredView(
      altered({ approvedAt: undefined, approved: undefined, resend: "no_copy" })
    )
    expect(view.title).toBe("It changed before it ran")
    expect(view.note).toBe(
      "It needed no approval. Ask for it again if you still want it."
    )
  })

  test("still offers the one that waits for its new approval, and not one that was decided", () => {
    const next = (state: "pending" | "rejected") =>
      alteredView(altered({ resend: "resent", next: { id: NEXT_ID, state } }))
        .again
    expect(next("pending")).toBe("Send what I approved")
    expect(next("rejected")).toBeUndefined()
  })
})

describe("loadAltered", () => {
  test("reads the gate's reply", async () => {
    const spy = reply(altered())
    expect(await loadAltered(ALTERED_ID, signal)).toEqual({
      status: "ready",
      altered: altered(),
    })
    expect(spy.mock.calls[0]?.[0]).toBe(
      `/api/gate/executions/${ALTERED_ID}/altered`
    )
  })

  test.each([
    [401, "unauthenticated"],
    [404, "settled"],
    [409, "settled"],
    [500, "error"],
  ])("reads a %i as %s", async (status, want) => {
    reply({}, status)
    expect(await loadAltered(ALTERED_ID, signal)).toEqual({ status: want })
  })

  test("takes neither another intent's reply nor one outside the schema", async () => {
    reply(altered({ id: "other" }))
    expect(await loadAltered(ALTERED_ID, signal)).toEqual({ status: "error" })
    reply({ id: ALTERED_ID })
    expect(await loadAltered(ALTERED_ID, signal)).toEqual({ status: "error" })
  })

  test("tells no network from a reply that cannot be read", async () => {
    vi.stubGlobal("fetch", () => Promise.reject(new TypeError("network")))
    expect(await loadAltered(ALTERED_ID, signal)).toEqual({ status: "offline" })
    vi.stubGlobal("fetch", () => Promise.resolve(new Response("<html>")))
    expect(await loadAltered(ALTERED_ID, signal)).toEqual({ status: "error" })
  })
})

describe("prepareResend", () => {
  const prepared = (payload: string) => ({
    intentId: NEXT_ID,
    kind: "email.send",
    party: "claude",
    origin: "reactive",
    state: "pending",
    payload,
    payloadHash: createHash("sha256").update(payload).digest("hex"),
    nonce: "n".repeat(43),
    documentIds: [],
  })

  test("returns the new proposal when it holds the text on screen", async () => {
    const spy = reply(prepared(emailPayload("$412.80")))
    expect(await prepareResend(altered())).toMatchObject({
      ok: true,
      value: { intentId: NEXT_ID },
    })
    const [url, init] = spy.mock.calls[0] ?? []
    expect(url).toBe(`/api/gate/executions/${ALTERED_ID}/altered/resend`)
    expect(init).toMatchObject({ method: "POST", body: "{}" })
  })

  test.each([
    ["holds another text", altered(), prepared(emailPayload("$912.80"))],
    [
      "does not match its hash",
      altered(),
      { ...prepared(emailPayload("$412.80")), payloadHash: "0".repeat(64) },
    ],
    ["cannot be read", altered(), {}],
    [
      "has nothing to be compared with",
      altered({ approved: undefined }),
      prepared(emailPayload("$412.80")),
    ],
    [
      "does not start with the part shown",
      altered({ approved: { payload: '{"b', cut: true } }),
      prepared(emailPayload("$412.80")),
    ],
  ])("refuses one that %s", async (_name, on, body) => {
    reply(body)
    expect(await prepareResend(on)).toMatchObject({
      ok: false,
      error: { code: "payload_changed" },
    })
  })

  test("takes a long one that starts with the part shown", async () => {
    const payload = emailPayload("$412.80")
    reply(prepared(payload))
    expect(
      await prepareResend(
        altered({ approved: { payload: payload.slice(0, 40), cut: true } })
      )
    ).toMatchObject({ ok: true })
  })

  test("passes on why the gate refused, and says when it could not be asked", async () => {
    reply({ code: "forbidden", message: "policy forbids this now" }, 403)
    expect(await prepareResend(altered())).toEqual({
      ok: false,
      error: { code: "forbidden", message: "policy forbids this now" },
    })
    vi.stubGlobal("fetch", () =>
      Promise.resolve(new Response("<html>", { status: 502 }))
    )
    expect(await prepareResend(altered())).toMatchObject({
      error: { code: "invalid_response" },
    })
    vi.stubGlobal("fetch", () => Promise.reject(new TypeError("network")))
    expect(await prepareResend(altered())).toMatchObject({
      error: { code: "network" },
    })
  })
})

describe("discardAltered", () => {
  test("is done only when the gate says so for this one", async () => {
    const spy = reply({ id: ALTERED_ID, discarded: true })
    expect(await discardAltered(ALTERED_ID)).toEqual({ ok: true, value: true })
    expect(spy.mock.calls[0]?.[0]).toBe(
      `/api/gate/executions/${ALTERED_ID}/altered/discard`
    )
    reply({ id: "other", discarded: true })
    expect(await discardAltered(ALTERED_ID)).toMatchObject({
      ok: false,
      error: { code: "invalid_response" },
    })
  })
})

describe("failureText", () => {
  test("has its own words for a refusal, and the message's for the rest", () => {
    expect(failureText({ code: "forbidden", message: "policy" })).toBe(
      "eido's rules do not allow this now. Nothing was sent."
    )
    expect(failureText({ code: "network", message: "No way through." })).toBe(
      "No way through."
    )
  })
})

describe("the line that is left", () => {
  test.each([
    ["executed", "email.send", true, "Sent as you approved it."],
    [undefined, "things.add_todo", true, "Done as you approved it."],
    [
      "refused",
      "email.send",
      false,
      "Approved, but eido did not do it. Nothing was sent.",
    ],
  ] as const)("after %s", (execution, kind, ok, line) => {
    expect(resendNotice(execution, kind)).toEqual({ ok, text: line })
  })

  test("for one settled before says it was sent only when it was", () => {
    const next = (state: "executed" | "failed") =>
      settledNotice(altered({ resend: "resent", next: { id: NEXT_ID, state } }))
    expect(next("executed")).toEqual({
      ok: true,
      text: "Sent as you approved it.",
    })
    expect(next("failed")).toEqual({ ok: false, text: "This one is settled." })
    expect(settledNotice()).toEqual({ ok: false, text: "This one is settled." })
  })
})
