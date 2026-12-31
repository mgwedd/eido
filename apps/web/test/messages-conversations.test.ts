// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import {
  allowlistFrom,
  browserMessagesDevice,
  changeText,
  checkedAllowlist,
  differs,
  formatLastActivity,
  handlesOf,
  listChange,
  loadConversations,
  MESSAGES_FAILURES,
  prepareAllowlist,
  reviewRows,
  rowChange,
  signAllowlist,
  signedGuids,
  type MessagesDevice,
} from "@/lib/messages-conversations"
import {
  direct,
  entries,
  groupOfThree,
  now,
  pendingDraft,
  preparedAllowlist,
  preparedFor,
  signedList,
} from "./fixtures/messages"
import { stubWebAuthnGlobals } from "./push-device"

const LIST = "/api/gate/messages/conversations"
const PREPARE = "/api/gate/messages/conversations/prepare"
const COMPLETE = "/api/gate/messages/conversations/complete"

type Routes = Record<string, () => Response>

function gate(routes: Routes) {
  const calls: { url: string; body: unknown }[] = []
  vi.stubGlobal(
    "fetch",
    vi.fn((input: string, init?: RequestInit) => {
      calls.push({
        url: input,
        body:
          typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      })
      const handler = routes[input]
      return handler
        ? Promise.resolve(handler())
        : Promise.reject(new TypeError("net"))
    })
  )
  return calls
}

const json =
  (body: unknown, status = 200) =>
  () =>
    new Response(JSON.stringify(body), { status })
const apiError = (code: string, status: number) =>
  json({ code, message: "refused" }, status)

beforeEach(() => stubWebAuthnGlobals())
afterEach(() => vi.unstubAllGlobals())

describe("formatLastActivity", () => {
  const at = (month: number, day: number, hour = 12, minute = 0) =>
    new Date(2026, month, day, hour, minute).toISOString()

  test.each([
    ["earlier today", at(9, 7, 0, 5), "Today 00:05"],
    ["yesterday", at(9, 6, 23, 59), "Yesterday"],
    ["two days ago names the weekday", at(9, 5), "Mon"],
    ["six days ago is still a weekday", at(9, 1), "Thu"],
    ["seven days ago is a date", at(8, 30), "30 Sep"],
    ["earlier this year", at(0, 3), "3 Jan"],
    ["a previous year", new Date(2025, 11, 30, 9, 0).toISOString(), "2025"],
  ])("%s", (_name, iso, expected) => {
    expect(formatLastActivity(iso, now)).toBe(expected)
  })

  test("a conversation with no messages says so", () => {
    expect(formatLastActivity(null, now)).toBe("No activity")
  })

  test("a timestamp that is not a date says so", () => {
    expect(formatLastActivity("last tuesday", now)).toBe("No activity")
  })
})

describe("the edited list", () => {
  const signed = new Set(signedList.conversations)

  test("signedGuids holds only the approved conversations", () => {
    expect([...signedGuids(entries.conversations)]).toEqual([
      "chat-0001",
      "chat-0003",
    ])
  })

  test.each([
    [true, true, "keeping"],
    [true, false, "removing"],
    [false, true, "adding"],
    [false, false, "none"],
  ] as const)(
    "signed %s, selected %s is %s",
    (isSigned, selected, expected) => {
      expect(rowChange(isSigned, selected)).toBe(expected)
    }
  )

  test("counts what is added and what is removed", () => {
    expect(listChange(signed, new Set(pendingDraft.conversations))).toEqual({
      adding: 2,
      removing: 1,
    })
  })

  test("the signed list itself changes nothing", () => {
    const change = listChange(signed, new Set(signedList.conversations))
    expect(differs(change)).toBe(false)
    expect(changeText(change)).toBe("No changes")
  })

  test("one addition alone is a change", () => {
    const change = listChange(
      signed,
      new Set(["chat-0001", "chat-0003", "chat-0006"])
    )
    expect(differs(change)).toBe(true)
    expect(changeText(change)).toBe("1 to add · 0 to remove")
  })

  test("one removal alone is a change", () => {
    const change = listChange(signed, new Set(["chat-0001"]))
    expect(changeText(change)).toBe("0 to add · 1 to remove")
  })

  test("the request keeps the reader's order, not the selection's", () => {
    expect(
      allowlistFrom(entries.conversations, new Set(["chat-0006", "chat-0001"]))
    ).toEqual({ conversations: ["chat-0001", "chat-0006"] })
  })

  test("a guid the reader no longer reports is left out of the request", () => {
    expect(
      allowlistFrom(entries.conversations, new Set(["chat-0001", "gone"]))
    ).toEqual({ conversations: ["chat-0001"] })
  })

  test("the review lists every conversation that is kept, added or removed", () => {
    const rows = reviewRows(entries.conversations, {
      conversations: ["chat-0001", "chat-0002", "chat-0006"],
    })
    expect(rows.map((row) => [row.conversation.guid, row.change])).toEqual([
      ["chat-0001", "keeping"],
      ["chat-0002", "adding"],
      ["chat-0003", "removing"],
      ["chat-0006", "adding"],
    ])
  })
})

describe("handlesOf", () => {
  test("joins the handles", () => {
    expect(handlesOf(groupOfThree)).toBe(
      "+1 555 0102, +1 555 0103, +1 555 0104"
    )
  })

  test("falls back to the name, then the guid, when there are no handles", () => {
    expect(
      handlesOf({ ...direct, participants: [], displayName: "Family" })
    ).toBe("Family")
    expect(handlesOf({ ...direct, participants: [], displayName: null })).toBe(
      "chat-0001"
    )
  })
})

describe("loadConversations", () => {
  test("reads the conversations with their signed flags", async () => {
    const calls = gate({ [LIST]: json(entries) })
    const load = await loadConversations()
    expect(load).toEqual({
      status: "ready",
      conversations: entries.conversations,
    })
    expect(calls.map((call) => call.url)).toEqual([LIST])
  })

  test("an expired session is reported as expired", async () => {
    gate({ [LIST]: json({}, 401) })
    expect(await loadConversations()).toEqual({ status: "expired" })
  })

  test("a reader without Full Disk Access is told apart from one that is down", async () => {
    gate({ [LIST]: apiError("auth_failed", 502) })
    expect(await loadConversations()).toEqual({ status: "no-access" })
    gate({ [LIST]: apiError("unavailable", 502) })
    expect(await loadConversations()).toEqual({ status: "unreachable" })
  })

  test("an error with no readable body is unreachable", async () => {
    gate({ [LIST]: () => new Response("<html>", { status: 502 }) })
    expect(await loadConversations()).toEqual({ status: "unreachable" })
  })

  test("a network failure is unreachable", async () => {
    gate({})
    expect(await loadConversations()).toEqual({ status: "unreachable" })
  })

  test("an answer that is not the schema is unreachable", async () => {
    gate({ [LIST]: json({ conversations: [{ guid: 1 }] }) })
    expect(await loadConversations()).toEqual({ status: "unreachable" })
  })

  test("an answer that is not JSON is unreachable", async () => {
    gate({ [LIST]: () => new Response("nope") })
    expect(await loadConversations()).toEqual({ status: "unreachable" })
  })
})

describe("checkedAllowlist", () => {
  const request = { conversations: ["chat-0001", "chat-0002"] }

  test("accepts the gate's answer when the hash and challenge are the ones computed by hand", async () => {
    const checked = await checkedAllowlist(request, preparedFor(request))
    expect(Buffer.from(checked?.challenge ?? []).toString("base64url")).toBe(
      preparedFor(request).challenge
    )
  })

  test("rejects a payload hash that is not the hash of the list", async () => {
    expect(
      await checkedAllowlist(
        request,
        preparedFor(request, { payloadHash: "0".repeat(64) })
      )
    ).toBeUndefined()
  })

  test("rejects a challenge that binds anything else", async () => {
    const other = preparedFor(request, { nonce: "M".repeat(43) })
    expect(
      await checkedAllowlist(request, {
        ...preparedFor(request),
        challenge: other.challenge,
      })
    ).toBeUndefined()
  })

  test("rejects a list with an extra, missing or reordered conversation", async () => {
    const asked = { conversations: ["chat-0001", "chat-0002"] }
    for (const returned of [
      ["chat-0001"],
      ["chat-0001", "chat-0002", "chat-0003"],
      ["chat-0002", "chat-0001"],
      ["chat-0001", "chat-0003"],
    ])
      expect(
        await checkedAllowlist(asked, preparedFor({ conversations: returned }))
      ).toBeUndefined()
  })
})

describe("prepareAllowlist", () => {
  const request = { conversations: ["chat-0001", "chat-0002"] }

  test("posts the whole list and returns the checked challenge", async () => {
    const calls = gate({ [PREPARE]: json(preparedFor(request)) })
    const outcome = await prepareAllowlist(request)
    expect(outcome.ok).toBe(true)
    expect(calls).toEqual([{ url: PREPARE, body: { allowlist: request } }])
  })

  test("a list the gate prepared differently is refused on the device", async () => {
    gate({ [PREPARE]: json(preparedFor({ conversations: ["chat-0001"] })) })
    expect(await prepareAllowlist(request)).toEqual({
      ok: false,
      message: MESSAGES_FAILURES.mismatch,
    })
  })

  test("a conversation the Mac no longer has asks for a new review", async () => {
    gate({ [PREPARE]: apiError("invalid_request", 400) })
    expect(await prepareAllowlist(request)).toEqual({
      ok: false,
      message: MESSAGES_FAILURES.unknownConversation,
    })
  })

  test("a reader without Full Disk Access is named", async () => {
    gate({ [PREPARE]: apiError("auth_failed", 502) })
    expect(await prepareAllowlist(request)).toMatchObject({
      message: MESSAGES_FAILURES.noAccess,
    })
  })

  test("a reader that is down is unreachable", async () => {
    gate({ [PREPARE]: apiError("unavailable", 503) })
    expect(await prepareAllowlist(request)).toEqual({
      ok: false,
      message: MESSAGES_FAILURES.readerDown,
    })
  })

  test("another gate error is an unreadable answer", async () => {
    gate({ [PREPARE]: apiError("unauthorized", 403) })
    expect(await prepareAllowlist(request)).toMatchObject({
      message: MESSAGES_FAILURES.unreadable,
    })
  })

  test("a session that expired is reported as expired", async () => {
    gate({ [PREPARE]: json({}, 401) })
    expect(await prepareAllowlist(request)).toEqual({
      ok: false,
      expired: true,
    })
  })

  test("a gate that answers 502 with no body is down", async () => {
    gate({ [PREPARE]: () => new Response("", { status: 502 }) })
    expect(await prepareAllowlist(request)).toMatchObject({
      message: MESSAGES_FAILURES.unreachable,
    })
  })

  test("another status with no body is unreadable", async () => {
    gate({ [PREPARE]: () => new Response("", { status: 500 }) })
    expect(await prepareAllowlist(request)).toMatchObject({
      message: MESSAGES_FAILURES.unreadable,
    })
  })

  test("a network failure is unreachable", async () => {
    gate({})
    expect(await prepareAllowlist(request)).toMatchObject({
      message: MESSAGES_FAILURES.unreachable,
    })
  })

  test("an answer that is not the schema is unreadable", async () => {
    gate({ [PREPARE]: json({ id: "x" }) })
    expect(await prepareAllowlist(request)).toMatchObject({
      message: MESSAGES_FAILURES.unreadable,
    })
  })

  test("an answer that is not JSON is unreadable", async () => {
    gate({ [PREPARE]: () => new Response("nope") })
    expect(await prepareAllowlist(request)).toMatchObject({
      message: MESSAGES_FAILURES.unreadable,
    })
  })
})

describe("signAllowlist", () => {
  const list = preparedAllowlist({ conversations: ["chat-0001", "chat-0006"] })

  function device(answer: "approve" | "dismiss" | "error"): {
    device: MessagesDevice
    asked: CredentialRequestOptions[]
  } {
    const asked: CredentialRequestOptions[] = []
    return {
      asked,
      device: {
        rpId: "eido.example.invalid",
        getCredential: (options) => {
          asked.push(options)
          if (answer === "error") return Promise.reject(new Error("denied"))
          return Promise.resolve(
            answer === "approve" ? new PublicKeyCredential() : null
          )
        },
      },
    }
  }

  test("signs the challenge and posts the same list with the assertion", async () => {
    const calls = gate({ [COMPLETE]: json({ saved: true }) })
    const { device: prompt, asked } = device("approve")
    expect(await signAllowlist(list, prompt)).toEqual({ ok: true })
    expect(
      Buffer.from(asked[0]?.publicKey?.challenge as ArrayBuffer).toString(
        "base64url"
      )
    ).toBe(list.prepared.challenge)
    expect(asked[0]?.publicKey?.rpId).toBe("eido.example.invalid")
    const sent = calls[0]?.body as {
      allowlist: unknown
      authorization: { id: string; nonce: string }
    }
    expect(sent.allowlist).toEqual({
      conversations: ["chat-0001", "chat-0006"],
    })
    expect(sent.authorization).toMatchObject({
      id: list.prepared.id,
      nonce: list.prepared.nonce,
    })
  })

  test("a dismissed prompt sends nothing", async () => {
    const calls = gate({ [COMPLETE]: json({ saved: true }) })
    expect(await signAllowlist(list, device("dismiss").device)).toEqual({
      ok: false,
      cancelled: true,
    })
    expect(calls).toEqual([])
  })

  test("a prompt that errors sends nothing", async () => {
    const calls = gate({ [COMPLETE]: json({ saved: true }) })
    expect(await signAllowlist(list, device("error").device)).toEqual({
      ok: false,
      cancelled: true,
    })
    expect(calls).toEqual([])
  })

  test("a cancel that lands after the prompt returned still wins", async () => {
    const calls = gate({ [COMPLETE]: json({ saved: true }) })
    const controller = new AbortController()
    const prompt = device("approve").device
    const outcome = await signAllowlist(
      list,
      {
        ...prompt,
        getCredential: async (options) => {
          const credential = await prompt.getCredential(options)
          controller.abort()
          return credential
        },
      },
      controller.signal
    )
    expect(outcome).toEqual({ ok: false, cancelled: true })
    expect(calls).toEqual([])
  })

  test("the gate refusing the signature is reported as refused", async () => {
    gate({ [COMPLETE]: apiError("already_decided", 409) })
    expect(await signAllowlist(list, device("approve").device)).toEqual({
      ok: false,
      refused: true,
    })
  })

  test("a list that waited too long has to be reviewed again", async () => {
    gate({ [COMPLETE]: apiError("stale", 409) })
    expect(await signAllowlist(list, device("approve").device)).toEqual({
      ok: false,
      message:
        "This list waited too long, or the setting changed since. Nothing changed. Review it again.",
    })
  })

  test("a gate that cannot check the signature says so", async () => {
    gate({ [COMPLETE]: apiError("unavailable", 503) })
    expect(await signAllowlist(list, device("approve").device)).toMatchObject({
      message: MESSAGES_FAILURES.cannotCheck,
    })
  })

  test("a list the gate rejects asks for a new review", async () => {
    gate({ [COMPLETE]: apiError("invalid_request", 400) })
    expect(await signAllowlist(list, device("approve").device)).toMatchObject({
      message: MESSAGES_FAILURES.unknownConversation,
    })
  })

  test("a session that expired is reported as expired", async () => {
    gate({ [COMPLETE]: json({}, 401) })
    expect(await signAllowlist(list, device("approve").device)).toEqual({
      ok: false,
      expired: true,
    })
  })

  test("an answer that did not save is unreadable", async () => {
    gate({ [COMPLETE]: json({ saved: false }) })
    expect(await signAllowlist(list, device("approve").device)).toMatchObject({
      message: MESSAGES_FAILURES.unreadable,
    })
  })

  test("an answer that is not an object is unreadable", async () => {
    gate({ [COMPLETE]: json("saved") })
    expect(await signAllowlist(list, device("approve").device)).toMatchObject({
      message: MESSAGES_FAILURES.unreadable,
    })
  })
})

describe("browserMessagesDevice", () => {
  test("asks for the passkey on this page's host", () => {
    expect(browserMessagesDevice().rpId).toBe(window.location.hostname)
  })
})
