import { readFileSync } from "node:fs"
import type { DatabaseSync } from "node:sqlite"
import {
  validateConnectorManifest,
  validateGateMessagesSetup,
} from "@eido/schemas"
import type { GateMessagesAllowlist, GateMessagesSetup } from "@eido/schemas"
import { afterEach, describe, expect, test, vi } from "vitest"
import { append } from "../audit"
import { openControlDb } from "../control-db"
import type { GateRequest, Reply } from "../http"
import { auditRows, controlAuthorization, signedPin } from "../test-fixtures"
import { prepareMessagesAllowlist, setMessagesAllowlist } from "./allowlist"
import {
  BUILD_SHA256,
  CHAT_A,
  CHAT_B,
  CHAT_C,
  CONVERSATIONS,
  fakeMessagesReader,
  writtenTo,
} from "./fake-messages-reader.test-support"
import type { FakeReaderAnswers } from "./fake-messages-reader.test-support"
import { MessagesReaderError } from "./reader-client"
import type { MessagesReaderFailure } from "./reader-client"
import type { MessagesRouteState } from "./routes"
import { askContactsRoute, checkSendingRoute, getMessagesSetup } from "./setup"

const dbs: DatabaseSync[] = []
afterEach(() => {
  for (const db of dbs.splice(0)) if (db.isOpen) db.close()
  vi.useRealTimers()
})

function controlDb(list?: GateMessagesAllowlist, pinned = true): DatabaseSync {
  const db = openControlDb(":memory:")
  dbs.push(db)
  if (pinned) {
    const manifest = validateConnectorManifest(
      JSON.parse(
        readFileSync(
          new URL(
            "../../../../schemas/manifests/messages.json",
            import.meta.url
          ),
          "utf8"
        )
      )
    )
    if (!manifest.ok) throw new Error(manifest.errors.join("; "))
    signedPin(db, manifest.value)
  }
  if (list !== undefined) {
    const known = new Set(CONVERSATIONS.map((entry) => entry.guid))
    const prepared = prepareMessagesAllowlist(db, list, known)
    setMessagesAllowlist(db, list, controlAuthorization(db, prepared))
  }
  return db
}

function setupOf(reply: Reply): GateMessagesSetup {
  expect(reply.status).toBe(200)
  const checked = validateGateMessagesSetup(reply.body)
  if (!checked.ok) throw new Error(checked.errors.join("; "))
  return checked.value
}

const post = (body: unknown): GateRequest => ({
  method: "POST",
  path: "/messages/setup/contacts",
  query: new URLSearchParams(),
  headers: {},
  body: () => Promise.resolve({ ok: true, text: JSON.stringify(body) }),
})

const fails = (code: MessagesReaderFailure) => () => {
  throw new MessagesReaderError(code, "invented")
}

describe("GET /messages/setup", () => {
  test("says that all is ready, with the number of open conversations", async () => {
    const db = controlDb({
      conversations: [CHAT_C],
      everyoneWrittenTo: true,
    })
    const messages = fakeMessagesReader({
      conversations: () => writtenTo(CHAT_A),
    })
    const reply = await getMessagesSetup({ db, messages })
    expect(setupOf(reply)).toEqual({
      reader: "ready",
      connector: "on",
      contacts: "granted",
      sending: "not_checked",
      sendsOver: [],
      open: 2,
    })
    expect(JSON.stringify(reply.body)).not.toContain("example.invalid")
    expect(auditRows(db).at(-1)?.action).toBe("messages.read.conversations")
  })

  test("without a reader it is not installed, and only a list without the rule can be counted", async () => {
    expect(
      setupOf(await getMessagesSetup({ db: controlDb(undefined, false) }))
    ).toEqual({
      reader: "not_installed",
      connector: "off",
      contacts: "unknown",
      sending: "not_checked",
      sendsOver: [],
      open: 0,
    })
    const rule = controlDb({ conversations: [], everyoneWrittenTo: true })
    expect(setupOf(await getMessagesSetup({ db: rule })).open).toBeNull()
  })

  const status =
    (over: Partial<ReturnType<NonNullable<FakeReaderAnswers["status"]>>>) =>
    () => ({
      buildSha256: BUILD_SHA256,
      fullDiskAccess: true,
      contacts: "granted" as const,
      ...over,
    })
  const old = () => ({ buildSha256: BUILD_SHA256, fullDiskAccess: true })

  test.each<
    [string, FakeReaderAnswers, GateMessagesSetup["reader"], number | null]
  >([
    [
      "no answer on the socket",
      { status: fails("session_unavailable") },
      "not_running",
      null,
    ],
    ["a failed status", { status: fails("bad_reply") }, "failed", null],
    [
      "no Full Disk Access",
      { status: status({ fullDiskAccess: false }) },
      "no_disk_access",
      null,
    ],
    [
      "Full Disk Access lost after the status",
      { conversations: fails("no_full_disk_access") },
      "no_disk_access",
      null,
    ],
    [
      "a changed Messages database",
      { conversations: fails("schema_mismatch") },
      "unknown_layout",
      null,
    ],
    ["a failed list", { conversations: fails("unavailable") }, "failed", null],
    ["a reader that knows no Contacts", { status: old }, "outdated", 0],
  ])("%s", async (_name, answers, reader, open) => {
    const db = controlDb({ conversations: [], everyoneWrittenTo: true })
    const setup = setupOf(
      await getMessagesSetup({ db, messages: fakeMessagesReader(answers) })
    )
    expect([setup.reader, setup.open]).toEqual([reader, open])
  })

  test("an outdated reader without Full Disk Access is updated first", async () => {
    const messages = fakeMessagesReader({
      status: () => ({ ...old(), fullDiskAccess: false }),
    })
    const setup = setupOf(await getMessagesSetup({ db: controlDb(), messages }))
    expect(setup).toMatchObject({ reader: "outdated", contacts: "unknown" })
  })

  test("a choice that does not verify is never counted", async () => {
    const db = controlDb({ conversations: [CHAT_A] })
    db.prepare(
      "UPDATE approved_messages_conversations SET payload_json = '{}'"
    ).run()
    const setup = setupOf(
      await getMessagesSetup({ db, messages: fakeMessagesReader() })
    )
    expect(setup.open).toBeNull()
  })
})

describe("POST /messages/setup/contacts", () => {
  test("asks through the reader and answers with the state after it", async () => {
    let contacts: "granted" | "not_asked" = "not_asked"
    const messages = fakeMessagesReader({
      status: () => ({
        buildSha256: BUILD_SHA256,
        fullDiskAccess: true,
        contacts,
      }),
      askContacts: () => (contacts = "granted"),
    })
    const state = { db: controlDb(), messages }
    expect(setupOf(await getMessagesSetup(state)).contacts).toBe("not_asked")
    expect(setupOf(await askContactsRoute(post({}), state)).contacts).toBe(
      "granted"
    )
  })

  test("a failed ask, or no reader, still answers with the state", async () => {
    const db = controlDb()
    const messages = fakeMessagesReader({
      askContacts: fails("unavailable"),
    })
    expect(
      setupOf(await askContactsRoute(post({}), { db, messages })).reader
    ).toBe("ready")
    expect(setupOf(await askContactsRoute(post({}), { db })).reader).toBe(
      "not_installed"
    )
  })

  test("does not hold the request while the prompt waits for the owner", async () => {
    const reader = fakeMessagesReader()
    const messages = {
      ...reader,
      askContacts: () => new Promise<never>(() => undefined),
    }
    const reply = await askContactsRoute(
      post({}),
      { db: controlDb(), messages },
      20
    )
    expect(setupOf(reply).reader).toBe("ready")
  })

  test.each([[{ handle: "+15555550123" }], [[]], ["x"], [null]])(
    "refuses the body %j and asks nothing",
    async (body) => {
      const messages = fakeMessagesReader()
      const db = controlDb()
      const check = vi.fn(() => Promise.resolve())
      const state: MessagesRouteState = {
        db,
        messages,
        messagesSendingCheck: check,
      }
      expect((await askContactsRoute(post(body), state)).status).toBe(400)
      expect((await checkSendingRoute(post(body), state)).status).toBe(400)
      expect(messages.calls).toEqual([])
      expect(check).not.toHaveBeenCalled()
    }
  )
})

describe("POST /messages/setup/sending", () => {
  test("runs the check and answers with what it recorded", async () => {
    const db = controlDb()
    const reply = await checkSendingRoute(post({}), {
      db,
      messages: fakeMessagesReader(),
      messagesSendingCheck: () => {
        append(db, {
          actor: "owner",
          action: "messages.sending_check.imessage",
          target: "messages",
          detailHash: "0".repeat(64),
        })
        return Promise.resolve()
      },
    })
    expect(setupOf(reply)).toMatchObject({
      sending: "ready",
      sendsOver: ["iMessage"],
    })
  })

  test("where the gate runs no script it stays not_checked and records nothing", async () => {
    const db = controlDb({ conversations: [CHAT_B] })
    const before = auditRows(db).length
    const setup = setupOf(await checkSendingRoute(post({}), { db }))
    expect(setup.sending).toBe("not_checked")
    expect(auditRows(db)).toHaveLength(before)
  })
})
