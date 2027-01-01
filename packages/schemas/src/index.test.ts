import { execFileSync } from "node:child_process"
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, test } from "vitest"
import {
  INTENT_KINDS,
  MODEL_INTENT_KINDS,
  INTENT_PROMPT_TEXT,
  INTENT_RESULT_JSON_SCHEMA,
  DOCUMENT_TYPE_LABELS,
  DOCUMENT_TYPE_CLASSIFICATION_PROMPT,
  DOCUMENT_TYPE_CLASSIFICATION_JSON_SCHEMA,
  SCHEMA_VERSION,
  validateIntent,
  validateIntentResult,
  validateCoreApiAskResponse,
  validateGateSettingsToolsSaved,
  validateCoreApiObligationList,
  validateCoreApiTransactionList,
  validateCoreApiConfirmCardRequest,
  validateCoreApiConfirmCardResponse,
  validateCoreApiReplyDraftRequest,
  validateCoreApiReplyDraftResponse,
  validateCoreApiPreparedReplies,
  validateCoreApiProposalRequest,
  validateCoreApiProposalResponse,
  validateCoreApiSimpleFinSync,
  validateCoreApiConnectorSyncStatus,
  validateCoreApiSimpleFinAccount,
  validateCoreApiSimpleFinAccountList,
  validateCoreApiSimpleFinAssignmentRequest,
  validateCoreApiError,
  validateCoreApiConversationSearch,
  validateCoreApiConversationGet,
  validateCoreApiAppleTargets,
  validateCoreApiFileFolders,
  validateDocumentTypeClassification,
} from "./index"
import type { JsonSchema } from "./index"
import { validate } from "./validate"

const pkgRoot = join(import.meta.dirname, "..")
const schemaDir = join(pkgRoot, "schemas")
const codegen = join(pkgRoot, "scripts", "codegen.ts")

const ISO = "2030-01-02T09:00:00Z"
const ISO_END = "2030-01-02T10:00:00+01:00"

describe("Core API Ask response metadata", () => {
  const response = {
    status: "answered",
    answer: "Found it [M1].",
    citations: [],
    coverage: {
      searched: 4,
      matched: 1,
      readInFull: 1,
      label: "read 1 of 1 matching messages in full",
    },
    facts: { matchCount: 1 },
    figures: [
      { key: "matched", value: 1, location: "/coverage/matched" },
      { key: "searched", value: 4, location: "/coverage/searched" },
      { key: "readInFull", value: 1, location: "/coverage/readInFull" },
    ],
    followUps: [
      {
        label: "Archive email",
        intent: {
          kind: "email.archive",
          args: { messageIds: ["fake-message"] },
        },
      },
    ],
    droppedTags: [],
    possiblyTruncated: false,
  }

  test("accepts code-valued figures and a schema-valid intent candidate", () => {
    expect(validateCoreApiAskResponse(response).ok).toBe(true)
  })

  test("accepts every route", () => {
    for (const route of ["search", "read", "propose", "chat"]) {
      expect(validateCoreApiAskResponse({ ...response, route }).ok, route).toBe(
        true
      )
    }
  })

  test("rejects a route outside the four", () => {
    expect(validateCoreApiAskResponse({ ...response, route: "plan" }).ok).toBe(
      false
    )
    expect(validateCoreApiAskResponse({ ...response, route: null }).ok).toBe(
      false
    )
  })

  test("rejects a malformed candidate intent", () => {
    expect(
      validateCoreApiAskResponse({
        ...response,
        followUps: [
          {
            label: "Archive email",
            intent: { kind: "email.archive", args: { messageIds: [] } },
          },
        ],
      }).ok
    ).toBe(false)
  })

  const toolProposal = {
    what: "tool settings_read",
    from: "enabled, approval none",
    to: "disabled, approval none",
    ceremony: {
      purpose: "policy.set",
      target: "settings-tools",
      route: "/permissions/tools/prepare",
      payload: {
        tools: [{ name: "settings_read", enabled: false, approval: "none" }],
      },
      replaces: "a".repeat(64),
    },
  }

  test("accepts settings proposals for both ceremonies", () => {
    expect(
      validateCoreApiAskResponse({
        ...response,
        proposals: [
          toolProposal,
          {
            what: "connector gmail manifest",
            from: "pinned manifest, connector off",
            to: "current manifest (1 added, 0 removed), connector on",
            ceremony: {
              purpose: "manifest.pin",
              target: "gmail",
              route: "/connector-settings/gmail/repin",
              payload: {},
            },
          },
        ],
      }).ok
    ).toBe(true)
  })

  test("rejects a tool-limit proposal that does not say which table it was made from", () => {
    const { payload, purpose, route, target } = toolProposal.ceremony
    expect(
      validateCoreApiAskResponse({
        ...response,
        proposals: [
          { ...toolProposal, ceremony: { payload, purpose, route, target } },
        ],
      }).ok
    ).toBe(false)
  })

  test("rejects a proposal whose ceremony mixes purpose and route", () => {
    expect(
      validateCoreApiAskResponse({
        ...response,
        proposals: [
          {
            ...toolProposal,
            ceremony: { ...toolProposal.ceremony, route: "/intents/prepare" },
          },
        ],
      }).ok
    ).toBe(false)
    expect(
      validateCoreApiAskResponse({
        ...response,
        proposals: [
          {
            ...toolProposal,
            ceremony: {
              purpose: "manifest.pin",
              target: "gmail",
              route: "/permissions/tools/prepare",
              payload: {},
            },
          },
        ],
      }).ok
    ).toBe(false)
  })

  test("reads the tool-limit save only as saved true", () => {
    expect(validateGateSettingsToolsSaved({ saved: true }).ok).toBe(true)
    expect(validateGateSettingsToolsSaved({ saved: false }).ok).toBe(false)
  })
})

describe("Core API Conversation search schema", () => {
  test("validates valid search results", () => {
    const valid = {
      hits: [
        {
          conversationId: "c1",
          turnId: "t1",
          kind: "raw",
          snippet: "hello [world]",
          score: -0.5,
        },
        {
          conversationId: "c2",
          kind: "digest",
          snippet: "digest snippet",
          score: -1.2,
        },
      ],
    }
    expect(validateCoreApiConversationSearch(valid).ok).toBe(true)
  })

  test("rejects more than 100 hits", () => {
    const hit = { conversationId: "c1", kind: "raw", snippet: "s", score: 1 }
    expect(
      validateCoreApiConversationSearch({ hits: Array(100).fill(hit) }).ok
    ).toBe(true)
    expect(
      validateCoreApiConversationSearch({ hits: Array(101).fill(hit) }).ok
    ).toBe(false)
  })

  test("rejects invalid hits", () => {
    expect(validateCoreApiConversationSearch({ hits: "not-an-array" }).ok).toBe(
      false
    )
    expect(
      validateCoreApiConversationSearch({
        hits: [
          { conversationId: "c1", kind: "unknown", snippet: "s", score: 1 },
        ],
      }).ok
    ).toBe(false)
  })
})

describe("Core API conversation get response", () => {
  const valid = {
    id: "c1",
    conversationId: "c1",
    turns: [
      {
        id: "t1",
        role: "user",
        text: "Please review the lease.",
        at: "2025-10-11T09:00:00Z",
        sources: ["M1"],
        digested: true,
        digest: true,
      },
      {
        id: "t2",
        role: "assistant",
        text: "The lease has been reviewed.",
        at: "2025-10-11T09:01:00Z",
        sources: [],
        digested: false,
        digest: false,
      },
    ],
    digest: {
      text: "Summary of earlier lease discussions.",
      createdAt: "2025-10-11T10:00:00Z",
      coveredTurns: 1,
    },
  }

  test("accepts a valid conversation get response with digest", () => {
    expect(validateCoreApiConversationGet(valid).ok).toBe(true)
  })

  test("accepts a valid conversation get response without digest (null)", () => {
    const withoutDigest = {
      ...valid,
      digest: null,
      turns: valid.turns.map((t) => ({ ...t, digested: false, digest: false })),
    }
    expect(validateCoreApiConversationGet(withoutDigest).ok).toBe(true)
  })

  test("accepts a route on a turn and a turn with none", () => {
    const [user, assistant] = valid.turns
    expect(
      validateCoreApiConversationGet({
        ...valid,
        turns: [user, { ...assistant, route: "chat" }],
      }).ok
    ).toBe(true)
  })

  test("rejects a turn route outside the four", () => {
    const [user, assistant] = valid.turns
    expect(
      validateCoreApiConversationGet({
        ...valid,
        turns: [user, { ...assistant, route: "plan" }],
      }).ok
    ).toBe(false)
  })

  test("rejects missing required fields", () => {
    expect(validateCoreApiConversationGet({ id: "c1" }).ok).toBe(false)
    expect(
      validateCoreApiConversationGet({ ...valid, turns: "not-an-array" }).ok
    ).toBe(false)
    expect(
      validateCoreApiConversationGet({
        ...valid,
        turns: [{ id: "t1", text: "missing role, at, etc" }],
      }).ok
    ).toBe(false)
  })
})

describe("document type classification schema", () => {
  test("the generated classifier prompt and grammar share the closed label set", () => {
    expect(DOCUMENT_TYPE_CLASSIFICATION_PROMPT).toContain(
      DOCUMENT_TYPE_LABELS.join(", ")
    )
    expect(DOCUMENT_TYPE_CLASSIFICATION_JSON_SCHEMA).toMatchObject({
      properties: {
        type: {
          oneOf: [
            { type: "string", enum: [...DOCUMENT_TYPE_LABELS] },
            { type: "null" },
          ],
        },
      },
    })
    expect(validateDocumentTypeClassification({ type: "Invoice" }).ok).toBe(
      true
    )
    expect(validateDocumentTypeClassification({ type: "Warranty" }).ok).toBe(
      false
    )
    expect(validateDocumentTypeClassification({ type: null }).ok).toBe(true)
  })
})

describe("core API obligation list schema", () => {
  const item = {
    id: 1,
    action: "Review proposal",
    party: "Acme Corp",
    dueAt: "2030-05-01",
    status: "open",
    direction: "owed",
    hasDraftIntent: true,
    updatedAt: "2030-01-01T00:00:00.000Z",
    entity: { id: "ent-1", name: "Personal", tag: "PERS" },
    source: {
      documentId: "a".repeat(64),
      span: { start: 0, end: 10 },
      title: "Proposal doc",
    },
  }

  test("validates full and minimal obligation lists", () => {
    expect(
      validateCoreApiObligationList({
        obligations: [item],
        nextOffset: 50,
      }).ok
    ).toBe(true)

    expect(
      validateCoreApiObligationList({
        obligations: [],
        nextOffset: null,
      }).ok
    ).toBe(true)
  })

  test("accepts nulls for nullable fields and omits optional fields", () => {
    const minimalItem = {
      id: 2,
      action: "Check balance",
      party: null,
      dueAt: null,
      status: "done",
      direction: null,
      entity: { id: "ent-2", name: "Company", tag: "CORP" },
      source: {
        documentId: "b".repeat(64),
        span: { start: 5, end: 15 },
      },
    }
    expect(
      validateCoreApiObligationList({
        obligations: [minimalItem],
        nextOffset: null,
      }).ok
    ).toBe(true)
  })

  test("rejects invalid status or direction values", () => {
    expect(
      validateCoreApiObligationList({
        obligations: [{ ...item, status: "unknown" }],
        nextOffset: null,
      }).ok
    ).toBe(false)

    expect(
      validateCoreApiObligationList({
        obligations: [{ ...item, direction: "pending" }],
        nextOffset: null,
      }).ok
    ).toBe(false)
  })
})

describe("validateCoreApiTransactionList", () => {
  const item = {
    id: "acct-1:txn-1",
    postedAt: "2026-10-17T00:00:00.000Z",
    description: "Example Power Co.",
    amountCents: -8412,
    currency: "USD",
    account: { id: "acct-1", name: "Checking" },
    entity: { id: "ent-1", name: "Rental", tag: "RENT" },
    linkedObligation: null,
  }

  test("accepts a page and the empty list", () => {
    expect(
      validateCoreApiTransactionList({
        transactions: [item],
        accounts: [{ id: "acct-1", name: "Checking" }],
        nextOffset: 50,
      }).ok
    ).toBe(true)
    expect(
      validateCoreApiTransactionList({
        transactions: [],
        accounts: [],
        nextOffset: null,
      }).ok
    ).toBe(true)
  })

  test("rejects an amount that is not whole cents", () => {
    expect(
      validateCoreApiTransactionList({
        transactions: [{ ...item, amountCents: -84.12 }],
        accounts: [],
        nextOffset: null,
      }).ok
    ).toBe(false)
  })

  test("accepts a transaction linked to the obligation it paid (#576)", () => {
    expect(
      validateCoreApiTransactionList({
        transactions: [
          { ...item, linkedObligation: { id: 3, action: "Lorem ipsum" } },
        ],
        accounts: [],
        nextOffset: null,
      }).ok
    ).toBe(true)
  })

  test.each([
    ["left out", undefined],
    ["without an action", { id: 3 }],
    ["with an empty action", { id: 3, action: "" }],
    ["with a fractional id", { id: 3.5, action: "Lorem ipsum" }],
  ])("rejects a linked obligation %s", (_, linkedObligation) => {
    const row: Record<string, unknown> = { ...item, linkedObligation }
    if (linkedObligation === undefined) delete row["linkedObligation"]
    expect(
      validateCoreApiTransactionList({
        transactions: [row],
        accounts: [],
        nextOffset: null,
      }).ok
    ).toBe(false)
  })

  test("rejects a transaction with no account", () => {
    const noAccount: Record<string, unknown> = { ...item }
    delete noAccount["account"]
    expect(
      validateCoreApiTransactionList({
        transactions: [noAccount],
        accounts: [],
        nextOffset: null,
      }).ok
    ).toBe(false)
  })
})

// Synthetic payloads: example.com addresses and fake ids only.
const VALID: Record<string, unknown> = {
  "email.draft": {
    to: ["a@example.com"],
    cc: ["b@example.com"],
    subject: "Hi",
    body: "Hello",
    inReplyToMessageId: "m1",
  },
  "email.label": { messageIds: ["m1"], add: ["work"], remove: ["old"] },
  "email.archive": { messageIds: ["m1"] },
  "email.markRead": { messageIds: ["m1"], read: false },
  "email.sort": {
    listSha256: "ab".repeat(32),
    count: 2,
    groups: [
      {
        name: "Receipts",
        count: 2,
        change: { to: "archive", label: "Receipts", read: true },
      },
    ],
  },
  "email.send": {
    to: ["a@example.com"],
    subject: "Hi",
    body: "Hello",
    draftId: "d1",
  },
  "email.reply": {
    messageId: "m1",
    messageSha256: "ab".repeat(32),
    replyAll: true,
    to: ["a@example.com"],
    cc: ["b@example.com"],
    body: "Thanks",
  },
  "email.forward": {
    messageId: "m1",
    messageSha256: "ab".repeat(32),
    to: ["a@example.com"],
    note: "FYI",
  },
  "email.trash": { messageIds: ["m1"] },
  "email.untrash": {
    sourceIntentId: "trash-1",
    messageIds: ["m1"],
    priorLabels: [{ messageId: "m1", labels: ["INBOX"] }],
  },
  "calendar.create": {
    entity: "personal",
    category: "health",
    title: "Dentist",
    start: ISO,
    end: ISO_END,
    allDay: false,
    guests: [],
  },
  "calendar.edit": { eventUid: "uid-1", title: "Dentist (moved)", start: ISO },
  "calendar.delete": { eventUid: "uid-1" },
  "apple.event_create": {
    calendarId: "cal-1",
    title: "Planning",
    start: ISO,
    end: ISO_END,
    allDay: false,
  },
  "apple.event_update": {
    id: "event-1",
    calendarId: "cal-1",
    title: "Planning",
    start: ISO,
    end: ISO_END,
    allDay: false,
  },
  "apple.reminder_create": { listId: "list-1", title: "Call back", due: ISO },
  "apple.reminder_complete": { id: "reminder-1" },
  "reminder.create": { list: "Home", title: "Call back", due: ISO, notes: "n" },
  "things.add_todo": { title: "Buy milk" },
  "things.update_todo": { id: "todo-1", title: "Buy oat milk" },
  "things.schedule_todo": { id: "todo-1", when: "today" },
  "things.complete_todo": { id: "todo-1" },
  "things.cancel_todo": { id: "todo-1" },
  "things.add_project": { title: "House renovation" },
  "file.create": { root: "docs", path: "a/b.txt", content: "x" },
  "file.rename": { root: "docs", path: "a/b.txt", newName: "c.txt" },
  "file.move": { root: "docs", path: "a/b.txt", toPath: "d/b.txt" },
  "file.delete": { root: "docs", path: "a/b.txt" },
  "confirm.field": {
    extractionId: "ext-1",
    field: "amount",
    value: {
      raw: "$4,800.00",
      typed: { amount_minor: 480000, currency: "USD" },
    },
    source: {
      docSha256: "ab".repeat(32),
      start: 10,
      end: 19,
      page: 2,
      line: 14,
    },
    confidence: 0.71,
    threshold: 0.85,
  },
}

VALID["messages.send"] = {
  conversation: "iMessage;-;ada@example.invalid",
  to: "ada@example.invalid",
  service: "iMessage",
  text: "Dinner is at seven.",
}

const EXPECTED_KINDS = Object.keys(VALID)

const isOffered = (kind: string): boolean =>
  MODEL_INTENT_KINDS.some((offered) => offered === kind)

function intent(kind: string, args: unknown = VALID[kind]) {
  // The one kind that never goes without a connector.
  return kind === "email.sort"
    ? { kind, connector: "gmail", args }
    : { kind, args }
}

function errorsOf(value: unknown): string[] {
  const result = validateIntent(value)
  if (result.ok) throw new Error("expected the intent to be rejected")
  return result.errors
}

test("schemas package loads", () => {
  expect(SCHEMA_VERSION).toBe(0)
})

describe("core API confirm card schemas", () => {
  test("the request names one extraction by a positive integer id and nothing else", () => {
    expect(validateCoreApiConfirmCardRequest({ extractionId: 7 }).ok).toBe(true)
    expect(validateCoreApiConfirmCardRequest({ extractionId: 0 }).ok).toBe(
      false
    )
    expect(validateCoreApiConfirmCardRequest({ extractionId: "7" }).ok).toBe(
      false
    )
    expect(validateCoreApiConfirmCardRequest({}).ok).toBe(false)
    expect(
      validateCoreApiConfirmCardRequest({ extractionId: 7, field: "amount" }).ok
    ).toBe(false)
  })

  const response = {
    intentId: "int_1",
    field: "amount",
    created: false,
    queueHref: "/?open=waiting&intent=int_1",
  }

  test("the response carries the intent id, the field and a relative queue link", () => {
    expect(validateCoreApiConfirmCardResponse(response).ok).toBe(true)
    expect(
      validateCoreApiConfirmCardResponse({ ...response, field: "colour" }).ok
    ).toBe(false)
    expect(
      validateCoreApiConfirmCardResponse({ ...response, created: undefined }).ok
    ).toBe(false)
    expect(
      validateCoreApiConfirmCardResponse({
        ...response,
        queueHref: "https://example.invalid/?open=waiting&intent=int_1",
      }).ok
    ).toBe(false)
  })

  test("the error codes include a gate refusal", () => {
    expect(
      validateCoreApiError({ error: { code: "gate_refused", message: "x" } }).ok
    ).toBe(true)
  })
})

describe("core API reply draft schemas", () => {
  test("the request names one obligation by a positive integer id", () => {
    expect(validateCoreApiReplyDraftRequest({ obligationId: 7 }).ok).toBe(true)
    expect(validateCoreApiReplyDraftRequest({ obligationId: 0 }).ok).toBe(false)
    expect(validateCoreApiReplyDraftRequest({ obligationId: 1.5 }).ok).toBe(
      false
    )
    expect(validateCoreApiReplyDraftRequest({ obligationId: "7" }).ok).toBe(
      false
    )
    expect(validateCoreApiReplyDraftRequest({}).ok).toBe(false)
  })

  test("the request takes the text of a picked option, never blank or past the limit", () => {
    const withBody = (body: string) =>
      validateCoreApiReplyDraftRequest({ obligationId: 7, body }).ok
    expect(withBody("I will send it.")).toBe(true)
    expect(withBody("")).toBe(false)
    expect(withBody("a".repeat(20_001))).toBe(false)
  })

  test("the request takes no recipient, thread id or kind alongside", () => {
    expect(
      validateCoreApiReplyDraftRequest({
        obligationId: 7,
        body: "Yes.",
        to: "other@example.invalid",
      }).ok
    ).toBe(false)
    expect(
      validateCoreApiReplyDraftRequest({ obligationId: 7, kind: "email.send" })
        .ok
    ).toBe(false)
  })

  const response = {
    intentId: "int_1",
    tier: "auto",
    state: "approved",
    activityHref: "/?open=done&intent=int_1",
    created: true,
  }

  test("the response carries the intent id, its tier and state, and the Activity link", () => {
    expect(validateCoreApiReplyDraftResponse(response).ok).toBe(true)
    expect(
      validateCoreApiReplyDraftResponse({ ...response, created: undefined }).ok
    ).toBe(false)
    expect(
      validateCoreApiReplyDraftResponse({ ...response, state: "sent" }).ok
    ).toBe(false)
  })

  test("the Activity link is a relative Activity path", () => {
    expect(
      validateCoreApiReplyDraftResponse({
        ...response,
        activityHref: "https://example.invalid/?open=done&intent=int_1",
      }).ok
    ).toBe(false)
  })

  test("the error codes include a paused connector and no usable draft", () => {
    for (const code of ["connector_paused", "no_draft"]) {
      expect(validateCoreApiError({ error: { code, message: "x" } }).ok).toBe(
        true
      )
    }
  })
})

describe("core API prepared replies schema", () => {
  const option = {
    outcome: "Accept",
    body: "Yes, [[day]] works.",
    gaps: ["day"],
  }
  const preparation = {
    preparedAt: "2030-01-02T03:04:05.000Z",
    outOfDate: false,
    to: "cleo.varn@example.invalid",
    subject: "Re: Paperwork",
    summary: ["Cleo asks for a day."],
    ask: { text: "A day", documentId: "doc-1" },
    deadline: null,
    options: [option],
    related: [
      {
        documentId: "doc-2",
        source: "gmail",
        title: "Paperwork",
        date: null,
        reason: "same_subject",
        detail: "Paperwork",
      },
    ],
    injectionSuspected: false,
  }
  const accepts = (change: object, reply: object = {}) =>
    validateCoreApiPreparedReplies({
      replies: [
        {
          obligationId: 7,
          state: "ready",
          failure: null,
          preparation: { ...preparation, ...change },
          ...reply,
        },
      ],
    }).ok

  test("one to three options are accepted, none or four refused", () => {
    expect(accepts({})).toBe(true)
    expect(accepts({ options: [option, option, option] })).toBe(true)
    expect(accepts({ options: [] })).toBe(false)
    expect(accepts({ options: [option, option, option, option] })).toBe(false)
  })

  test("a related item must say why it is related", () => {
    const [item] = preparation.related
    expect(accepts({ related: [{ ...item, reason: "looks_close" }] })).toBe(
      false
    )
    expect(accepts({ related: [{ ...item, reason: undefined }] })).toBe(false)
  })

  test("a failure carries a known reason and may have no preparation", () => {
    const failed = (reason: string) =>
      accepts(
        {},
        {
          state: "failed",
          failure: { reason, willRetry: false },
          preparation: null,
        }
      )
    expect(failed("cut_short")).toBe(true)
    expect(failed("other")).toBe(false)
  })
})

describe("core api error codes for the role check", () => {
  test("unauthenticated and forbidden are accepted", () => {
    for (const code of ["unauthenticated", "forbidden"]) {
      expect(validateCoreApiError({ error: { code, message: "x" } }).ok).toBe(
        true
      )
    }
  })

  test("a code outside the enum is rejected", () => {
    expect(
      validateCoreApiError({ error: { code: "unauthorized", message: "x" } }).ok
    ).toBe(false)
  })
})

describe("verbs", () => {
  test("email connector selectors are validated and described in the generated prompt", () => {
    const intent = {
      kind: "email.send",
      connector: "gmail",
      args: VALID["email.send"],
    }
    expect(validateIntent(intent)).toMatchObject({ ok: true, value: intent })
    expect(validateIntent({ ...intent, connector: "" }).ok).toBe(false)
    expect(INTENT_PROMPT_TEXT).toContain("email.send:")
    expect(INTENT_PROMPT_TEXT).toContain(
      "connector (string (1-100 chars), optional)"
    )
  })

  test("INTENT_KINDS is exactly the specified verb list", () => {
    expect([...INTENT_KINDS].sort()).toEqual([...EXPECTED_KINDS].sort())
  })

  test("a sort is a valid intent that no model is offered or can answer with", () => {
    const sort = intent("email.sort")
    expect(validateIntent(sort).ok).toBe(true)
    expect(validateIntent({ ...sort, connector: undefined }).ok).toBe(false)
    expect(INTENT_KINDS.filter((kind) => kind === "email.sort")).toEqual([
      "email.sort",
    ])
    expect(INTENT_KINDS.filter((kind) => !isOffered(kind))).toEqual([
      "email.sort",
    ])
    expect(INTENT_PROMPT_TEXT).not.toContain("email.sort")
    expect(JSON.stringify(INTENT_RESULT_JSON_SCHEMA)).not.toContain(
      "email.sort"
    )
    const reply = (intents: unknown[]) =>
      validateIntentResult({ result: "intents", intents }).ok
    expect(reply([intent("email.archive")])).toBe(true)
    expect(reply([intent("email.archive"), sort])).toBe(false)
  })

  test("one schema file per verb, named intent-<area>-<verb>.schema.json", () => {
    const files = readdirSync(schemaDir).filter((f) =>
      /^intent-[a-z]+-[A-Za-z_]+\.schema\.json$/.test(f)
    )
    const kinds = files.map((f) => {
      const schema = JSON.parse(readFileSync(join(schemaDir, f), "utf8")) as {
        properties: { kind: { const: string } }
      }
      const [, area, verb] =
        /^intent-([a-z]+)-([A-Za-z_]+)\.schema\.json$/.exec(f) ?? []
      expect(schema.properties.kind.const).toBe(`${area}.${verb}`)
      return schema.properties.kind.const
    })
    expect(kinds.sort()).toEqual([...EXPECTED_KINDS].sort())
  })

  test.each(EXPECTED_KINDS)("%s: a valid payload is accepted", (kind) => {
    const result = validateIntent(intent(kind))
    expect(result).toEqual({ ok: true, value: intent(kind) })
  })

  test("email.sort names its connector and the hash of its list", () => {
    const { connector, ...noConnector } = intent("email.sort")
    expect(connector).toBe("gmail")
    expect(errorsOf(noConnector)).toEqual(["$.connector: required"])
    expect(
      errorsOf(
        intent("email.sort", {
          listSha256: "Z".repeat(64),
          count: 1,
          groups: [],
        })
      )
    ).toEqual([
      "$.args.listSha256: does not match pattern ^[0-9a-f]{64}$",
      "$.args.groups: needs at least 1 items",
    ])
  })

  test("email.markRead carries messageIds and read; calendar verbs carry entity and category", () => {
    expect(errorsOf(intent("email.markRead", { messageIds: ["m1"] }))).toEqual([
      "$.args.read: required",
    ])
    const noEntity: Record<string, unknown> = {
      ...(VALID["calendar.create"] as object),
    }
    delete noEntity["entity"]
    expect(errorsOf(intent("calendar.create", noEntity))).toEqual([
      "$.args.entity: required",
    ])
    expect(INTENT_PROMPT_TEXT).toContain("category")
  })
})

describe("rejections", () => {
  test("wrong kind value", () => {
    expect(
      errorsOf(intent("email.wire", { messageIds: ["m1"] })).length
    ).toBeGreaterThan(0)
  })

  test("unknown extra key, at the top and in args", () => {
    expect(errorsOf({ ...intent("email.archive"), id: "x" })).toContain(
      "$.id: unknown key"
    )
    expect(
      errorsOf(intent("email.archive", { messageIds: ["m1"], extra: 1 }))
    ).toContain("$.args.extra: unknown key")
  })

  test("missing required key", () => {
    expect(errorsOf({ kind: "email.archive" })).toContain("$.args: required")
    expect(
      errorsOf(intent("email.reply", { messageId: "m1", body: "x" }))
    ).toContain("$.args.replyAll: required")
  })

  test("a reply and a forward refuse a messageSha256 that is not lowercase hex", () => {
    const message = "does not match pattern ^[0-9a-f]{64}$"
    expect(
      errorsOf(
        intent("email.reply", {
          messageId: "m1",
          messageSha256: "Z".repeat(64),
          replyAll: false,
          to: ["a@example.com"],
          body: "x",
        })
      )
    ).toEqual([`$.args.messageSha256: ${message}`])
    expect(
      errorsOf(
        intent("email.forward", {
          messageId: "m1",
          messageSha256: "Z".repeat(64),
          to: ["a@example.com"],
        })
      )
    ).toEqual([`$.args.messageSha256: ${message}`])
  })

  test("a reply and a forward name their target by its bytes, and a reply its recipients", () => {
    const reply = errorsOf(
      intent("email.reply", { messageId: "m1", replyAll: false, body: "x" })
    )
    expect(reply).toContain("$.args.messageSha256: required")
    expect(reply).toContain("$.args.to: required")
    expect(
      errorsOf(intent("email.forward", { messageId: "m1", to: ["a@x.io"] }))
    ).toContain("$.args.messageSha256: required")
    expect(
      errorsOf(
        intent("email.reply", {
          messageId: "m1",
          messageSha256: "ab".repeat(32),
          replyAll: false,
          to: [],
          body: "x",
        })
      )
    ).toContain("$.args.to: needs at least 1 items")
    expect(
      errorsOf(
        intent("email.forward", {
          messageId: "m1",
          messageSha256: "ab".repeat(31),
          to: ["a@x.io"],
        })
      )
    ).toContain("$.args.messageSha256: needs at least 64 characters")
  })

  test("enum and const mismatch", () => {
    const schema: JsonSchema = { enum: ["a", "b"] }
    expect(validateIntentResult({ result: "maybe" }).ok).toBe(false)
    expect(INTENT_RESULT_JSON_SCHEMA.oneOf).toBeDefined()
    // No verb declares a free enum today, so exercise the enum branch through the validator.
    expect(validate(schema, "c")).toEqual(['$: must be one of "a", "b"'])
    expect(validate(schema, "a")).toEqual([])
  })

  test("string over its maxLength, and under its minLength", () => {
    expect(
      errorsOf(
        intent("email.reply", {
          messageId: "m1",
          messageSha256: "ab".repeat(32),
          replyAll: false,
          to: ["a@example.com"],
          body: "x".repeat(20001),
        })
      )
    ).toContain("$.args.body: allows at most 20000 characters")
    expect(errorsOf(intent("email.archive", { messageIds: [""] }))).toContain(
      "$.args.messageIds[0]: needs at least 1 characters"
    )
  })

  test("non-boolean where a boolean is declared", () => {
    expect(
      errorsOf(intent("email.markRead", { messageIds: ["m1"], read: "yes" }))
    ).toContain("$.args.read: expected boolean, got string")
  })

  test("array caps, wrong types and bad dates", () => {
    expect(errorsOf(intent("email.archive", { messageIds: [] }))).toContain(
      "$.args.messageIds: needs at least 1 items"
    )
    expect(
      errorsOf(intent("email.archive", { messageIds: Array(51).fill("m") }))
    ).toContain("$.args.messageIds: allows at most 50 items")
    expect(errorsOf(intent("email.archive", { messageIds: "m1" }))).toContain(
      "$.args.messageIds: expected array, got string"
    )
    expect(errorsOf({ kind: "email.archive", args: null })).toContain(
      "$.args: expected object, got null"
    )
    expect(
      errorsOf(
        intent("calendar.create", {
          ...(VALID["calendar.create"] as object),
          start: "tomorrow",
        })
      )
    ).toEqual([
      "$.args.start: needs at least 20 characters",
      "$.args.start: not an RFC 3339 date-time",
    ])
  })

  test.each([
    ["2026-02-31T10:00:00Z", false],
    ["2026-04-31T10:00:00Z", false],
    ["2026-02-29T10:00:00Z", false],
    ["2100-02-29T10:00:00Z", false],
    ["2026-11-14T23:59:60Z", false],
    ["2028-02-29T10:00:00Z", true],
    ["2000-02-29T10:00:00Z", true],
    ["2026-12-31T23:59:59.999+05:30", true],
  ])("date-time %s on a real calendar day: %s", (start, ok) => {
    expect(
      validateIntent(
        intent("calendar.create", {
          ...(VALID["calendar.create"] as object),
          start,
        })
      ).ok
    ).toBe(ok)
  })

  test("an intent must not be a non-object", () => {
    expect(validateIntent("email.archive").ok).toBe(false)
    expect(validateIntent([]).ok).toBe(false)
  })
})

describe("Things This evening is add-only (#1005)", () => {
  const whenOf = (kind: string, when: string) =>
    validateIntent(
      intent(kind, { ...(VALID[kind] as object), when, id: "todo-1" })
    )

  test.each(["things.add_todo", "things.add_project"])(
    "%s accepts when: evening",
    (kind) => {
      expect(
        validateIntent(
          intent(kind, { ...(VALID[kind] as object), when: "evening" })
        ).ok
      ).toBe(true)
    }
  )

  test.each(["things.update_todo", "things.schedule_todo"])(
    "%s rejects when: evening and names the field",
    (kind) => {
      const result = whenOf(kind, "evening")
      expect(result.ok).toBe(false)
      expect(result.ok ? [] : result.errors).toEqual([
        expect.stringContaining("$.args.when"),
      ])
    }
  )

  test.each(["things.update_todo", "things.schedule_todo"])(
    "%s still takes today, tomorrow, someday and a date",
    (kind) => {
      for (const when of ["today", "tomorrow", "someday", "2026-12-24"]) {
        expect(whenOf(kind, when).ok).toBe(true)
      }
    }
  )

  test("a value that merely contains a keyword is not a schedule", () => {
    expect(whenOf("things.schedule_todo", "today evening").ok).toBe(false)
    expect(whenOf("things.update_todo", "2026-12-24T09:00").ok).toBe(false)
  })
})

describe("things.add_todo takes a project or an area id (#1269)", () => {
  const addTodo = (extra: Record<string, unknown>) =>
    validateIntent(intent("things.add_todo", { title: "Buy milk", ...extra }))

  test.each(["project", "area"])("accepts a %s id", (field) => {
    expect(addTodo({ [field]: "Pr0jectIdAbCdEfGhIjKlM" }).ok).toBe(true)
  })

  test.each([
    ["an empty id", ""],
    ["an id over 128 characters", "a".repeat(129)],
    ["a number", 7],
  ])("rejects %s and names the field", (_name, value) => {
    for (const field of ["project", "area"]) {
      const result = addTodo({ [field]: value })
      expect(result.ok ? [] : result.errors).toEqual([
        expect.stringContaining(`$.args.${field}`),
      ])
    }
  })
})

describe("intent result", () => {
  test("none and an empty intents list both validate; {} does not", () => {
    expect(
      validateIntentResult({ result: "none", reason: "nothing to do" }).ok
    ).toBe(true)
    expect(validateIntentResult({ result: "intents", intents: [] }).ok).toBe(
      true
    )
    expect(validateIntentResult({}).ok).toBe(false)
  })

  test("intents validate each entry and cap the list at 10", () => {
    const one = intent("email.archive")
    expect(validateIntentResult({ result: "intents", intents: [one] }).ok).toBe(
      true
    )
    expect(
      validateIntentResult({ result: "intents", intents: Array(11).fill(one) })
        .ok
    ).toBe(false)
    expect(
      validateIntentResult({
        result: "intents",
        intents: [{ kind: "email.archive" }],
      }).ok
    ).toBe(false)
    expect(
      validateIntentResult({ result: "none", reason: "x".repeat(501) }).ok
    ).toBe(false)
  })
})

// Walks a schema and calls back for every property name, enum value and kind const.
function walk(
  schema: JsonSchema,
  visit: (node: JsonSchema, names: string[]) => void
): void {
  const names = [
    ...Object.keys(schema.properties ?? {}),
    ...(schema.enum ?? []).map(String),
    ...(typeof schema.const === "string" ? [schema.const] : []),
  ]
  visit(schema, names)
  Object.values(schema.properties ?? {}).forEach((child) => walk(child, visit))
  if (schema.items) walk(schema.items, visit)
  schema.oneOf?.forEach((child) => walk(child, visit))
}

describe("schema walk", () => {
  test("every string has maxLength, every array maxItems, every object is closed", () => {
    walk(INTENT_RESULT_JSON_SCHEMA, (node) => {
      if (node.type === "string") expect(node.maxLength).toBeTypeOf("number")
      if (node.type === "array") expect(node.maxItems).toBeTypeOf("number")
      if (node.type === "object") expect(node.additionalProperties).toBe(false)
    })
  })

  test("no money-movement or hard-delete term appears; only removal verbs are the known ones", () => {
    const forbidden = [
      "pay",
      "transfer",
      "wire",
      "purchase",
      "charge",
      "permanent",
      "purge",
      "shred",
      "empty_trash",
      "hard_delete",
    ]
    walk(INTENT_RESULT_JSON_SCHEMA, (_node, names) => {
      for (const name of names) {
        const normalized = name
          .replace(/([a-z])([A-Z])/g, "$1_$2")
          .toLowerCase()
        const tokens = normalized.split(/[^a-z0-9]+/)
        for (const term of forbidden) {
          expect(
            tokens.includes(term) || normalized.includes(term),
            `${name} matches ${term}`
          ).toBe(false)
        }
      }
    })
    const removal = INTENT_KINDS.filter((kind) =>
      /delete|trash|remove|erase|destroy/.test(kind)
    )
    // calendar.delete cancels an invitation (METHOD:CANCEL); it removes no data.
    expect([...removal].sort()).toEqual([
      "calendar.delete",
      "email.trash",
      "email.untrash",
      "file.delete",
    ])
  })
})

describe("codegen", () => {
  test("generated intent prompt lines never contain undefined", () => {
    for (const line of INTENT_PROMPT_TEXT.split("\n")) {
      expect(line).not.toContain("undefined")
    }
  })

  function run(dir: string, out: string): void {
    execFileSync(process.execPath, [codegen, "--schemas", dir, "--out", out], {
      stdio: "pipe",
    })
  }

  function fixture(): { dir: string; out: string } {
    const root = mkdtempSync(join(tmpdir(), "eido-codegen-"))
    const dir = join(root, "schemas")
    cpSync(schemaDir, dir, { recursive: true })
    return { dir, out: join(root, "out") }
  }

  test("a schema field change changes both the prompt text and the grammar schema", () => {
    const { dir, out } = fixture()
    const file = join(dir, "intent-email-archive.schema.json")
    writeFileSync(
      file,
      readFileSync(file, "utf8").replaceAll("messageIds", "mailIds")
    )
    run(dir, out)
    const prompt = readFileSync(join(out, "prompt.ts"), "utf8")
    expect(prompt).toContain("mailIds (array of string")
    expect(prompt).toContain('"mailIds"')
    expect(INTENT_PROMPT_TEXT).not.toContain("mailIds")
    expect(JSON.stringify(INTENT_RESULT_JSON_SCHEMA)).not.toContain("mailIds")
  })

  test.each([
    ["keyword", { type: "integer", multipleOf: 2 }, "not supported"],
    ["format", { type: "string", maxLength: 5, format: "email" }, "format"],
    [
      "open object",
      { type: "object", properties: {}, additionalProperties: true },
      "additionalProperties",
    ],
  ])("fails on an unsupported %s", (_label, field, message) => {
    const { dir, out } = fixture()
    const file = join(dir, "intent-email-archive.schema.json")
    const schema = JSON.parse(readFileSync(file, "utf8")) as {
      properties: { args: { properties: Record<string, unknown> } }
    }
    schema.properties.args.properties["bad"] = field
    writeFileSync(file, JSON.stringify(schema))
    expect(() => run(dir, out)).toThrow(message)
  })

  test("fails on an unknown $ref", () => {
    const { dir, out } = fixture()
    const file = join(dir, "intent.schema.json")
    writeFileSync(
      file,
      JSON.stringify({
        title: "Intent",
        oneOf: [{ $ref: "missing.schema.json" }],
      })
    )
    expect(() => run(dir, out)).toThrow("unknown $ref")
  })
})

describe("validate keywords no verb uses today", () => {
  test("pattern rejects a non-matching string and names the path", () => {
    const schema: JsonSchema = {
      type: "object",
      properties: { id: { type: "string", pattern: "^[0-9a-f]{4}$" } },
    }
    expect(validate(schema, { id: "beef" })).toEqual([])
    expect(validate(schema, { id: "beeg" })).toEqual([
      "$.id: does not match pattern ^[0-9a-f]{4}$",
    ])
    expect(validate(schema, { id: "beef0" })).toEqual([
      "$.id: does not match pattern ^[0-9a-f]{4}$",
    ])
  })

  test("numbers, integers and bounds", () => {
    const bounded: JsonSchema = { type: "integer", minimum: 1, maximum: 3 }
    expect(validate(bounded, 2)).toEqual([])
    expect(validate(bounded, 0)).toEqual(["$: must be at least 1"])
    expect(validate(bounded, 4)).toEqual(["$: must be at most 3"])
    expect(validate(bounded, 1.5)).toEqual(["$: expected integer, got number"])
    expect(validate({ type: "number" }, 1.5)).toEqual([])
    expect(validate({ type: "number" }, Infinity)).toEqual([
      "$: expected number, got number",
    ])
    expect(validate({ type: "null" }, null)).toEqual([])
    expect(validate({ type: "string" }, null)).toEqual([
      "$: expected string, got null",
    ])
  })

  test("oneOf rejects a value that matches more than one variant", () => {
    const both: JsonSchema = {
      oneOf: [{ type: "string" }, { type: "string", maxLength: 5 }],
    }
    expect(validate(both, "abc")).toEqual(["$: matches more than one variant"])
    expect(validate(both, "abcdefgh")).toEqual([])
    expect(validate(both, 1)).toEqual(["$: expected string, got number"])
  })
})

describe("core API SimpleFIN sync schema", () => {
  test("a synced response carries the next scheduled sync", () => {
    expect(
      validateCoreApiSimpleFinSync({
        status: "synced",
        nextSyncAt: "2026-07-02T06:30:00.000Z",
      }).ok
    ).toBe(true)
  })

  test("a refusal names one of the three reasons", () => {
    expect(
      validateCoreApiSimpleFinSync({
        status: "refused",
        reason: "daily_limit",
        nextSyncAt: "2026-07-02T00:00:00.000Z",
      }).ok
    ).toBe(true)
    expect(
      validateCoreApiSimpleFinSync({ status: "refused", reason: "other" }).ok
    ).toBe(false)
    expect(validateCoreApiSimpleFinSync({ reason: "sync_failed" }).ok).toBe(
      false
    )
  })
})

describe("core API connector sync status schema", () => {
  const at = "2026-07-02T06:30:00.000Z"

  test("a synced row and a failed row with a reason code are accepted", () => {
    expect(
      validateCoreApiConnectorSyncStatus({
        connectors: [
          { name: "gmail", outcome: "synced", at },
          { name: "drive", outcome: "failed", at, reason: "entity_required" },
        ],
      }).ok
    ).toBe(true)
  })

  test("a failed row without a reason, or with free text for one, is refused", () => {
    expect(
      validateCoreApiConnectorSyncStatus({
        connectors: [{ name: "gmail", outcome: "failed", at }],
      }).ok
    ).toBe(false)
    expect(
      validateCoreApiConnectorSyncStatus({
        connectors: [
          {
            name: "gmail",
            outcome: "failed",
            at,
            reason: "no entity for this gmail account",
          },
        ],
      }).ok
    ).toBe(false)
  })

  test("a synced row cannot carry a reason", () => {
    expect(
      validateCoreApiConnectorSyncStatus({
        connectors: [
          { name: "gmail", outcome: "synced", at, reason: "run_failed" },
        ],
      }).ok
    ).toBe(false)
  })

  test("a row needs a time and an outcome from the list", () => {
    expect(
      validateCoreApiConnectorSyncStatus({
        connectors: [{ name: "gmail", outcome: "synced" }],
      }).ok
    ).toBe(false)
    expect(
      validateCoreApiConnectorSyncStatus({
        connectors: [{ name: "gmail", outcome: "skipped", at }],
      }).ok
    ).toBe(false)
  })
})

describe("core API SimpleFIN account schemas", () => {
  const ENTITY = "00000000-0000-4000-8000-000000000001"
  const account = {
    id: "acc_1",
    name: "Lorem",
    currency: "USD",
    balanceCents: -1250,
    balanceAt: "2026-02-20T12:00:00.000Z",
    entityId: ENTITY,
    backfillPending: false,
  }

  test("an account may have no entity, balance or balance time yet", () => {
    expect(
      validateCoreApiSimpleFinAccount({
        ...account,
        balanceCents: null,
        balanceAt: null,
        entityId: null,
      }).ok
    ).toBe(true)
  })

  test("an account balance is whole minor units", () => {
    expect(
      validateCoreApiSimpleFinAccount({ ...account, balanceCents: 12.5 }).ok
    ).toBe(false)
  })

  test("an account carries its backfill state", () => {
    expect(
      validateCoreApiSimpleFinAccount({
        id: account.id,
        name: account.name,
        currency: account.currency,
        balanceCents: account.balanceCents,
        balanceAt: account.balanceAt,
        entityId: account.entityId,
      }).ok
    ).toBe(false)
  })

  test("a list holds accounts and nothing else", () => {
    expect(
      validateCoreApiSimpleFinAccountList({ accounts: [account] }).ok
    ).toBe(true)
    expect(
      validateCoreApiSimpleFinAccountList({ accounts: [], total: 0 }).ok
    ).toBe(false)
  })

  test("an assignment names an account and an entity id", () => {
    expect(
      validateCoreApiSimpleFinAssignmentRequest({
        accountId: "acc_1",
        entityId: ENTITY,
      }).ok
    ).toBe(true)
    expect(
      validateCoreApiSimpleFinAssignmentRequest({ accountId: "acc_1" })
    ).toEqual({ ok: false, errors: ["$.entityId: required"] })
    expect(
      validateCoreApiSimpleFinAssignmentRequest({
        accountId: "",
        entityId: ENTITY,
      }).ok
    ).toBe(false)
  })
})

describe("core API proposal schemas", () => {
  test("the request is one non-blank text", () => {
    expect(
      validateCoreApiProposalRequest({ text: "remind me to call Cleo" }).ok
    ).toBe(true)
    expect(validateCoreApiProposalRequest({ text: "" }).ok).toBe(false)
    expect(validateCoreApiProposalRequest({ text: "  \n " }).ok).toBe(false)
    expect(validateCoreApiProposalRequest({ text: "x".repeat(2001) }).ok).toBe(
      false
    )
    expect(validateCoreApiProposalRequest({}).ok).toBe(false)
  })

  test("the request takes no document or kind alongside", () => {
    for (const extra of [{ seed: "a".repeat(64) }, { kinds: ["email.send"] }])
      expect(
        validateCoreApiProposalRequest({ text: "remind me", ...extra }).ok
      ).toBe(false)
  })

  test("the request may name the mail connector the owner picked, one non-empty name", () => {
    expect(
      validateCoreApiProposalRequest({ text: "email Cleo", connector: "gmail" })
        .ok
    ).toBe(true)
    expect(
      validateCoreApiProposalRequest({ text: "email Cleo", connector: "" }).ok
    ).toBe(false)
  })

  test("a needs_connector answer lists at least two connectors to pick from", () => {
    const choice = (connector: string) => ({ connector, label: connector })
    expect(
      validateCoreApiProposalResponse({
        status: "needs_connector",
        intents: [],
        connectors: [choice("gmail"), choice("proton-mail")],
      }).ok
    ).toBe(true)
    expect(
      validateCoreApiProposalResponse({
        status: "needs_connector",
        intents: [],
        connectors: [choice("gmail")],
      }).ok
    ).toBe(false)
  })

  test("the request may carry the Apple calendar and reminder list the owner picked, each one non-empty id", () => {
    expect(
      validateCoreApiProposalRequest({
        text: "lunch with Cleo",
        picks: { appleCalendar: "cal-2", appleReminderList: "list-1" },
      }).ok
    ).toBe(true)
    expect(
      validateCoreApiProposalRequest({
        text: "lunch with Cleo",
        picks: { appleCalendar: "" },
      }).ok
    ).toBe(false)
    expect(
      validateCoreApiProposalRequest({
        text: "lunch with Cleo",
        picks: { somethingElse: "x" },
      }).ok
    ).toBe(false)
  })

  test("the Things list pick is inbox, or a project or area id with its prefix", () => {
    const valid = (thingsList: string) =>
      validateCoreApiProposalRequest({
        text: "buy milk",
        picks: { thingsList },
      }).ok
    expect(valid("inbox")).toBe(true)
    expect(valid("project:ProjAAAAAAAAAAAAAAAAAAA")).toBe(true)
    expect(valid("area:AreaAAAAAAAAAAAAAAAAAAA")).toBe(true)
    expect(valid("ProjAAAAAAAAAAAAAAAAAAA")).toBe(false)
    expect(valid("project:")).toBe(false)
    expect(valid("tag:Errand")).toBe(false)
    expect(valid(`project:${"a".repeat(129)}`)).toBe(false)
  })

  test("a needs_choice answer may ask for a Things list, with up to 50 options", () => {
    const options = (count: number) =>
      Array.from({ length: count }, (_, index) => ({
        value: `project:p${index}`,
        label: `Project ${index}`,
      }))
    const answer = (count: number) =>
      validateCoreApiProposalResponse({
        status: "needs_choice",
        intents: [],
        choice: { target: "things_list", options: options(count) },
      }).ok
    expect(answer(50)).toBe(true)
    expect(answer(51)).toBe(false)
  })

  test("a needs_choice answer names what to pick and lists two or more options", () => {
    const option = (value: string) => ({ value, label: `List ${value}` })
    expect(
      validateCoreApiProposalResponse({
        status: "needs_choice",
        intents: [],
        choice: {
          target: "apple_calendar",
          options: [option("cal-1"), option("cal-2")],
        },
      }).ok
    ).toBe(true)
    expect(
      validateCoreApiProposalResponse({
        status: "needs_choice",
        intents: [],
        choice: { target: "apple_calendar", options: [option("cal-1")] },
      }).ok
    ).toBe(false)
    expect(
      validateCoreApiProposalResponse({
        status: "needs_choice",
        intents: [],
        choice: {
          target: "not_a_target",
          options: [option("cal-1"), option("cal-2")],
        },
      }).ok
    ).toBe(false)
  })

  const intent = {
    intentId: "int_1",
    kind: "email.send",
    tier: "approval",
    state: "pending",
    activityHref: "/?open=done&intent=int_1",
  }

  test("the response lists intents with state, tier and Activity link", () => {
    expect(
      validateCoreApiProposalResponse({ status: "proposed", intents: [intent] })
        .ok
    ).toBe(true)
    expect(
      validateCoreApiProposalResponse({
        status: "rejected",
        intents: [
          { ...intent, state: "rejected", reason: "connector_disabled" },
        ],
        reason: "reply_failed_checks",
      }).ok
    ).toBe(true)
  })

  test("an intent without its kind, or with an empty one, is refused", () => {
    expect(
      validateCoreApiProposalResponse({
        status: "proposed",
        intents: [
          {
            intentId: intent.intentId,
            tier: intent.tier,
            state: intent.state,
            activityHref: intent.activityHref,
          },
        ],
      }).ok
    ).toBe(false)
    expect(
      validateCoreApiProposalResponse({
        status: "proposed",
        intents: [{ ...intent, kind: "" }],
      }).ok
    ).toBe(false)
  })

  test("the response has no status for the hourly limit and no free-text field", () => {
    expect(
      validateCoreApiProposalResponse({ status: "rate_limited", intents: [] })
        .ok
    ).toBe(false)
    expect(
      validateCoreApiProposalResponse({
        status: "empty",
        intents: [],
        modelNote: "nothing to do",
      }).ok
    ).toBe(false)
  })

  test("an intent's Activity link is a relative Activity path", () => {
    expect(
      validateCoreApiProposalResponse({
        status: "proposed",
        intents: [
          {
            ...intent,
            activityHref: "https://example.invalid/?open=done&intent=int_1",
          },
        ],
      }).ok
    ).toBe(false)
  })
})

describe("edit form pickers (#991)", () => {
  test("apple targets carry an id and a title for each calendar and list", () => {
    expect(
      validateCoreApiAppleTargets({
        calendars: [{ id: "cal-1", title: "Home" }],
        reminderLists: [],
      }).ok
    ).toBe(true)
    expect(
      validateCoreApiAppleTargets({
        calendars: [{ id: "", title: "Home" }],
        reminderLists: [],
      }).ok
    ).toBe(false)
    expect(
      validateCoreApiAppleTargets({
        calendars: [],
        reminderLists: [{ id: "list-1", title: "Errands", writable: true }],
      }).ok
    ).toBe(false)
    expect(validateCoreApiAppleTargets({ calendars: [] }).ok).toBe(false)
  })

  test("a folder list needs the truncated flag and non-empty paths", () => {
    expect(
      validateCoreApiFileFolders({ folders: ["Taxes/2026"], truncated: false })
        .ok
    ).toBe(true)
    expect(
      validateCoreApiFileFolders({ folders: [""], truncated: false }).ok
    ).toBe(false)
    expect(validateCoreApiFileFolders({ folders: [] }).ok).toBe(false)
  })
})

describe("messages.send (#1148)", () => {
  const send = (args: Record<string, unknown>) =>
    validateIntent({
      kind: "messages.send",
      args: { ...(VALID["messages.send"] as object), ...args },
    })

  test.each([
    ["a service other than iMessage or SMS", { service: "WhatsApp" }],
    ["an empty text", { text: "" }],
    ["a text over 20000 characters", { text: "x".repeat(20001) }],
    ["a recipient with a space", { to: "ada example" }],
    ["a missing conversation", { conversation: undefined }],
  ])("rejects %s", (_name, args) => {
    expect(send(args).ok).toBe(false)
  })

  test("rejects an argument the schema does not name", () => {
    expect(send({ attachments: ["a.png"] }).ok).toBe(false)
  })

  test("accepts SMS and a text of exactly 20000 characters", () => {
    expect(send({ service: "SMS", text: "x".repeat(20000) }).ok).toBe(true)
  })
})
