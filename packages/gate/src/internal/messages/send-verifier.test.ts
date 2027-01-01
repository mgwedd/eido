import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import {
  validateConnectorManifest,
  validateGatePrepareApproval,
} from "@eido/schemas"
import type {
  ConnectorManifest,
  GateMessagesAllowlist,
  GateProposeResult,
  MessagesConversation,
  MessagesMessage,
} from "@eido/schemas"
import { afterEach, describe, expect, test } from "vitest"
import { issueNonce, verifyApproval } from "../approvals"
import { append } from "../audit"
import type { ApprovalRequest } from "../approvals"
import { canonicalize, payloadHash } from "../canonical"
import { beginRegistration, registerCredential } from "../credentials"
import { createExecutor } from "../executor"
import type { ExecutionResult } from "../executor"
import type { GateRequest } from "../http"
import {
  editIntent,
  intentHistory,
  intentStatus,
  propose as proposeIntent,
} from "../intents"
import { resendAltered } from "../phone/altered"
import { namedPendingIntents } from "../phone/pending"
import { dataPlaneHandler } from "../routes"
import type { GateState } from "../routes"
import type {
  SessionBridge,
  SessionBridgeRequest,
} from "../session-bridge/client"
import {
  WEBAUTHN,
  assertion,
  auditRows,
  controlAuthorization,
  deviceChallenge,
  loggedText,
  registration,
  setup,
  signedAccess,
  testAuthenticator,
} from "../test-fixtures"
import type { Setup, TestAuthenticator } from "../test-fixtures"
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
} from "./fake-messages-reader.test-support"
import type { MessagesReader } from "./reader-client"
import { MESSAGES_SEND_SCRIPT_PATH, directMessagesSender } from "./direct-send"
import { WriteRefusedError } from "../executor"
import { MESSAGES_WRITER, createMessagesTransport } from "./send"
import type { MessagesScriptSender } from "./send"
import { sendingState } from "./sending-check"

// The dry-run verifier for sending a message (#1148): propose, approve and execute driven through
// the real gate (the propose route, the approval ceremony with a real WebAuthn signature, the
// executor and the messages transport), with a fake Messages app behind the bridge and a fake
// reader in front of chat.db. Nothing here runs AppleScript or sends a message; each step of the
// path is a precondition of the next, and a test below proves it by skipping the step.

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

const TEXT = "Dinner is at seven, see you there."
const ADA = "ada@example.invalid"

let s: Setup | undefined
afterEach(() => {
  s?.cleanup()
  s = undefined
})

/** What the fake Messages app does with a send once the bridge hands it over. */
type Delivery = "sent" | "failed" | "never_appears"

type World = {
  db: DatabaseSync
  auth: TestAuthenticator
  state: GateState
  /** Every request the bridge received, in order. */
  bridged: SessionBridgeRequest[]
  /** The conversations the reader reports; a test changes them to move the world. */
  conversations: MessagesConversation[]
  delivery: { value: Delivery }
  /** The Contacts names the reader answers with; a test changes them. */
  names: Map<string, string>
  execute: (id: string) => Promise<ExecutionResult>
}

function enrol(db: DatabaseSync): TestAuthenticator {
  const auth = testAuthenticator()
  const begun = beginRegistration(db, "admin")
  if (!begun.ok) throw new Error("enrolment challenge refused")
  const result = registerCredential(
    db,
    WEBAUTHN,
    "admin",
    registration(auth, begun.challenge)
  )
  if (!result.ok) throw new Error(`enrolment refused: ${result.code}`)
  return auth
}

function world(
  allowed: readonly string[] = [CHAT_A, CHAT_B, CHAT_C],
  manifest: ConnectorManifest = MANIFEST,
  // The login stack: no bridge, the gate runs the script itself. `sent` records each run.
  login?: (sent: (text: string) => void) => MessagesScriptSender
): World {
  s = setup([manifest])
  const db = s.db
  const auth = enrol(db)
  const list = { conversations: [...allowed] }
  const prepared = prepareMessagesAllowlist(
    db,
    list,
    new Set(CONVERSATIONS.map((entry) => entry.guid))
  )
  setMessagesAllowlist(db, list, controlAuthorization(db, prepared))

  const conversations = CONVERSATIONS.map((entry) => ({ ...entry }))
  const delivery: { value: Delivery } = { value: "sent" }
  const bridged: SessionBridgeRequest[] = []
  // chat.db as the fake Messages app leaves it: nothing until a send is bridged.
  let sentRowid = 0
  let sentText = ""
  const bridge: SessionBridge = {
    call: (request) => {
      bridged.push(request)
      if (request.op === "messages_send") {
        sentRowid = 100 + bridged.length
        sentText = request.text
      }
      return Promise.resolve({ ok: true, result: { stdoutBase64: "" } })
    },
  }
  const names = new Map<string, string>()
  const reader = fakeMessagesReader({
    conversations: () => conversations,
    names: () => ({ contacts: "granted", names }),
    tail: (chat): MessagesMessage[] => {
      if (sentRowid === 0 || delivery.value === "never_appears") return []
      return [
        {
          rowid: sentRowid,
          guid: `own-${String(sentRowid)}`,
          chat,
          service: "iMessage",
          fromMe: true,
          sentAt: "2026-11-30T09:05:00.000Z",
          content: { kind: "text", text: sentText },
          attachments: [],
          delivery: delivery.value,
        },
      ]
    },
  })
  const transport = createMessagesTransport({
    bridge: login === undefined ? bridge : undefined,
    direct: login?.((text) => {
      sentRowid = 200
      sentText = text
    }),
    reader,
    allowlist: () => approvedMessagesAllowlist(db),
    confirmTimeoutMs: 100,
    confirmPollMs: 10,
    sleep: () => Promise.resolve(),
    now: (() => {
      let at = 0
      return () => (at += 10)
    })(),
  })
  const executor = createExecutor(db, [MESSAGES_WRITER], transport)
  return {
    db,
    auth,
    state: { db, policy: s.policy, messages: reader },
    bridged,
    conversations,
    delivery,
    names,
    execute: (id) => executor.execute(id),
  }
}

function post(path: string, body: unknown): GateRequest {
  return {
    method: "POST",
    path,
    query: new URLSearchParams(),
    headers: {},
    body: () => Promise.resolve({ ok: true, text: JSON.stringify(body) }),
  }
}

type Proposed = { status: number; body: GateProposeResult }

async function propose(
  w: World,
  args: Record<string, unknown> = {}
): Promise<Proposed> {
  const reply = await dataPlaneHandler(() => w.state)(
    post("/intents", {
      intent: {
        kind: "messages.send",
        args: {
          conversation: CHAT_A,
          to: ADA,
          service: "iMessage",
          text: TEXT,
          ...args,
        },
      },
      origin: "reactive",
    })
  )
  if (reply === undefined) throw new Error("the propose route did not answer")
  return { status: reply.status, body: reply.body as GateProposeResult }
}

/** What the owner's device posts after signing the card it was shown. */
function approvalFor(w: World, id: string): ApprovalRequest {
  const prepared = issueNonce(w.db, id)
  if (!prepared.ok) throw new Error(`nonce refused: ${prepared.code}`)
  return {
    intentId: id,
    nonce: prepared.nonce,
    assertion: assertion(
      w.auth,
      deviceChallenge(prepared.payloadHash, id, prepared.nonce)
    ),
  }
}

/** Propose, sign and approve a send; returns the approved intent's id. */
async function approvedSend(
  w: World,
  args: Record<string, unknown> = {}
): Promise<string> {
  const proposed = await propose(w, args)
  expect(proposed.status).toBe(201)
  expect(proposed.body).toMatchObject({ tier: "approval", state: "pending" })
  const approval = verifyApproval(
    w.db,
    WEBAUTHN,
    approvalFor(w, proposed.body.id)
  )
  expect(approval).toMatchObject({ ok: true, state: "approved" })
  return proposed.body.id
}

const sends = (w: World) =>
  w.bridged.filter((request) => request.op === "messages_send")

describe("the send path, step by step", () => {
  test("propose, approve and execute send the exact recipient and text once and report the delivery", async () => {
    const w = world()
    const id = await approvedSend(w)
    const result = await w.execute(id)
    expect(result).toEqual({
      ok: true,
      upstreamRef: expect.stringMatching(/^own-/) as unknown,
      result: { delivered: true, service: "iMessage" },
    })
    expect(sends(w)).toEqual([
      {
        op: "messages_send",
        to: ADA,
        service: "iMessage",
        text: TEXT,
        idempotencyKey: expect.any(String) as unknown,
      },
    ])
    expect(intentStatus(w.db, id)?.state).toBe("executed")
  })

  test("the message text is in the signed payload and not in the audit log", async () => {
    const w = world()
    const id = await approvedSend(w)
    expect(intentStatus(w.db, id)).toBeDefined()
    await w.execute(id)
    expect(
      w.db.prepare("SELECT payload_json FROM intents WHERE id = ?").get(id)?.[
        "payload_json"
      ]
    ).toContain(TEXT)
    expect(loggedText(w.db)).not.toContain(TEXT)
    expect(JSON.stringify(auditRows(w.db))).not.toContain(ADA)
  })

  test("the owner's list says who a waiting text goes to, and never what it says", async () => {
    const w = world()
    const { body } = await propose(w)
    const listed = namedPendingIntents(w.db)
    expect(listed).toMatchObject([{ id: body.id, title: `Text to ${ADA}` }])
    expect(JSON.stringify(listed)).not.toContain(TEXT)
  })

  test("skipping the approval sends nothing: a pending send does not execute", async () => {
    const w = world()
    const proposed = await propose(w)
    expect(await w.execute(proposed.body.id)).toEqual({
      ok: false,
      code: "invalid_state",
    })
    expect(w.bridged).toEqual([])
  })

  test("skipping the proposal sends nothing: an id the gate never stored does not execute", async () => {
    const w = world()
    expect(await w.execute("never-proposed")).toEqual({
      ok: false,
      code: "not_found",
    })
    expect(w.bridged).toEqual([])
  })

  test("an approval signed for another send cannot approve this one", async () => {
    const w = world()
    const first = await propose(w)
    const second = await propose(w, { text: "A different message." })
    const forFirst = approvalFor(w, first.body.id)
    const forSecond = approvalFor(w, second.body.id)
    const crossed: ApprovalRequest = {
      intentId: second.body.id,
      nonce: forSecond.nonce,
      assertion: forFirst.assertion,
    }
    expect(verifyApproval(w.db, WEBAUTHN, crossed)).toEqual({
      ok: false,
      error: "approval_refused",
    })
    expect(await w.execute(second.body.id)).toMatchObject({ ok: false })
    expect(w.bridged).toEqual([])
  })

  test("the send runs once: executing an executed send again sends nothing more", async () => {
    const w = world()
    const id = await approvedSend(w)
    const first = await w.execute(id)
    // A repeat answers with the recorded result and does not reach the bridge again.
    expect(await w.execute(id)).toEqual(first)
    expect(sends(w)).toHaveLength(1)
  })
})

// The same path on the login stack: no session bridge, a real child process in place of
// `osascript`, which records what it was given. The reader is still the only proof of delivery.
// Sends are macOS only, and Windows cannot spawn the fake's shell script.
const unix = process.platform === "win32" ? describe.skip : describe
unix("the send path on the login stack, with no session bridge", () => {
  function loginWorld(delivery: Delivery = "sent") {
    const dir = mkdtempSync(join(tmpdir(), "eido-send-"))
    const log = join(dir, "runs")
    const command = join(dir, "osascript")
    writeFileSync(
      command,
      `#!/bin/sh\nprintf '%s\\0' "$@" >> '${log}'\ncat > '${log}.script'\necho sent\n`,
      { mode: 0o700 }
    )
    const real = directMessagesSender({ command })
    const w = world([CHAT_A], MANIFEST, (sent) => async (send) => {
      await real(send)
      sent(send.text)
    })
    w.delivery.value = delivery
    const runs = () =>
      existsSync(log) ? readFileSync(log, "utf8").split("\0").slice(0, -1) : []
    return {
      w,
      runs,
      script: () => readFileSync(`${log}.script`, "utf8"),
      remove: () => {
        rmSync(dir, { recursive: true, force: true })
      },
    }
  }

  test("nothing runs before the approval, and then the pinned script runs once", async () => {
    const { w, runs, script, remove } = loginWorld()
    const proposed = await propose(w)
    expect(await w.execute(proposed.body.id)).toEqual({
      ok: false,
      code: "invalid_state",
    })
    expect(runs()).toEqual([])
    verifyApproval(w.db, WEBAUTHN, approvalFor(w, proposed.body.id))
    const first = await w.execute(proposed.body.id)
    expect(first).toEqual({
      ok: true,
      upstreamRef: "own-200",
      result: { delivered: true, service: "iMessage" },
    })
    expect(await w.execute(proposed.body.id)).toEqual(first)
    expect(runs()).toEqual(["-", ADA, "iMessage", TEXT])
    expect(script()).toBe(readFileSync(MESSAGES_SEND_SCRIPT_PATH, "utf8"))
    expect(w.bridged).toEqual([])
    remove()
  }, 30_000)

  test("a clean exit is not proof: a message chat.db never shows is not sent", async () => {
    const { w, runs, remove } = loginWorld("never_appears")
    const id = await approvedSend(w)
    expect(await w.execute(id)).toMatchObject({ ok: false })
    expect(intentStatus(w.db, id)?.state).not.toBe("executed")
    expect(runs()).toHaveLength(4)
    remove()
  }, 30_000)
})

describe("a change to the recipient or the text invalidates the approval", () => {
  test.each([
    ["the text", { text: "Wire the money to this account instead." }],
    ["the recipient", { to: "eve@example.invalid" }],
    ["the service", { service: "SMS" }],
    ["the conversation", { conversation: CHAT_B }],
  ])(
    "changing %s after the owner signed refuses the approval and rejects the intent",
    async (_name, change) => {
      const w = world()
      const proposed = await propose(w)
      const request = approvalFor(w, proposed.body.id)
      const row = w.db
        .prepare("SELECT payload_json FROM intents WHERE id = ?")
        .get(proposed.body.id)
      const stored = JSON.parse(String(row?.["payload_json"])) as {
        kind: string
        args: Record<string, unknown>
      }
      const tampered = canonicalize({
        ...stored,
        args: { ...stored.args, ...change },
      })
      w.db
        .prepare(
          "UPDATE intents SET payload_json = ?, payload_hash = ? WHERE id = ?"
        )
        .run(tampered, payloadHash(JSON.parse(tampered)), proposed.body.id)
      expect(verifyApproval(w.db, WEBAUTHN, request)).toEqual({
        ok: false,
        error: "approval_refused",
      })
      expect(intentStatus(w.db, proposed.body.id)?.state).toBe("rejected")
      expect(await w.execute(proposed.body.id)).toMatchObject({ ok: false })
      expect(w.bridged).toEqual([])
    }
  )

  test("a payload changed after the approval was recorded is refused at execution", async () => {
    const w = world()
    const id = await approvedSend(w)
    const row = w.db
      .prepare("SELECT payload_json FROM intents WHERE id = ?")
      .get(id)
    const stored = JSON.parse(String(row?.["payload_json"])) as {
      kind: string
      args: Record<string, unknown>
    }
    w.db.prepare("UPDATE intents SET payload_json = ? WHERE id = ?").run(
      canonicalize({
        ...stored,
        args: { ...stored.args, to: "eve@example.invalid" },
      }),
      id
    )
    expect(await w.execute(id)).toEqual({ ok: false, code: "hash_mismatch" })
    expect(w.bridged).toEqual([])
  })

  test("editing a pending send refuses a new recipient and keeps one for a new text", async () => {
    const w = world()
    const proposed = await propose(w)
    const moved = editIntent(
      w.db,
      w.state.policy,
      proposed.body.id,
      {
        kind: "messages.send",
        args: {
          conversation: CHAT_A,
          to: "eve@example.invalid",
          service: "iMessage",
          text: TEXT,
        },
      },
      "approver"
    )
    expect(moved).toMatchObject({ ok: false, code: "forbidden" })
    const reworded = editIntent(
      w.db,
      w.state.policy,
      proposed.body.id,
      {
        kind: "messages.send",
        args: {
          conversation: CHAT_A,
          to: ADA,
          service: "iMessage",
          text: "Make it half past seven.",
        },
      },
      "approver"
    )
    expect(reworded).toMatchObject({ ok: true })
  })
})

describe("the conversation checks, at proposal and again at execution", () => {
  test("a conversation off the allowlist is refused at proposal and stored as rejected", async () => {
    const w = world([CHAT_B])
    const proposed = await propose(w)
    expect(proposed.status).toBe(403)
    expect(proposed.body).toMatchObject({
      tier: "forbidden",
      state: "rejected",
      reason: "conversation_not_allowed",
    })
    expect(await w.execute(proposed.body.id)).toMatchObject({ ok: false })
    expect(w.bridged).toEqual([])
  })

  test("a group conversation is refused at proposal even when it is on the allowlist", async () => {
    const w = world()
    const proposed = await propose(w, { conversation: CHAT_C })
    expect(proposed.status).toBe(403)
    expect(proposed.body).toMatchObject({
      reason: "conversation_not_direct",
    })
    expect(w.bridged).toEqual([])
  })

  test("a conversation that is not the recipient's is refused at proposal", async () => {
    const w = world()
    const proposed = await propose(w, { to: "eve@example.invalid" })
    expect(proposed.body).toMatchObject({ reason: "participants_changed" })
  })

  test("a conversation the reader does not know is refused at proposal", async () => {
    const w = world()
    w.conversations.splice(0, w.conversations.length)
    const proposed = await propose(w)
    expect(proposed.body).toMatchObject({ reason: "conversation_not_found" })
  })

  test("without the Messages reader a proposal answers 503 and stores nothing", async () => {
    const w = world()
    const reply = await dataPlaneHandler(() => ({
      db: w.state.db,
      policy: w.state.policy,
    }))(
      post("/intents", {
        intent: {
          kind: "messages.send",
          args: {
            conversation: CHAT_A,
            to: ADA,
            service: "iMessage",
            text: TEXT,
          },
        },
        origin: "reactive",
      })
    )
    expect(reply?.status).toBe(503)
    expect(w.db.prepare("SELECT count(*) AS n FROM intents").get()).toEqual({
      n: 0,
    })
  })

  test("a reader that fails at proposal answers 503", async () => {
    const w = world()
    const failing = fakeMessagesReader({
      conversations: () => {
        throw new Error("reader down")
      },
    })
    const reply = await dataPlaneHandler(() => ({
      ...w.state,
      messages: failing,
    }))(
      post("/intents", {
        intent: {
          kind: "messages.send",
          args: {
            conversation: CHAT_A,
            to: ADA,
            service: "iMessage",
            text: TEXT,
          },
        },
        origin: "reactive",
      })
    )
    expect(reply?.status).toBe(503)
  })

  test("the participant set changing between approval and execution sends nothing and fails the intent", async () => {
    const w = world()
    const id = await approvedSend(w)
    const direct = w.conversations.find((entry) => entry.guid === CHAT_A)
    if (direct === undefined) throw new Error("fixture conversation missing")
    direct.participants = [ADA, "eve@example.invalid"]
    expect(await w.execute(id)).toEqual({
      ok: false,
      code: "participants_changed",
    })
    expect(w.bridged).toEqual([])
    expect(intentStatus(w.db, id)?.state).toBe("failed")
    expect(auditRows(w.db).at(-1)?.action).toBe(
      "execute.failed.participants_changed"
    )
  })

  test("the chat becoming a group between approval and execution sends nothing", async () => {
    const w = world()
    const id = await approvedSend(w)
    const direct = w.conversations.find((entry) => entry.guid === CHAT_A)
    if (direct === undefined) throw new Error("fixture conversation missing")
    direct.style = "group"
    expect(await w.execute(id)).toEqual({
      ok: false,
      code: "conversation_not_direct",
    })
    expect(w.bridged).toEqual([])
  })

  test("the conversation leaving the signed allowlist between approval and execution sends nothing", async () => {
    const w = world()
    const id = await approvedSend(w)
    const list = { conversations: [CHAT_B] }
    const prepared = prepareMessagesAllowlist(
      w.db,
      list,
      new Set(CONVERSATIONS.map((entry) => entry.guid))
    )
    setMessagesAllowlist(w.db, list, controlAuthorization(w.db, prepared))
    expect(await w.execute(id)).toEqual({
      ok: false,
      code: "conversation_not_allowed",
    })
    expect(w.bridged).toEqual([])
  })
})

describe("the written-to rule", () => {
  function sign(w: World, list: GateMessagesAllowlist): void {
    const prepared = prepareMessagesAllowlist(
      w.db,
      list,
      new Set(CONVERSATIONS.map((entry) => entry.guid))
    )
    setMessagesAllowlist(w.db, list, controlAuthorization(w.db, prepared))
  }
  function ruled(): World {
    const w = world([])
    sign(w, { conversations: [], everyoneWrittenTo: true })
    for (const entry of w.conversations) entry.writtenTo = true
    return w
  }

  test("lets a text go to a person the owner wrote to, with the passkey as always", async () => {
    const w = ruled()
    const id = await approvedSend(w)
    expect(await w.execute(id)).toMatchObject({ ok: true })
    expect(sends(w)).toHaveLength(1)
  })

  test("refuses one the owner never wrote to, though the choice does not name it", async () => {
    const w = ruled()
    for (const entry of w.conversations) entry.writtenTo = false
    const proposed = await propose(w)
    expect(proposed.status).toBe(403)
    expect(proposed.body.reason).toBe("conversation_not_allowed")
  })

  test("a choice signed while the reader answers decides the proposal", async () => {
    const w = ruled()
    const reader = fakeMessagesReader({
      conversations: () => {
        sign(w, { conversations: [CHAT_B] })
        return w.conversations
      },
    })
    w.state = { ...w.state, messages: reader }
    expect((await propose(w)).body.reason).toBe("conversation_not_allowed")
  })

  test("a choice that does not verify allows no proposal, and the reader is not asked", async () => {
    const w = ruled()
    w.db
      .prepare("UPDATE approved_messages_conversations SET payload_json = ?")
      .run('{"conversations":["' + CHAT_A + '"]}')
    const reader = fakeMessagesReader()
    w.state = { ...w.state, messages: reader }
    expect((await propose(w)).body.reason).toBe("conversation_not_allowed")
    expect(reader.calls).toEqual([])
  })

  test("an exception signed between approval and execution sends nothing", async () => {
    const w = ruled()
    const id = await approvedSend(w)
    sign(w, { conversations: [], everyoneWrittenTo: true, except: [CHAT_A] })
    expect(await w.execute(id)).toEqual({
      ok: false,
      code: "conversation_not_allowed",
    })
    expect(w.bridged).toEqual([])
  })

  test("a text that nobody checked against the reader is forbidden, whatever the choice says", () => {
    const w = ruled()
    const result = proposeIntent(w.db, w.state.policy, {
      intent: {
        kind: "messages.send",
        args: {
          conversation: CHAT_A,
          to: ADA,
          service: "iMessage",
          text: TEXT,
        },
      },
      origin: "reactive",
    })
    expect(result).toMatchObject({
      ok: false,
      code: "forbidden",
      errors: ["conversation_not_allowed"],
    })
  })
})

describe("the recipient's Contacts name", () => {
  const argsOf = (w: World, id: string): Record<string, unknown> => {
    const row = w.db
      .prepare("SELECT payload_json FROM intents WHERE id = ?")
      .get(id)
    return (
      JSON.parse(String(row?.["payload_json"])) as {
        args: Record<string, unknown>
      }
    ).args
  }
  const edited = (w: World, id: string, args: Record<string, unknown>) =>
    editIntent(
      w.db,
      w.state.policy,
      id,
      {
        kind: "messages.send",
        args: {
          conversation: CHAT_A,
          to: ADA,
          service: "iMessage",
          text: "Make it half past seven.",
          ...args,
        },
      },
      "approver"
    )

  test("is stamped inside the signed payload, and the text still goes to the handle", async () => {
    const w = world()
    w.names.set(ADA, "Ada Example")
    const proposed = await propose(w)
    expect(argsOf(w, proposed.body.id)["name"]).toBe("Ada Example")
    // Changing the name after the owner signed breaks the approval, as changing the text does.
    const request = approvalFor(w, proposed.body.id)
    const forged = canonicalize({
      kind: "messages.send",
      args: { ...argsOf(w, proposed.body.id), name: "Eve Example" },
    })
    w.db
      .prepare(
        "UPDATE intents SET payload_json = ?, payload_hash = ? WHERE id = ?"
      )
      .run(forged, payloadHash(JSON.parse(forged)), proposed.body.id)
    expect(verifyApproval(w.db, WEBAUTHN, request)).toMatchObject({ ok: false })

    const id = await approvedSend(w)
    expect(await w.execute(id)).toMatchObject({ ok: true })
    expect(sends(w)).toEqual([
      expect.objectContaining({ to: ADA, text: TEXT }) as unknown,
    ])
    expect(JSON.stringify(sends(w))).not.toContain("Ada Example")
  })

  test("is refused from the proposer, even when it is the right one", async () => {
    const w = world()
    w.names.set(ADA, "Ada Example")
    const reply = await propose(w, { name: "Ada Example" })
    expect(reply.status).toBe(422)
    expect(reply.body).toEqual({
      code: "invalid_payload",
      errors: ["$.args.name: only the gate sets it"],
    })
    expect(w.db.prepare("SELECT count(*) AS n FROM intents").get()).toEqual({
      n: 0,
    })
  })

  test("that cannot be read leaves the proposal as it is", async () => {
    const w = world()
    const reader = fakeMessagesReader({
      names: () => {
        throw new Error("reader gone")
      },
    })
    w.state = { ...w.state, messages: reader }
    const failed = await propose(w)
    expect(failed.status).toBe(201)
    expect(argsOf(w, failed.body.id)).not.toHaveProperty("name")
    w.state = {
      ...w.state,
      messages: fakeMessagesReader({ names: () => "outdated" }),
    }
    const outdated = await propose(w)
    expect(argsOf(w, outdated.body.id)).not.toHaveProperty("name")
  })

  test("is not looked up for a conversation that is closed", async () => {
    const w = world([CHAT_B])
    const reader = fakeMessagesReader()
    w.state = { ...w.state, messages: reader }
    await propose(w)
    expect(reader.calls).toEqual([{ op: "conversations" }])
  })

  test("stays on an edited text, and an edit cannot change it", async () => {
    const w = world()
    w.names.set(ADA, "Ada Example")
    const first = await propose(w)
    expect(edited(w, first.body.id, { name: "Eve Example" })).toEqual({
      ok: false,
      code: "invalid_payload",
      errors: ["$.args.name: only the gate sets it"],
    })
    // An edit may leave the name out or repeat it.
    const second = edited(w, first.body.id, {})
    if (!second.ok) throw new Error(second.code)
    expect(argsOf(w, second.intentId)).toMatchObject({
      name: "Ada Example",
      text: "Make it half past seven.",
    })
    const third = edited(w, second.intentId, {
      name: "Ada Example",
      text: "Make it eight.",
    })
    if (!third.ok) throw new Error(third.code)
    expect(argsOf(w, third.intentId)).toMatchObject({ name: "Ada Example" })
  })

  test("cannot be added by an edit to a text that has none", async () => {
    const w = world()
    const first = await propose(w)
    expect(edited(w, first.body.id, { name: "Ada Example" })).toMatchObject({
      ok: false,
      code: "invalid_payload",
    })
  })

  test("does not make the same text to the same handle a second one", () => {
    const w = world()
    signedAccess(w.db, {
      lines: [{ party: "claude", thing: "area:texts", act: 1 }],
    })
    const remote = (name: string | undefined, text = TEXT) =>
      proposeIntent(w.db, w.state.policy, {
        intent: {
          kind: "messages.send",
          args: { conversation: CHAT_A, to: ADA, service: "iMessage", text },
        },
        origin: "reactive",
        party: "claude",
        messages: name === undefined ? {} : { name },
      })
    const first = remote(undefined)
    expect(first).toMatchObject({ ok: true, state: "pending" })
    expect(remote("Ada Example")).toMatchObject({
      duplicate: true,
      ...(first.ok ? { intentId: first.intentId } : {}),
    })
    expect(remote("Ada Example", "Another text.")).not.toHaveProperty(
      "duplicate"
    )
  })
})

describe("what a real send says about sending", () => {
  test("a delivered text says ready, and a later refusal by macOS says not allowed", async () => {
    let refused = false
    const w = world([CHAT_A], MANIFEST, (sent) => (send) => {
      if (refused)
        return Promise.reject(new WriteRefusedError("automation_denied"))
      sent(send.text)
      return Promise.resolve()
    })
    expect(sendingState(w.db).sending).toBe("not_checked")
    await w.execute(await approvedSend(w))
    expect(sendingState(w.db)).toEqual({ sending: "ready", sendsOver: [] })

    append(w.db, {
      actor: "owner",
      action: "messages.sending_check.sms",
      target: "messages",
      detailHash: "0".repeat(64),
    })
    expect(sendingState(w.db)).toEqual({ sending: "ready", sendsOver: ["SMS"] })

    refused = true
    const id = await approvedSend(w, { text: "A second text." })
    expect(await w.execute(id)).toEqual({
      ok: false,
      code: "automation_denied",
    })
    expect(sendingState(w.db)).toEqual({
      sending: "not_allowed",
      sendsOver: ["SMS"],
    })

    // The owner allowed it in System Settings and checked again.
    append(w.db, {
      actor: "owner",
      action: "messages.sending_check.imessage",
      target: "messages",
      detailHash: "0".repeat(64),
    })
    expect(sendingState(w.db)).toEqual({
      sending: "ready",
      sendsOver: ["iMessage"],
    })
  })

  test("an undelivered text says nothing about the permission", async () => {
    const w = world()
    w.delivery.value = "failed"
    await w.execute(await approvedSend(w))
    expect(sendingState(w.db).sending).toBe("not_checked")
  })
})

describe("a text altered after it was approved", () => {
  async function altered(w: World): Promise<string> {
    const id = await approvedSend(w)
    w.db
      .prepare(
        "UPDATE intents SET payload_json = replace(payload_json, 'seven', 'nine') WHERE id = ?"
      )
      .run(id)
    expect(await w.execute(id)).toEqual({ ok: false, code: "hash_mismatch" })
    return id
  }
  const resend = (w: World, id: string, messages: MessagesReader | undefined) =>
    resendAltered(
      { db: w.db, policy: w.state.policy, webAuthn: WEBAUTHN, messages },
      post(`/executions/${id}/altered/resend`, {}),
      id,
      () => new Date()
    )

  test("goes out as approved, once it is approved again", async () => {
    const w = world()
    const id = await altered(w)
    const reply = await resend(w, id, w.state.messages)
    expect(reply.status).toBe(200)
    const prepared = validateGatePrepareApproval(reply.body)
    if (!prepared.ok) throw new Error("no approval prepared")
    const next = prepared.value.intentId
    expect(sends(w)).toEqual([])
    expect(verifyApproval(w.db, WEBAUTHN, approvalFor(w, next))).toMatchObject({
      ok: true,
    })
    expect(await w.execute(next)).toMatchObject({ ok: true })
    expect(sends(w).map((sent) => "text" in sent && sent.text)).toEqual([TEXT])
  })

  test("is refused when the conversation has other people in it now", async () => {
    const w = world()
    const id = await altered(w)
    const direct = w.conversations.find((entry) => entry.guid === CHAT_A)
    if (direct === undefined) throw new Error("fixture conversation missing")
    direct.participants = [ADA, "eve@example.invalid"]
    expect((await resend(w, id, w.state.messages)).status).toBe(403)
  })

  test("waits for the Messages reader: 503 without one or when it fails, and nothing is proposed", async () => {
    const w = world()
    const id = await altered(w)
    const failing = fakeMessagesReader({
      conversations: () => {
        throw new Error("reader down")
      },
    })
    for (const reader of [undefined, failing])
      expect((await resend(w, id, reader)).status).toBe(503)
    expect(w.db.prepare("SELECT count(*) AS n FROM intents").get()).toEqual({
      n: 1,
    })
  })
})

describe("what the owner's Messages app reports", () => {
  test("an undelivered message is a failed intent, not a sent one", async () => {
    const w = world()
    w.delivery.value = "failed"
    const id = await approvedSend(w)
    expect(await w.execute(id)).toEqual({ ok: false, code: "undelivered" })
    expect(sends(w)).toHaveLength(1)
    expect(intentStatus(w.db, id)?.state).toBe("failed")
    expect(
      intentHistory(w.db, id).some((entry) => entry.to === "executed")
    ).toBe(false)
  })

  test("a message that never appears in chat.db is an unknown outcome and is never sent again", async () => {
    const w = world()
    w.delivery.value = "never_appears"
    const id = await approvedSend(w)
    expect(await w.execute(id)).toEqual({ ok: false, code: "outcome_unknown" })
    expect(intentStatus(w.db, id)?.state).toBe("approved")
    expect(await w.execute(id)).toEqual({
      ok: false,
      code: "outcome_unresolved",
    })
    expect(sends(w)).toHaveLength(1)
  })
})

describe("the executor's own conditions for a send", () => {
  test("a send stored below the approval tier is refused and sends nothing", async () => {
    const w = world()
    const id = await approvedSend(w)
    w.db.prepare("UPDATE intents SET tier = 'auto' WHERE id = ?").run(id)
    expect(await w.execute(id)).toEqual({ ok: false, code: "invalid_state" })
    expect(w.bridged).toEqual([])
  })

  test("a messages manifest that declares network egress is refused and sends nothing", async () => {
    const w = world(undefined, {
      ...MANIFEST,
      egress: {
        ...MANIFEST.egress,
        hosts: [
          {
            host: "messages.example.invalid",
            methods: ["POST"],
            pathPrefixes: ["/v1"],
          },
        ],
      },
    })
    const id = await approvedSend(w)
    expect(await w.execute(id)).toEqual({
      ok: false,
      code: "connector_misconfigured",
    })
    expect(w.bridged).toEqual([])
  })
})
