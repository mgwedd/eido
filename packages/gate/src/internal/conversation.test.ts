import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { GateMessagesAllowlist, Intent } from "@eido/schemas"
import { openConversations } from "./assistant/rules.test-support"
import { PROTON_CONNECTOR } from "./bridge/config"
import { BRIDGE_WRITERS } from "./bridge/writers"
import {
  conversationCheck,
  letGoMoved,
  messagesConversation,
} from "./conversation"
import type { ConversationCheck } from "./conversation"
import { createExecutor } from "./executor"
import type { WriteTransport } from "./executor"
import {
  editIntent,
  intentHistory,
  intentStatus,
  lapsedIntent,
  propose,
  renewIntent,
} from "./intents"
import {
  CHAT_A,
  CHAT_B,
  fakeMessagesReader,
  textMessage,
  writtenTo,
} from "./messages/fake-messages-reader.test-support"
import {
  MAIL_OPS,
  auditRows,
  loggedText,
  manifest,
  sample,
  setup,
} from "./test-fixtures"
import type { Setup } from "./test-fixtures"

const sampled = sample("email.reply")
if (sampled.kind !== "email.reply") throw new Error("not a reply")
const reply = sampled
const never: ConversationCheck = () => Promise.reject(new Error("not asked"))

let s: Setup
beforeEach(() => {
  s = setup([
    {
      ...manifest(PROTON_CONNECTOR, MAIL_OPS),
      auth: { type: "password", scopes: ["write"] },
      egress: { hosts: [] },
    },
  ])
})
afterEach(() => s.cleanup())

function waiting(intent: Intent = reply): string {
  const result = propose(s.db, s.policy, { intent, origin: "reactive" })
  if (!result.ok || result.state !== "pending") throw new Error("not waiting")
  return result.intentId
}

const createdAt = (id: string) =>
  Date.parse(
    String(
      s.db.prepare("SELECT created_at FROM intents WHERE id = ?").get(id)?.[
        "created_at"
      ]
    )
  )

describe("letGoMoved", () => {
  it("withdraws a waiting reply whose conversation moved on, asking about it since it was proposed", async () => {
    const id = waiting()
    const check = vi.fn<ConversationCheck>(() => Promise.resolve(true))
    expect(await letGoMoved(s.db, id, check)).toBe(true)
    expect(check.mock.calls).toEqual([
      [{ ...reply, connector: PROTON_CONNECTOR }, createdAt(id)],
    ])
    expect(intentHistory(s.db, id).at(-1)).toMatchObject({
      from: "pending",
      to: "rejected",
      actor: "system",
      reason: "lapsed_moved_on",
    })
    expect(lapsedIntent(s.db, id)?.reason).toBe("lapsed_moved_on")
  })

  it("looks from when it was proposed after an edit too, and from now when it is put up again", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    try {
      const id = waiting()
      const proposedAt = createdAt(id)
      vi.setSystemTime(Date.now() + 60_000)
      const edited = editIntent(
        s.db,
        s.policy,
        id,
        { ...reply, args: { ...reply.args, body: "Changed" } },
        "approver"
      )
      if (!edited.ok) throw new Error(edited.code)
      const check = vi.fn<ConversationCheck>(() => Promise.resolve(true))
      expect(await letGoMoved(s.db, edited.intentId, check)).toBe(true)
      expect(check.mock.calls[0]?.[1]).toBe(proposedAt)
      vi.setSystemTime(Date.now() + 60_000)
      const again = renewIntent(s.db, s.policy, edited.intentId, Date.now())
      if (!again.ok) throw new Error(again.code)
      await letGoMoved(s.db, again.intentId, check)
      expect(check.mock.calls[1]?.[1]).toBe(Date.now())
    } finally {
      vi.useRealTimers()
    }
  })

  it.each<[string, ConversationCheck]>([
    ["has not moved", () => Promise.resolve(false)],
    ["cannot be read", () => Promise.reject(new Error("down"))],
  ])("leaves a reply whose conversation %s", async (_case, check) => {
    const id = waiting()
    expect(await letGoMoved(s.db, id, check)).toBe(false)
    expect(intentStatus(s.db, id)?.state).toBe("pending")
  })

  it("never asks about another kind of mail or an unknown intent", async () => {
    const id = waiting(sample("email.forward"))
    const check = vi.fn<ConversationCheck>(() => Promise.resolve(true))
    expect(await letGoMoved(s.db, id, check)).toBe(false)
    expect(await letGoMoved(s.db, "unknown", check)).toBe(false)
    expect(check).not.toHaveBeenCalled()
    expect(intentStatus(s.db, id)?.state).toBe("pending")
  })

  it("does not claim a reply that was decided while the conversation was read", async () => {
    const id = waiting()
    const check: ConversationCheck = () => {
      s.db.prepare("UPDATE intents SET state='approved' WHERE id=?").run(id)
      return Promise.resolve(true)
    }
    expect(await letGoMoved(s.db, id, check)).toBe(false)
    expect(intentStatus(s.db, id)?.state).toBe("approved")
  })
})

describe("conversationCheck", () => {
  const bound: Intent = { ...reply, connector: PROTON_CONNECTOR }

  it("asks the check of the connector the reply goes out through", async () => {
    const proton = vi.fn<ConversationCheck>(() => Promise.resolve(true))
    const check = conversationCheck(s.db, {
      gmail: never,
      [PROTON_CONNECTOR]: proton,
    })
    expect(await check(bound, 7)).toBe(true)
    expect(proton).toHaveBeenCalledWith(bound, 7)
  })

  it("throws for a connector with no check, one that is not pinned, and one that is off or open", async () => {
    await expect(conversationCheck(s.db, {})(bound, 0)).rejects.toThrow()
    const proton = vi.fn<ConversationCheck>(() => Promise.resolve(true))
    const check = conversationCheck(s.db, {
      gmail: proton,
      [PROTON_CONNECTOR]: proton,
    })
    await expect(check({ ...reply, connector: "gmail" }, 0)).rejects.toThrow()
    s.db.exec("UPDATE connectors SET health = 'open'")
    await expect(check(bound, 0)).rejects.toThrow()
    s.db.exec("UPDATE connectors SET health = 'healthy', enabled = 0")
    await expect(check(bound, 0)).rejects.toThrow()
    expect(proton).not.toHaveBeenCalled()
  })
})

describe("messagesConversation", () => {
  const SINCE = Date.parse("2026-11-30T09:00:00.000Z")
  const LATER = "2026-11-30T09:00:01.000Z"
  const text = sample("messages.send", { conversation: CHAT_A })
  const said = (sentAt: string, fromMe = false, chat = CHAT_A) => ({
    ...textMessage(1, chat, "lorem"),
    sentAt,
    fromMe,
  })
  const ask = (
    messages: ReturnType<typeof said>[],
    open: GateMessagesAllowlist = { conversations: [CHAT_A] }
  ) => {
    openConversations(s.db, open)
    const reader = fakeMessagesReader({
      conversations: () => writtenTo(CHAT_A),
      tail: () => messages,
    })
    return { reader, moved: messagesConversation(s.db, reader)(text, SINCE) }
  }

  it.each([
    ["the other side wrote since", [said(LATER)], true],
    ["the owner wrote since", [said(LATER, true)], true],
    [
      "the last message was there already",
      [said("2026-11-30T09:00:00Z")],
      false,
    ],
    ["only another conversation went on", [said(LATER, false, CHAT_B)], false],
  ])("when %s", async (_case, messages, moved) => {
    const asked = ask(messages)
    expect(await asked.moved).toBe(moved)
    expect(asked.reader.calls).toEqual([
      { op: "tail", chat: CHAT_A, limit: 50 },
    ])
  })

  it("reads one that the owner's rule opens", async () => {
    const asked = ask([said(LATER)], {
      conversations: [],
      everyoneWrittenTo: true,
    })
    expect(await asked.moved).toBe(true)
  })

  it.each<[string, GateMessagesAllowlist]>([
    ["the owner did not open", { conversations: [CHAT_B] }],
    [
      "the owner took out of the rule",
      { conversations: [], everyoneWrittenTo: true, except: [CHAT_A] },
    ],
  ])("never reads a conversation that %s", async (_case, open) => {
    const asked = ask([said(LATER)], open)
    expect(await asked.moved).toBe(false)
    expect(asked.reader.calls.map(({ op }) => op)).not.toContain("tail")
  })

  it("throws when the reader does not answer or the choice cannot be verified", async () => {
    openConversations(s.db, { conversations: [CHAT_A] })
    const down = fakeMessagesReader({
      tail: () => {
        throw new Error("down")
      },
    })
    await expect(messagesConversation(s.db, down)(text, SINCE)).rejects.toThrow(
      "down"
    )
    s.db.exec("UPDATE approved_messages_conversations SET payload_json = '{}'")
    await expect(
      messagesConversation(s.db, fakeMessagesReader())(text, SINCE)
    ).rejects.toThrow("the signed choice is in doubt")
  })
})

describe("an approved reply at the executor", () => {
  function approvedReply(): string {
    const id = waiting()
    s.db.exec(
      "INSERT INTO credentials(credential_id,public_key,sign_count,created_at) VALUES ('credential','synthetic-public-key',0,'now')"
    )
    s.db
      .prepare(
        "INSERT INTO approval_nonces(nonce,intent_id,issued_at,used_at) VALUES ('nonce',?,'then','now')"
      )
      .run(id)
    s.db
      .prepare(
        "INSERT INTO approvals(intent_id,bundle_hash,decision,signature,credential_id,sign_count,nonce,decided_at) SELECT id,payload_hash,'approved','synthetic-signature','credential',0,'nonce','now' FROM intents WHERE id=?"
      )
      .run(id)
    s.db.prepare("UPDATE intents SET state='approved' WHERE id=?").run(id)
    return id
  }
  const sending = () =>
    vi.fn<WriteTransport>(() =>
      Promise.resolve({ upstreamRef: "sent-1", result: {} })
    )

  it("fails and never sends one whose conversation moved on", async () => {
    const id = approvedReply()
    const send = sending()
    const moved = vi.fn<ConversationCheck>(() => Promise.resolve(true))
    const executor = createExecutor(
      s.db,
      BRIDGE_WRITERS,
      send,
      undefined,
      moved
    )
    expect(await executor.execute(id)).toEqual({
      ok: false,
      code: "lapsed_moved_on",
    })
    expect(moved.mock.calls[0]?.[1]).toBe(createdAt(id))
    expect(send).not.toHaveBeenCalled()
    expect(intentStatus(s.db, id)?.state).toBe("failed")
    expect(lapsedIntent(s.db, id)?.reason).toBe("lapsed_moved_on")
    expect(
      s.db.prepare("SELECT count(*) AS n FROM execution_attempts").get()?.["n"]
    ).toBe(0)
  })

  it("keeps the approval while the conversation cannot be read, and sends once it can", async () => {
    const id = approvedReply()
    const send = sending()
    let down = true
    const executor = createExecutor(
      s.db,
      BRIDGE_WRITERS,
      send,
      undefined,
      () =>
        down
          ? Promise.reject(new Error("synthetic upstream text"))
          : Promise.resolve(false)
    )
    expect(await executor.execute(id)).toEqual({
      ok: false,
      code: "connector_unavailable",
    })
    expect(send).not.toHaveBeenCalled()
    expect(intentStatus(s.db, id)?.state).toBe("approved")
    expect(auditRows(s.db).at(-1)?.action).toBe(
      "execute.refused.connector_unavailable"
    )
    expect(loggedText(s.db)).not.toContain("synthetic upstream text")
    down = false
    expect(await executor.execute(id)).toMatchObject({ ok: true })
    expect(send).toHaveBeenCalledTimes(1)
  })

  it("does not take its own reply, sent by a run beside it, for the conversation moving on", async () => {
    const id = approvedReply()
    const send = sending()
    const plain = createExecutor(s.db, BRIDGE_WRITERS, send)
    const beside = createExecutor(
      s.db,
      BRIDGE_WRITERS,
      send,
      undefined,
      async () => (await plain.execute(id)).ok
    )
    expect(await beside.execute(id)).toEqual({
      ok: false,
      code: "invalid_state",
    })
    expect(intentStatus(s.db, id)?.state).toBe("executed")
    expect(send).toHaveBeenCalledTimes(1)
  })
})
