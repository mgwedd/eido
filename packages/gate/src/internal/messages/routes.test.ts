import { readFileSync } from "node:fs"
import type { DatabaseSync } from "node:sqlite"
import {
  validateConnectorManifest,
  validateGateApiError,
  validateGateMessagesAllowlistPrepared,
  validateGateMessagesConversations,
  validateGateMessagesPeople,
  validateGateMessagesPresent,
  validateGateMessagesSyncPage,
} from "@eido/schemas"
import type {
  ConnectorManifest,
  GateMessagesAllowlist,
  GateMessagesAllowlistPrepared,
  MessagesMessage,
} from "@eido/schemas"
import { afterEach, describe, expect, test, vi } from "vitest"
import { verifyChain } from "../audit"
import { canonicalize, payloadHash } from "../canonical"
import { getConnectorHealth } from "../connector-health"
import { openControlDb } from "../control-db"
import type { GateRequest, Reply } from "../http"
import { auditRows, controlAuthorization, signedPin } from "../test-fixtures"
import {
  approvedMessagesAllowlist,
  prepareMessagesAllowlist,
  setMessagesAllowlist,
} from "./allowlist"
import {
  CHAT_A,
  CHAT_B,
  CHAT_C,
  CONVERSATIONS,
  fakeMessagesReader,
  textMessage,
  writtenTo,
} from "./fake-messages-reader.test-support"
import type { FakeReaderAnswers } from "./fake-messages-reader.test-support"
import { MESSAGES_CONNECTOR } from "./destinations"
import { MessagesReaderError } from "./reader-client"
import type { MessagesReaderFailure } from "./reader-client"
import {
  completeMessagesConversationsRoute,
  getMessagesConversations,
  messagesProbe,
  messagesRoute,
  prepareMessagesConversationsRoute,
} from "./routes"
import type { MessagesRouteState } from "./routes"
import { SCOPE_CACHE_MS, choiceInForce } from "./scope"

// The committed manifest, so the breaker under test has the thresholds the owner pins.
const MANIFEST: ConnectorManifest = (() => {
  const raw: unknown = JSON.parse(
    readFileSync(
      new URL("../../../../schemas/manifests/messages.json", import.meta.url),
      "utf8"
    )
  )
  const checked = validateConnectorManifest(raw)
  if (!checked.ok) throw new Error(checked.errors.join("; "))
  return checked.value
})()

const APPROVED: GateMessagesAllowlist = { conversations: [CHAT_A, CHAT_B] }
const KNOWN = new Set(CONVERSATIONS.map((c) => c.guid))

const dbs: DatabaseSync[] = []
afterEach(() => {
  for (const db of dbs.splice(0)) if (db.isOpen) db.close()
  vi.useRealTimers()
})

/** A control DB with the Messages connector pinned and, when given, a signed allowlist. */
function controlDb(list?: GateMessagesAllowlist): DatabaseSync {
  const db = openControlDb(":memory:")
  dbs.push(db)
  signedPin(db, MANIFEST)
  if (list !== undefined) sign(db, list)
  return db
}

function sign(db: DatabaseSync, list: GateMessagesAllowlist): void {
  const prepared = prepareMessagesAllowlist(db, list, KNOWN)
  setMessagesAllowlist(db, list, controlAuthorization(db, prepared))
}

const RULE: GateMessagesAllowlist = {
  conversations: [],
  everyoneWrittenTo: true,
}

function world(answers: FakeReaderAnswers = {}, list = APPROVED) {
  const db = controlDb(list)
  const reader = fakeMessagesReader(answers)
  const state: MessagesRouteState = { db, messages: reader }
  return { db, reader, state }
}

function post(path: string, body: unknown): GateRequest {
  return {
    method: "POST",
    path,
    query: new URLSearchParams(),
    headers: {},
    body: () =>
      Promise.resolve({
        ok: true,
        text: typeof body === "string" ? body : JSON.stringify(body),
      }),
  }
}

const sync = (
  state: MessagesRouteState,
  body: unknown = { cursor: null, limit: 100 }
) => messagesRoute(post("/messages/sync", body), state)
const present = (state: MessagesRouteState, guids: string[]) =>
  messagesRoute(post("/messages/present", { guids }), state)

function errorOf(reply: Reply | undefined): {
  status: number
  code: string
  message: string
} {
  if (reply === undefined) throw new Error("no reply")
  const checked = validateGateApiError(reply.body)
  if (!checked.ok) throw new Error(checked.errors.join("; "))
  return {
    status: reply.status,
    code: checked.value.code,
    message: checked.value.message,
  }
}

function syncPage(reply: Reply | undefined) {
  expect(reply?.status).toBe(200)
  const checked = validateGateMessagesSyncPage(reply?.body)
  if (!checked.ok) throw new Error(checked.errors.join("; "))
  return checked.value
}

function presentOf(reply: Reply | undefined): string[] {
  expect(reply?.status).toBe(200)
  const checked = validateGateMessagesPresent(reply?.body)
  if (!checked.ok) throw new Error(checked.errors.join("; "))
  return checked.value.present
}

const readerFails = (code: MessagesReaderFailure) => () => {
  throw new MessagesReaderError(code, `invented ${code}`)
}

const actions = (db: DatabaseSync) =>
  auditRows(db)
    .filter((row) => row.action.startsWith("messages.read."))
    .map((row) => row.action)

const health = (db: DatabaseSync) =>
  getConnectorHealth(db).find((c) => c.name === MESSAGES_CONNECTOR)

describe("POST /messages/sync", () => {
  test("asks the reader for the approved conversations only and drops any other chat's message", async () => {
    const page = {
      messages: [
        textMessage(1, CHAT_A, "invented hello"),
        textMessage(2, CHAT_C, "invented outsider"),
        textMessage(3, CHAT_B, "invented reply"),
      ],
      nextCursor: { rowid: 3, changedAt: "40" },
      more: true,
    }
    const { reader, state } = world({ sync: () => page })
    const body = syncPage(
      await sync(state, { cursor: { rowid: 0, changedAt: "5" }, limit: 50 })
    )
    expect(reader.calls).toEqual([
      {
        op: "sync",
        chats: [CHAT_A, CHAT_B],
        cursor: { rowid: 0, changedAt: "5" },
        limit: 50,
      },
    ])
    expect(body).toEqual({
      choice: payloadHash(APPROVED),
      conversations: [CHAT_A, CHAT_B],
      messages: [page.messages[0], page.messages[2]],
      nextCursor: { rowid: 3, changedAt: "40" },
      more: true,
    })
  })

  test("keeps one copy of a message the page repeats: the last one", async () => {
    const first = textMessage(1, CHAT_A, "invented draft", "msg-same")
    const last: MessagesMessage = {
      ...textMessage(4, CHAT_A, "invented edited", "msg-same"),
    }
    const other = textMessage(2, CHAT_B, "invented other")
    const { state } = world({
      sync: () => ({
        messages: [first, other, last],
        nextCursor: { rowid: 4, changedAt: "9" },
        more: false,
      }),
    })
    expect(syncPage(await sync(state)).messages).toEqual([other, last])
  })

  test("audits counts only: no message text, guid, conversation or handle", async () => {
    const { db, state } = world({
      sync: () => ({
        messages: [
          textMessage(1, CHAT_A, "invented-secret-text", "msg-hidden-guid"),
          textMessage(2, CHAT_C, "invented-outsider-text"),
        ],
        nextCursor: { rowid: 2, changedAt: "1" },
        more: false,
      }),
    })
    await sync(state)
    const rows = auditRows(db).filter((row) =>
      row.action.startsWith("messages.read.")
    )
    expect(rows.map((row) => [row.actor, row.action, row.target])).toEqual([
      ["data-plane", "messages.read.sync", "messages"],
    ])
    expect(rows[0]?.detail_hash).toBe(
      payloadHash({ conversations: 2, messages: 1, dropped: 1 })
    )
    const log = JSON.stringify(db.prepare("SELECT * FROM audit_log").all())
    for (const secret of [
      "invented-secret-text",
      "invented-outsider-text",
      "msg-hidden-guid",
      CHAT_A,
      "ada@example.invalid",
      "+15555550123",
    ])
      expect(log).not.toContain(secret)
    expect(verifyChain(db).ok).toBe(true)
  })

  test("an empty allowlist answers without asking the reader", async () => {
    const { db, reader, state } = world({}, { conversations: [] })
    expect(syncPage(await sync(state))).toEqual({
      // As the assistant's work channel names it, so that core can tell the two are one.
      choice: choiceInForce(db),
      conversations: [],
      messages: [],
      nextCursor: { rowid: 0, changedAt: "0" },
      more: false,
    })
    expect(
      syncPage(
        await sync(state, { cursor: { rowid: 12, changedAt: "7" }, limit: 5 })
      ).nextCursor
    ).toEqual({ rowid: 12, changedAt: "7" })
    expect(reader.calls).toEqual([])
    expect(auditRows(db).at(-1)?.detail_hash).toBe(
      payloadHash({ conversations: 0, messages: 0 })
    )
  })

  test("no stored allowlist is the empty list: the reader is never asked", async () => {
    const db = controlDb()
    const reader = fakeMessagesReader()
    expect(syncPage(await sync({ db, messages: reader })).messages).toEqual([])
    expect(
      presentOf(await present({ db, messages: reader }, ["msg-1"]))
    ).toEqual([])
    expect(reader.calls).toEqual([])
  })

  test("schema_mismatch is a 502 and a breaker failure", async () => {
    const { db, state } = world({ sync: readerFails("schema_mismatch") })
    expect(errorOf(await sync(state))).toEqual({
      status: 502,
      code: "unavailable",
      message: "the Messages reader is unavailable",
    })
    expect(health(db)).toMatchObject({
      health: "degraded",
      consecutiveFailures: 1,
      lastError: "unavailable",
    })
    expect(actions(db)).toEqual(["messages.read.sync.failed.schema_mismatch"])
  })

  test("a missing Full Disk Access grant is auth_failed and disables the connector", async () => {
    const { db, reader, state } = world({
      sync: readerFails("no_full_disk_access"),
    })
    expect(errorOf(await sync(state))).toEqual({
      status: 502,
      code: "auth_failed",
      message: "the Messages reader has no Full Disk Access",
    })
    expect(health(db)).toMatchObject({
      health: "open",
      lastError: "auth_failed",
    })
    expect(errorOf(await sync(state))).toEqual({
      status: 503,
      code: "unavailable",
      message: "connector is disabled",
    })
    expect(reader.calls).toHaveLength(1)
    expect(actions(db)).toEqual([
      "messages.read.sync.failed.no_full_disk_access",
      "messages.read.sync.refused.connector_disabled",
    ])
  })

  test("a reader that is not running marks the session unavailable without a failure, and a later read clears it", async () => {
    let running = false
    const { db, state } = world({
      sync: () => {
        if (!running)
          throw new MessagesReaderError("session_unavailable", "invented")
        return {
          messages: [],
          nextCursor: { rowid: 0, changedAt: "0" },
          more: false,
        }
      },
    })
    expect(errorOf(await sync(state))).toEqual({
      status: 502,
      code: "session_unavailable",
      message: "the Messages reader is not running",
    })
    expect(health(db)).toEqual({
      name: MESSAGES_CONNECTOR,
      health: "healthy",
      consecutiveFailures: 0,
      unavailable: "session_unavailable",
    })
    running = true
    syncPage(await sync(state))
    expect(health(db)).toEqual({
      name: MESSAGES_CONNECTOR,
      health: "healthy",
      consecutiveFailures: 0,
    })
  })

  test("an error that is not the reader's is a breaker failure", async () => {
    const { db, state } = world({
      sync: () => {
        throw new Error("invented crash")
      },
    })
    expect(errorOf(await sync(state)).status).toBe(502)
    expect(actions(db)).toEqual(["messages.read.sync.failed.unavailable"])
    expect(health(db)?.consecutiveFailures).toBe(1)
  })

  test("an open breaker refuses before the reader is asked", async () => {
    const { db, reader, state } = world()
    db.prepare(
      "UPDATE connectors SET health = 'open', consecutive_failures = 3, next_attempt_at = ? WHERE name = ?"
    ).run(new Date(Date.now() + 60_000).toISOString(), MESSAGES_CONNECTOR)
    expect(errorOf(await sync(state))).toEqual({
      status: 503,
      code: "unavailable",
      message: "connector is waiting for its next read probe",
    })
    expect(reader.calls).toEqual([])
  })

  test("is 503 when the reader is not configured", async () => {
    const db = controlDb(APPROVED)
    expect(errorOf(await sync({ db }))).toEqual({
      status: 503,
      code: "unavailable",
      message: "the Messages reader is not configured",
    })
    expect(errorOf(await present({ db }, ["msg-1"])).status).toBe(503)
  })

  test("a tampered allowlist is 503 and audited, and the reader is never asked", async () => {
    const { db, reader, state } = world()
    const forged = { conversations: [CHAT_A, CHAT_B, CHAT_C] }
    db.prepare(
      "UPDATE approved_messages_conversations SET payload_json = ?, payload_hash = ?"
    ).run(canonicalize(forged), payloadHash(forged))
    expect(errorOf(await sync(state))).toEqual({
      status: 503,
      code: "unavailable",
      message: "the Messages allowlist cannot be verified",
    })
    expect(errorOf(await present(state, ["msg-1"])).status).toBe(503)
    expect(reader.calls).toEqual([])
    expect(actions(db)).toEqual([
      "messages.read.sync.refused.unverified",
      "messages.read.present.refused.unverified",
    ])
  })

  test.each([
    ["no limit", { cursor: null }],
    ["a limit over 500", { cursor: null, limit: 501 }],
    ["not JSON", "{"],
  ])("refuses %s as 400 without asking the reader", async (_name, body) => {
    const { reader, state } = world()
    expect(errorOf(await sync(state, body))).toMatchObject({
      status: 400,
      code: "invalid_request",
    })
    expect(reader.calls).toEqual([])
  })
})

describe("POST /messages/sync of some conversations", () => {
  const page = {
    messages: [
      textMessage(1, CHAT_A, "invented hello"),
      textMessage(3, CHAT_B, "invented reply"),
    ],
    nextCursor: { rowid: 3, changedAt: "40" },
    more: true,
  }
  const cursor = { rowid: 9, changedAt: "7" }

  test("reads only the named ones that are open, and still names the whole scope", async () => {
    const { reader, state } = world({ sync: () => page })
    const body = syncPage(
      await sync(state, { cursor: null, limit: 9, only: [CHAT_C, CHAT_B] })
    )
    expect(reader.calls).toEqual([
      { op: "sync", chats: [CHAT_B], cursor: null, limit: 9 },
    ])
    expect(body.conversations).toEqual([CHAT_A, CHAT_B])
    // A message of an open conversation that was not asked for now is not part of this page.
    expect(body.messages).toEqual([page.messages[1]])
  })

  test("naming none that is open answers an empty page and asks the reader for no message", async () => {
    const { reader, state } = world({ sync: () => page })
    expect(
      syncPage(await sync(state, { cursor, limit: 9, only: [CHAT_C] }))
    ).toEqual({
      choice: payloadHash(APPROVED),
      conversations: [CHAT_A, CHAT_B],
      messages: [],
      nextCursor: cursor,
      more: false,
    })
    expect(reader.calls).toEqual([])
  })

  test("an empty list of conversations is 400, never everything", async () => {
    const { reader, state } = world()
    expect(
      errorOf(await sync(state, { cursor, limit: 9, only: [] })).status
    ).toBe(400)
    expect(reader.calls).toEqual([])
  })
})

describe("the written-to rule on the data plane", () => {
  test("opens who the owner wrote to, never a group, and reads by it", async () => {
    const { reader, state } = world(
      { conversations: () => writtenTo(CHAT_A, CHAT_C) },
      RULE
    )
    expect(syncPage(await sync(state)).conversations).toEqual([CHAT_A])
    await present(state, ["msg-1"])
    expect(reader.calls).toEqual([
      { op: "conversations" },
      { op: "sync", chats: [CHAT_A], cursor: null, limit: 100 },
      { op: "present", chats: [CHAT_A], guids: ["msg-1"] },
    ])
  })

  test("with a reader that does not know writtenTo it opens the picked ones only", async () => {
    const { state } = world({}, { ...RULE, conversations: [CHAT_B] })
    expect(syncPage(await sync(state)).conversations).toEqual([CHAT_B])
  })

  test("that opens nobody reads nothing", async () => {
    const { reader, state } = world({ conversations: () => writtenTo() }, RULE)
    expect(syncPage(await sync(state))).toMatchObject({
      conversations: [],
      messages: [],
      more: false,
    })
    expect(presentOf(await present(state, ["msg-1"]))).toEqual([])
    expect(reader.calls).toEqual([{ op: "conversations" }])
  })

  test("a list of conversations is used for a minute, and dropped when the choice changes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    let listed = writtenTo(CHAT_A)
    const { db, reader, state } = world({ conversations: () => listed }, RULE)
    const lists = () =>
      reader.calls.filter((call) => call.op === "conversations").length
    const scope = async () => syncPage(await sync(state)).conversations

    expect(await scope()).toEqual([CHAT_A])
    listed = writtenTo(CHAT_A, CHAT_B)
    vi.setSystemTime(Date.now() + SCOPE_CACHE_MS - 1)
    expect(await scope()).toEqual([CHAT_A])
    expect(lists()).toBe(1)
    vi.setSystemTime(Date.now() + 1)
    expect(await scope()).toEqual([CHAT_A, CHAT_B])
    expect(lists()).toBe(2)

    listed = writtenTo(CHAT_B)
    sign(db, { ...RULE, except: [CHAT_C] })
    expect(await scope()).toEqual([CHAT_B])
    expect(lists()).toBe(3)
  })

  test("a reader that cannot list conversations fails the read: it never opens fewer or more", async () => {
    const { db, reader, state } = world(
      { conversations: readerFails("schema_mismatch") },
      RULE
    )
    expect(errorOf(await sync(state)).status).toBe(502)
    expect(reader.calls).toEqual([{ op: "conversations" }])
    expect(actions(db)).toEqual(["messages.read.sync.failed.schema_mismatch"])
    expect(health(db)?.consecutiveFailures).toBe(1)
  })
})

describe("POST /messages/people", () => {
  const people = (state: MessagesRouteState, body: unknown = {}) =>
    messagesRoute(post("/messages/people", body), state)
  function bodyOf(reply: Reply | undefined) {
    expect(reply?.status).toBe(200)
    const checked = validateGateMessagesPeople(reply?.body)
    if (!checked.ok) throw new Error(checked.errors.join("; "))
    return checked.value
  }
  const peopleOf = (reply: Reply | undefined) => bodyOf(reply).people

  test("says who is in each open conversation, and asks for no other handle", async () => {
    const { db, reader, state } = world(
      {
        names: () => ({
          contacts: "granted",
          names: new Map([["ada@example.invalid", "Ada Example"]]),
        }),
      },
      { conversations: [CHAT_A, CHAT_C] }
    )
    const body = bodyOf(await people(state))
    expect(body.names).toBe("known")
    expect(body.people).toEqual([
      {
        conversation: CHAT_A,
        group: false,
        title: null,
        service: "iMessage",
        participants: [{ handle: "ada@example.invalid", name: "Ada Example" }],
      },
      {
        conversation: CHAT_C,
        group: true,
        title: "Invented book club",
        service: "iMessage",
        participants: [
          { handle: "ada@example.invalid", name: "Ada Example" },
          { handle: "+15555550142", name: null },
        ],
      },
    ])
    expect(reader.calls.at(-1)).toEqual({
      op: "names",
      handles: ["ada@example.invalid", "ada@example.invalid", "+15555550142"],
    })
    expect(auditRows(db).at(-1)).toMatchObject({
      actor: "data-plane",
      action: "messages.read.people",
      detail_hash: payloadHash({ conversations: 2, named: 1 }),
    })
    const log = JSON.stringify(db.prepare("SELECT * FROM audit_log").all())
    expect(log).not.toContain("Ada")
    expect(log).not.toContain("+15555550142")
  })

  test.each<[string, FakeReaderAnswers["names"]]>([
    ["an outdated reader", () => "outdated"],
    [
      "a Contacts request nobody answered",
      () => ({ contacts: "not_asked", names: new Map() }),
    ],
    ["a names request that fails", readerFails("unavailable")],
  ])(
    "%s leaves the names out, says so and is no connector failure",
    async (_n, names) => {
      const { db, state } = world(names === undefined ? {} : { names })
      const body = bodyOf(await people(state))
      expect(body.names).toBe("unknown")
      expect(body.people.flatMap((entry) => entry.participants)).toEqual([
        { handle: "ada@example.invalid", name: null },
        { handle: "+15555550123", name: null },
      ])
      expect(health(db)).toMatchObject({
        health: "healthy",
        consecutiveFailures: 0,
      })
    }
  )

  test("Contacts turned off is an answer: nobody has a name", async () => {
    const { state } = world({
      names: () => ({ contacts: "denied", names: new Map() }),
    })
    const body = bodyOf(await people(state))
    expect(body.names).toBe("known")
    expect(
      body.people.flatMap(({ participants }) => participants.map((p) => p.name))
    ).toEqual([null, null])
  })

  test("leaves out a picked conversation that Messages no longer lists", async () => {
    const { state } = world({ conversations: () => writtenTo().slice(0, 1) })
    expect(
      peopleOf(await people(state)).map((entry) => entry.conversation)
    ).toEqual([CHAT_A])
  })

  test("with nothing open answers nobody without asking the reader", async () => {
    const { reader, state } = world({}, { conversations: [] })
    expect(bodyOf(await people(state))).toEqual({ people: [], names: "known" })
    expect(reader.calls).toEqual([])
  })

  test("refuses a body that names anything, a list that does not verify and no reader", async () => {
    const { db, reader, state } = world()
    expect(
      errorOf(await people(state, { conversations: [CHAT_C] })).status
    ).toBe(400)
    expect(errorOf(await people({ db })).status).toBe(503)
    db.prepare(
      "UPDATE approved_messages_conversations SET payload_json = '{}'"
    ).run()
    expect(errorOf(await people(state)).status).toBe(503)
    expect(actions(db)).toEqual(["messages.read.people.refused.unverified"])
    expect(reader.calls).toEqual([])
  })

  test("a reader that fails is a failed read under the breaker", async () => {
    const { db, state } = world({
      conversations: readerFails("no_full_disk_access"),
    })
    expect(errorOf(await people(state)).code).toBe("auth_failed")
    expect(health(db)).toMatchObject({ health: "open" })
  })
})

describe("POST /messages/present", () => {
  test("asks in chunks of 2000 guids and answers only guids core asked about", async () => {
    const guids = Array.from({ length: 4500 }, (_, i) => `msg-${String(i)}`)
    const { db, reader, state } = world({
      present: (_chats, chunk) => [
        ...chunk.filter((guid) => guid.endsWith("7")),
        "msg-never-asked",
      ],
    })
    const reply = presentOf(await present(state, [...guids, "msg-7"]))
    expect(
      reader.calls.map((call) =>
        call.op === "present" ? [call.chats, call.guids.length] : call.op
      )
    ).toEqual([
      [[CHAT_A, CHAT_B], 2000],
      [[CHAT_A, CHAT_B], 2000],
      [[CHAT_A, CHAT_B], 500],
    ])
    expect(reply).toEqual(guids.filter((guid) => guid.endsWith("7")))
    expect(auditRows(db).at(-1)?.detail_hash).toBe(
      payloadHash({ requested: 4500, present: 450 })
    )
  })

  test("an empty allowlist answers none without asking the reader", async () => {
    const { reader, state } = world({}, { conversations: [] })
    expect(presentOf(await present(state, ["msg-1", "msg-2"]))).toEqual([])
    expect(reader.calls).toEqual([])
  })

  test("a reader failure is a 502", async () => {
    const { state } = world({ present: readerFails("not_permitted") })
    expect(errorOf(await present(state, ["msg-1"]))).toMatchObject({
      status: 502,
      code: "unavailable",
    })
  })

  test("refuses an empty guid list as 400", async () => {
    const { state } = world()
    expect(errorOf(await present(state, [])).status).toBe(400)
  })
})

describe("a choice that changes while the reader answers", () => {
  const all = {
    sync: (state: MessagesRouteState) => sync(state),
    present: (state: MessagesRouteState) => present(state, ["msg-1"]),
    people: (state: MessagesRouteState) =>
      messagesRoute(post("/messages/people", {}), state),
  }
  type Op = keyof typeof all

  /** A world in which the owner signs `next` while the reader answers `during`. */
  function changing(
    during: "conversations" | "sync" | "present" | "names",
    list: GateMessagesAllowlist,
    next: (db: DatabaseSync) => void
  ) {
    let changed = false
    const answering = (op: typeof during) => {
      if (op !== during || changed) return
      changed = true
      next(db)
    }
    const { db, state } = world(
      {
        conversations: () => {
          answering("conversations")
          return writtenTo(CHAT_A)
        },
        sync: () => {
          answering("sync")
          return {
            messages: [textMessage(1, CHAT_A, "invented closed text")],
            nextCursor: { rowid: 1, changedAt: "1" },
            more: false,
          }
        },
        present: (_chats, guids) => {
          answering("present")
          return [...guids]
        },
        names: () => {
          answering("names")
          return {
            contacts: "granted",
            names: new Map([["ada@example.invalid", "Ada Example"]]),
          }
        },
      },
      list
    )
    return { db, state }
  }

  test.each<[Op, Parameters<typeof changing>[0], GateMessagesAllowlist]>([
    ["sync", "sync", APPROVED],
    ["sync", "sync", RULE],
    ["present", "present", APPROVED],
    ["people", "names", APPROVED],
    ["people", "conversations", RULE],
  ])(
    "%s answers nothing the old choice opened (%s), and the next one goes by the new choice",
    async (op, during, list) => {
      const { db, state } = changing(during, list, (db) =>
        sign(db, { conversations: [] })
      )
      const reply = await all[op](state)
      expect(errorOf(reply)).toEqual({
        status: 503,
        code: "unavailable",
        message:
          "the choice of conversations changed during the read; try again",
      })
      expect(actions(db)).toEqual([
        `messages.read.${op}.refused.choice_changed`,
      ])
      // The reader did answer, so its connector is as healthy as before.
      expect(health(db)).toMatchObject({
        health: "healthy",
        consecutiveFailures: 0,
      })
      expect(JSON.stringify((await all[op](state))?.body)).not.toContain(
        "ada@example.invalid"
      )
    }
  )

  test("a sync that found nothing open does not name the old scope either", async () => {
    const { state } = changing(
      "conversations",
      { ...RULE, conversations: [CHAT_B] },
      (db) => sign(db, { conversations: [] })
    )
    const reply = await sync(state, { cursor: null, limit: 9, only: [CHAT_C] })
    expect(errorOf(reply).status).toBe(503)
  })

  test("a choice that no longer verifies answers nothing", async () => {
    const { db, state } = changing("sync", APPROVED, (db) => {
      db.prepare(
        "UPDATE approved_messages_conversations SET payload_json = '{}'"
      ).run()
    })
    expect(errorOf(await sync(state))).toMatchObject({
      status: 503,
      message: "the Messages allowlist cannot be verified",
    })
    expect(actions(db)).toEqual(["messages.read.sync.refused.unverified"])
  })

  test("the same choice signed again changes nothing", async () => {
    const { state } = changing("sync", APPROVED, (db) => sign(db, APPROVED))
    expect(syncPage(await sync(state)).messages).toHaveLength(1)
  })
})

describe("messagesRoute", () => {
  test.each([
    ["GET", "/messages/sync"],
    ["POST", "/messages/other"],
  ])("leaves %s %s to other routes", async (method, path) => {
    const { reader, state } = world()
    expect(
      await messagesRoute({ ...post(path, {}), method }, state)
    ).toBeUndefined()
    expect(reader.calls).toEqual([])
  })
})

describe("GET /messages/conversations", () => {
  function listOf(reply: Reply) {
    expect(reply.status).toBe(200)
    const checked = validateGateMessagesConversations(reply.body)
    if (!checked.ok) throw new Error(checked.errors.join("; "))
    return checked.value
  }

  test("lists every conversation with its names, why it is open, and the signed choice", async () => {
    const list = { ...RULE, conversations: [CHAT_B] }
    const { db, state } = world(
      {
        conversations: () => writtenTo(CHAT_A, CHAT_B, CHAT_C),
        names: () => ({
          contacts: "granted",
          names: new Map([["ada@example.invalid", "Ada Example"]]),
        }),
      },
      list
    )
    const body = listOf(await getMessagesConversations(state))
    expect(
      body.conversations.map((c) => [c.conversation.guid, c.open, c.names])
    ).toEqual([
      [
        CHAT_A,
        "written_to",
        [{ handle: "ada@example.invalid", name: "Ada Example" }],
      ],
      [CHAT_B, "picked", []],
      [CHAT_C, null, [{ handle: "ada@example.invalid", name: "Ada Example" }]],
    ])
    expect(body.allowlist).toEqual(list)
    expect(body.contacts).toBe("granted")
    expect(auditRows(db).at(-1)?.detail_hash).toBe(
      payloadHash({ conversations: 3, open: 2 })
    )
  })

  test.each<[string, FakeReaderAnswers["names"], string]>([
    [
      "Contacts was never asked for",
      () => ({ contacts: "not_asked", names: new Map() }),
      "not_asked",
    ],
    ["the reader is outdated", () => "outdated", "unknown"],
    ["the names cannot be read", readerFails("unavailable"), "unknown"],
  ])("still lists when %s", async (_name, names, contacts) => {
    const { state } = world(names === undefined ? {} : { names })
    const body = listOf(await getMessagesConversations(state))
    expect(body.contacts).toBe(contacts)
    expect(body.conversations.map((c) => c.open)).toEqual([
      "picked",
      "picked",
      null,
    ])
  })

  test("is 503 without a reader and with a list that does not verify", async () => {
    const { db, state } = world()
    expect(errorOf(await getMessagesConversations({ db })).status).toBe(503)
    db.prepare(
      "UPDATE approved_messages_conversations SET payload_json = '{}'"
    ).run()
    expect(errorOf(await getMessagesConversations(state))).toMatchObject({
      status: 503,
      message: "the Messages allowlist cannot be verified",
    })
  })

  test("maps a reader failure to its reply and audits the code", async () => {
    const { db, state } = world({
      conversations: readerFails("no_full_disk_access"),
    })
    expect(errorOf(await getMessagesConversations(state))).toMatchObject({
      status: 502,
      code: "auth_failed",
    })
    expect(actions(db)).toEqual([
      "messages.read.conversations.failed.no_full_disk_access",
    ])
  })
})

describe("the phone's allowlist ceremony", () => {
  const prepareRequest = (list: GateMessagesAllowlist) =>
    post("/messages/conversations/prepare", { allowlist: list })

  /** What the phone signs: the prepared reply's challenge fields, as the ceremony helper takes them. */
  const signable = (prepared: GateMessagesAllowlistPrepared) => ({
    ...prepared,
    payload: canonicalize(prepared.allowlist),
  })

  test("prepares a list of reported conversations and completes it with a signed approval", async () => {
    const { db, state } = world({}, { conversations: [] })
    const reply = await prepareMessagesConversationsRoute(
      prepareRequest({ conversations: [CHAT_C] }),
      state
    )
    expect(reply.status).toBe(200)
    const prepared = validateGateMessagesAllowlistPrepared(reply.body)
    if (!prepared.ok) throw new Error(prepared.errors.join("; "))
    expect(prepared.value).toMatchObject({
      purpose: "policy.set",
      target: "messages-conversations",
      allowlist: { conversations: [CHAT_C] },
    })
    const authorization = controlAuthorization(db, signable(prepared.value))
    const completion = post("/messages/conversations/complete", {
      allowlist: { conversations: [CHAT_C] },
      authorization: authorization.request,
    })
    const done = await completeMessagesConversationsRoute(completion, {
      ...state,
      webAuthn: authorization.config,
    })
    expect(done).toEqual({ status: 200, body: { saved: true } })
    expect(approvedMessagesAllowlist(db)).toEqual({ conversations: [CHAT_C] })

    const replay = await completeMessagesConversationsRoute(completion, {
      ...state,
      webAuthn: authorization.config,
    })
    expect(errorOf(replay)).toMatchObject({
      status: 409,
      code: "already_decided",
    })
  })

  test("refuses a list the signed approval does not cover and keeps the stored list", async () => {
    const { db, state } = world()
    const reply = await prepareMessagesConversationsRoute(
      prepareRequest({ conversations: [CHAT_C] }),
      state
    )
    const prepared = validateGateMessagesAllowlistPrepared(reply.body)
    if (!prepared.ok) throw new Error(prepared.errors.join("; "))
    const authorization = controlAuthorization(db, signable(prepared.value))
    const refused = await completeMessagesConversationsRoute(
      post("/messages/conversations/complete", {
        allowlist: { conversations: [CHAT_A, CHAT_B, CHAT_C] },
        authorization: authorization.request,
      }),
      { ...state, webAuthn: authorization.config }
    )
    expect(errorOf(refused).status).toBe(409)
    expect(approvedMessagesAllowlist(db)).toEqual(APPROVED)
  })

  test("refuses to prepare a conversation the reader does not report", async () => {
    const { state } = world()
    expect(
      errorOf(
        await prepareMessagesConversationsRoute(
          prepareRequest({ conversations: ["iMessage;-;eve@example.invalid"] }),
          state
        )
      )
    ).toEqual({
      status: 400,
      code: "invalid_request",
      message:
        "invalid Messages allowlist: a conversation is not one Messages reports",
    })
  })

  test("prepare maps a reader failure and is 503 without a reader", async () => {
    const { db, state } = world({
      conversations: readerFails("session_unavailable"),
    })
    expect(
      errorOf(
        await prepareMessagesConversationsRoute(
          prepareRequest({ conversations: [CHAT_A] }),
          state
        )
      )
    ).toMatchObject({ status: 502, code: "session_unavailable" })
    expect(
      errorOf(
        await prepareMessagesConversationsRoute(
          prepareRequest({ conversations: [CHAT_A] }),
          { db }
        )
      ).status
    ).toBe(503)
  })

  test("refuses bodies outside the schema as 400", async () => {
    const { state } = world()
    expect(
      errorOf(
        await prepareMessagesConversationsRoute(
          post("/messages/conversations/prepare", { allowlist: {} }),
          state
        )
      ).status
    ).toBe(400)
    expect(
      errorOf(
        await completeMessagesConversationsRoute(
          post("/messages/conversations/complete", { allowlist: APPROVED }),
          state
        )
      ).status
    ).toBe(400)
  })

  test("a duplicated conversation is 400 at both steps", async () => {
    const { db, state } = world()
    const twice = { conversations: [CHAT_A, CHAT_A] }
    expect(
      errorOf(
        await prepareMessagesConversationsRoute(prepareRequest(twice), state)
      )
    ).toMatchObject({
      status: 400,
      message: "invalid Messages allowlist: a conversation is listed twice",
    })
    const prepared = prepareMessagesAllowlist(
      db,
      { conversations: [CHAT_A] },
      KNOWN
    )
    const authorization = controlAuthorization(db, prepared)
    const reply = await completeMessagesConversationsRoute(
      post("/messages/conversations/complete", {
        allowlist: twice,
        authorization: authorization.request,
      }),
      { ...state, webAuthn: authorization.config }
    )
    expect(errorOf(reply)).toMatchObject({
      status: 400,
      code: "invalid_request",
    })
  })

  test("complete is 503 when WebAuthn is not configured", async () => {
    const { db, state } = world()
    const prepared = prepareMessagesAllowlist(
      db,
      { conversations: [CHAT_A] },
      KNOWN
    )
    const authorization = controlAuthorization(db, prepared)
    const reply = await completeMessagesConversationsRoute(
      post("/messages/conversations/complete", {
        allowlist: { conversations: [CHAT_A] },
        authorization: authorization.request,
      }),
      state
    )
    expect(errorOf(reply)).toEqual({
      status: 503,
      code: "unavailable",
      message: "WebAuthn is unavailable",
    })
    expect(approvedMessagesAllowlist(db)).toEqual(APPROVED)
  })
})

describe("messagesProbe", () => {
  test.each<[string, FakeReaderAnswers["status"], string]>([
    ["a granted reader", undefined, "ok"],
    [
      "a reader without the grant",
      () => ({ buildSha256: "c".repeat(64), fullDiskAccess: false }),
      "auth_failed",
    ],
    [
      "a no_full_disk_access refusal",
      readerFails("no_full_disk_access"),
      "auth_failed",
    ],
    [
      "a reader that is not running",
      readerFails("session_unavailable"),
      "session_unavailable",
    ],
    ["any other failure", readerFails("unavailable"), "unavailable"],
    [
      "an error that is not the reader's",
      () => {
        throw new Error("invented")
      },
      "unavailable",
    ],
  ])("reports %s as %s", async (_name, status, expected) => {
    const reader = fakeMessagesReader(status === undefined ? {} : { status })
    expect(await messagesProbe(reader)()).toBe(expected)
  })
})
