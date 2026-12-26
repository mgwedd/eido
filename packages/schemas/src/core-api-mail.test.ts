import { describe, expect, test } from "vitest"
import {
  validateCoreApiError,
  validateCoreApiMailArchiveResponse,
  validateCoreApiMailList,
  validateCoreApiMailSenderRequest,
  validateCoreApiMailThread,
  validateCoreApiReplyDraftRequest,
} from "."

// Synthetic mail only: invented people at example.invalid.
const row = {
  kind: "mail",
  documentId: "a".repeat(64),
  sender: { name: "Nora Vale", address: "nora@example.invalid" },
  subject: "Site visit",
  date: "2026-07-01T09:00:00.000Z",
  account: "owner@example.invalid",
  messages: 6,
  unread: null,
  attachment: false,
}
const needsReply = {
  row,
  obligationId: 7,
  obligationIds: [7],
  deadline: "2026-07-03",
  preparation: "ready",
  outOfDate: false,
  drafts: 3,
  copyOnly: null,
  live: {
    intentId: "intent-1",
    kind: "email.reply",
    tier: "approval",
    state: "pending",
  },
}
const list = {
  accounts: [
    {
      id: "owner@example.invalid",
      label: "owner@example.invalid",
      source: "gmail",
      unreadKnown: false,
    },
  ],
  hasTexts: false,
  hasAttachments: false,
  since: "2026-06-01",
  truncated: false,
  needsReply: [needsReply],
  people: [row],
  deadlines: [
    { row, obligationId: 8, action: "Pay the deposit", dueAt: "2026-07-04" },
  ],
  others: [
    {
      kind: "mail",
      name: null,
      address: "news@example.invalid",
      own: false,
      messages: 18,
      unread: null,
      newest: {
        documentId: "b".repeat(64),
        date: null,
        subject: null,
        account: null,
      },
      archivable: 12,
      archive: { messages: 12, idsHash: "c".repeat(64) },
    },
  ],
  totals: { messages: 18, senders: 1 },
  notImportant: [],
}

describe("mail list API schema", () => {
  test("a list with a row in every group is valid", () => {
    expect(validateCoreApiMailList(list)).toEqual({ ok: true, value: list })
  })

  test("a row must say when its unread state is not known", () => {
    expect(
      validateCoreApiMailList({
        ...list,
        people: [{ ...row, unread: undefined }],
      }).ok
    ).toBe(false)
  })

  test("a row can name its text conversation", () => {
    const withChat = (chat: unknown) =>
      validateCoreApiMailList({
        ...list,
        people: [{ ...row, kind: "text", chat }],
      }).ok
    expect(withChat("iMessage;-;+15550100100")).toBe(true)
    expect(withChat("")).toBe(false)
    expect(withChat(null)).toBe(false)
  })

  test("a deadline is a calendar day", () => {
    expect(
      validateCoreApiMailList({
        ...list,
        needsReply: [{ ...needsReply, deadline: "Friday" }],
      }).ok
    ).toBe(false)
  })
})

describe("mail thread API schema", () => {
  const message = {
    documentId: "a".repeat(64),
    fromOwner: false,
    sender: { name: null, address: "+15550100100" },
    to: [],
    cc: [],
    date: null,
    text: "Are you home?",
    textCut: false,
    unread: null,
    attachments: [{ documentId: null, name: "plan.pdf", mime: null }],
    signals: [{ kind: "spf_fail" }],
  }
  const thread = {
    kind: "text",
    subject: null,
    account: null,
    total: 40,
    messages: [message],
  }

  test("a text conversation with an attachment that is not indexed is valid", () => {
    expect(validateCoreApiMailThread(thread).ok).toBe(true)
  })

  test("HTML has no place in a message", () => {
    expect(
      validateCoreApiMailThread({
        ...thread,
        messages: [{ ...message, html: "<b>x</b>" }],
      }).ok
    ).toBe(false)
  })
})

describe("mail change API schemas", () => {
  test("a sender mark must say which way it goes", () => {
    const address = "news@example.invalid"
    expect(
      validateCoreApiMailSenderRequest({ address, notImportant: false }).ok
    ).toBe(true)
    expect(validateCoreApiMailSenderRequest({ address }).ok).toBe(false)
  })

  test("an archive covers one to 50 messages", () => {
    const response = {
      intentId: "intent-1",
      tier: "approval",
      state: "pending",
      covered: 50,
      left: 3,
    }
    expect(validateCoreApiMailArchiveResponse(response).ok).toBe(true)
    for (const covered of [0, 51])
      expect(
        validateCoreApiMailArchiveResponse({ ...response, covered }).ok
      ).toBe(false)
  })

  test("a reply request can ask to send, as a boolean only", () => {
    const request = { obligationId: 7, body: "Yes, Friday works." }
    expect(
      validateCoreApiReplyDraftRequest({ ...request, send: true }).ok
    ).toBe(true)
    expect(
      validateCoreApiReplyDraftRequest({ ...request, send: "yes" }).ok
    ).toBe(false)
  })

  test("a reply request names an owed reply or a conversation, never both or neither", () => {
    const chat = "iMessage;-;+15550100100"
    const body = "See you there"
    const ok = (request: object) => validateCoreApiReplyDraftRequest(request).ok
    expect(ok({ chat, body })).toBe(true)
    expect(ok({ obligationId: 7, body })).toBe(true)
    expect(ok({ chat, obligationId: 7, body })).toBe(false)
    expect(ok({ body })).toBe(false)
  })

  test("a conversation takes the owner's own text only, and that is always sent", () => {
    const chat = "iMessage;-;+15550100100"
    const ok = (request: object) => validateCoreApiReplyDraftRequest(request).ok
    expect(ok({ chat })).toBe(false)
    expect(ok({ chat, body: "" })).toBe(false)
    expect(ok({ chat, body: "Hi", send: false })).toBe(false)
    expect(ok({ chat: "two words", body: "Hi" })).toBe(false)
  })

  test("draft_exists can name the live intent", () => {
    const error = {
      code: "draft_exists",
      message: "the thread already has a draft",
      live: needsReply.live,
    }
    expect(validateCoreApiError({ error }).ok).toBe(true)
    expect(
      validateCoreApiError({ error: { ...error, live: { intentId: "x" } } }).ok
    ).toBe(false)
  })
})
