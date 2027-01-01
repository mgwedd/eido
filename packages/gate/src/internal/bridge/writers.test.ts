import type { DatabaseSync } from "node:sqlite"
import { simpleParser } from "mailparser"
import { afterEach, describe, expect, it } from "vitest"
import type { ConnectorManifest, Intent } from "@eido/schemas"
import { issueNonce, verifyApproval } from "../approvals"
import { canonicalize, payloadHash } from "../canonical"
import { beginRegistration, registerCredential } from "../credentials"
import { createExecutor } from "../executor"
import type { WriteRequest } from "../executor"
import { intentStatus, propose } from "../intents"
import { NothingSentError } from "../mail-send"
import {
  BODY_MARKER,
  MAIL_OPS,
  WEBAUTHN,
  assertion,
  auditRows,
  deviceChallenge,
  loggedText,
  manifest,
  registration,
  sample,
  signedAccess,
  setup,
  testAuthenticator,
} from "../test-fixtures"
import type { Setup, TestAuthenticator } from "../test-fixtures"
import { InMemoryVault } from "../vault/vault"
import { BRIDGE_PASSWORD_KEY, createProtonBridge, rawSha256 } from "./bridge"
import type { FoundMessage, ProtonBridge } from "./bridge"
import { PROTON_CONNECTOR } from "./config"
import { BridgeNotOpenedError } from "./errors"
import { rawMessage, startFakeBridge } from "./fake-bridge"
import type { FakeBridge, FakeBridgeOptions, FakeMessage } from "./fake-bridge"
import {
  BRIDGE_WRITERS,
  bridgeTransport,
  prefixed,
  replyRecipients,
  sameRecipients,
} from "./writers"

const USER = "assistant@example.invalid"
const PASSWORD = "synthetic-bridge-password-91aa"

const BRIDGE_OPS = MAIL_OPS.filter((op) =>
  [
    "email.draft",
    "email.send",
    "email.reply",
    "email.forward",
    "email.trash",
  ].includes(op.intentKind ?? "")
)

/** Core's Proton manifest shape (#22): password auth and no HTTP egress. */
function protonManifest(name = PROTON_CONNECTOR): ConnectorManifest {
  return {
    ...manifest(name, BRIDGE_OPS),
    auth: { type: "password", scopes: ["write"] },
    egress: { hosts: [] },
  }
}

const original = rawMessage({
  messageId: "<original@example.invalid>",
  subject: "Plans",
  body: "lorem ipsum",
  references: "<root@example.invalid>",
  replyTo: "Desk <desk@example.invalid>",
  to: "Owner <owner@example.invalid>, assistant@example.invalid",
  cc: "Carol <carol@example.invalid>",
})

/** Another message carrying the original's Message-ID, as a sender could plant one. */
const planted = rawMessage({
  messageId: "<original@example.invalid>",
  subject: "Plans",
  body: "planted-body-5e1c",
  replyTo: "Mallory <mallory@example.invalid>",
  to: "assistant@example.invalid",
})

let s: Setup | undefined
let fake: FakeBridge | undefined
afterEach(async () => {
  s?.cleanup()
  s = undefined
  await fake?.close()
  fake = undefined
})

type World = {
  db: DatabaseSync
  fake: FakeBridge
  auth: TestAuthenticator
  run: (id: string) => ReturnType<ReturnType<typeof createExecutor>["execute"]>
  propose: (intent: Intent, party?: string) => string
}

async function world(
  connector = protonManifest(),
  inbox: FakeMessage[] = [{ uid: 7, raw: original, flags: [] }],
  smtp: Pick<FakeBridgeOptions, "refuseRecipients" | "afterData"> = {}
): Promise<World> {
  s = setup([connector])
  const db = s.db
  const policy = s.policy
  fake = await startFakeBridge({
    username: USER,
    password: PASSWORD,
    ...smtp,
    mailboxes: {
      INBOX: {
        uidValidity: 1700000001,
        uidNext: 8,
        messages: inbox,
      },
      Drafts: { uidValidity: 1700000002, uidNext: 1, messages: [] },
      Trash: { uidValidity: 1700000003, uidNext: 1, messages: [] },
    },
  })
  const vault = new InMemoryVault()
  await vault.set(BRIDGE_PASSWORD_KEY, PASSWORD)
  const bridge = createProtonBridge({
    config: {
      host: "127.0.0.1",
      imapPort: fake.imapPort,
      smtpPort: fake.smtpPort,
      tls: "none",
      username: USER,
      searchFolders: ["INBOX"],
    },
    vault,
  })
  const executor = createExecutor(db, BRIDGE_WRITERS, bridgeTransport(bridge))
  const auth = testAuthenticator()
  const begun = beginRegistration(db, "admin")
  if (!begun.ok) throw new Error("enrolment challenge refused")
  const enrolled = registerCredential(
    db,
    WEBAUTHN,
    "admin",
    registration(auth, begun.challenge)
  )
  if (!enrolled.ok) throw new Error("enrolment refused")
  return {
    db,
    fake,
    auth,
    run: (id) => executor.execute(id),
    propose: (intent, party) => {
      const result = propose(db, policy, {
        intent,
        origin: "reactive",
        ...(party === undefined ? {} : { party }),
      })
      if (!result.ok) throw new Error(result.code)
      return result.intentId
    },
  }
}

/** The owner's signed approval, through the same verification the phone route uses. */
function approve(w: World, id: string): void {
  const prepared = issueNonce(w.db, id)
  if (!prepared.ok) throw new Error(`prepare refused: ${prepared.code}`)
  const result = verifyApproval(w.db, WEBAUTHN, {
    intentId: id,
    nonce: prepared.nonce,
    assertion: assertion(
      w.auth,
      deviceChallenge(prepared.payloadHash, id, prepared.nonce)
    ),
  })
  if (!result.ok) throw new Error("approval refused")
}

const writes = (f: FakeBridge) =>
  f.imapCommands.filter((command) => /^(APPEND|UID MOVE)/.test(command))

describe("Bridge writers through the executor", () => {
  it("runs an auto-tier draft as one APPEND to Drafts and sends nothing", async () => {
    const w = await world()
    const id = w.propose(
      sample("email.draft", {
        to: ["guest@example.invalid"],
        bcc: ["hidden@example.invalid"],
        subject: "Agenda",
        body: BODY_MARKER,
        inReplyToMessageId: "<original@example.invalid>",
      })
    )
    const result = await w.run(id)
    expect(result).toMatchObject({
      ok: true,
      result: { folder: "Drafts", uid: 1 },
    })
    expect(writes(w.fake)).toEqual([
      expect.stringMatching(/^APPEND Drafts \(\\Draft \\Seen\)/),
    ])
    expect(w.fake.smtpCommands).toEqual([])
    const draft =
      w.fake.mailboxes.get("Drafts")?.messages[0]?.raw.toString("utf8") ?? ""
    expect(draft).toMatch(/^From: assistant@example\.invalid$/m)
    expect(draft).toMatch(/^Bcc: hidden@example\.invalid$/m)
    expect(draft).toMatch(/^In-Reply-To: <original@example\.invalid>$/m)
    expect(draft).toMatch(
      /^References: <root@example\.invalid> <original@example\.invalid>$/m
    )
    expect(draft).toContain(BODY_MARKER)
  })

  it("runs an approved send as one SMTP message from the assistant identity", async () => {
    const w = await world()
    const id = w.propose(
      sample("email.send", {
        to: ["guest@example.invalid"],
        cc: ["copy@example.invalid"],
        subject: "Hello",
        body: BODY_MARKER,
      })
    )
    approve(w, id)
    const result = await w.run(id)
    expect(result).toMatchObject({ ok: true })
    expect(w.fake.sent).toHaveLength(1)
    expect(w.fake.sent[0]?.from).toBe(USER)
    expect(w.fake.sent[0]?.to).toEqual([
      "guest@example.invalid",
      "copy@example.invalid",
    ])
    expect(w.fake.sent[0]?.data).toMatch(/^Subject: Hello$/m)
    expect(writes(w.fake)).toEqual([])
  })

  const hello = {
    kind: "email.send" as const,
    connector: PROTON_CONNECTOR,
    from: USER,
    args: {
      to: ["guest@example.invalid"],
      cc: ["copy@example.invalid"],
      subject: "Hello",
      body: BODY_MARKER,
    },
  }

  it("sends an answer in the thread the owner signed, with nothing else of it", async () => {
    const w = await world()
    signedAccess(w.db, {
      lines: [{ party: "claude", thing: "area:email", act: 1 }],
    })
    const id = w.propose(
      {
        ...hello,
        answers: {
          conversation: "00000000-0000-4000-8000-000000000001",
          messageId: "<reply@example.invalid>",
          references: ["<first@example.invalid>"],
        },
      },
      "claude"
    )
    approve(w, id)
    expect(await w.run(id)).toMatchObject({ ok: true })
    const data = w.fake.sent[0]?.data ?? ""
    expect(data).toMatch(/^In-Reply-To: <reply@example\.invalid>$/m)
    expect(data).toMatch(
      /^References: <first@example\.invalid> <reply@example\.invalid>$/m
    )
    expect(data).not.toContain("00000000-0000-4000-8000-000000000001")
  })

  const WORDS = [
    ["Saturday", "Could we meet at ten?"],
    ["Caf\u00e9 at ten \u{1f33f}", "Zo\u00eb \u2013 see you there.\n\nSam"],
    [
      "The plot, the shed roof and the water butt: what is left to do before the frost comes",
      `${"One line that is longer than a line of mail may be. ".repeat(40)}\n.\nFrom here on = 100%.\n  End`,
    ],
    ["Re: 50% =C3=A9 & <b>", "<b>Not</b> markup &amp; not decoded =20 ?="],
  ] as const

  it.each(WORDS)(
    "invariant: whoever gets the email reads exactly the subject and text that were signed: %s",
    async (subject, body) => {
      const w = await world()
      const signed = { ...hello, args: { ...hello.args, subject, body } }
      const id = w.propose(signed)
      approve(w, id)
      expect(await w.run(id)).toMatchObject({ ok: true })
      const read = await simpleParser(w.fake.sent[0]?.data ?? "")
      expect(read.subject).toBe(signed.args.subject)
      expect(read.text?.replace(/\n+$/, "")).toBe(signed.args.body)
      expect(read.html).toBe(false)
      expect([read.to, read.cc].flat().map((list) => list?.text)).toEqual([
        signed.args.to.join(", "),
        signed.args.cc.join(", "),
      ])
    }
  )

  it("sends no reply under a subject that reads as something else than it says", async () => {
    const w = await world(protonManifest(), [
      {
        uid: 7,
        raw: rawMessage({
          messageId: "<original@example.invalid>",
          // What it decodes to is an encoded word again.
          subject: `=?utf-8?B?${Buffer.from("=?utf-8?B?SW52b2ljZQ==?=").toString("base64")}?=`,
          body: "lorem ipsum",
          to: USER,
        }),
        flags: [],
      },
    ])
    const raw = w.fake.mailboxes.get("INBOX")?.messages[0]?.raw
    const id = w.propose(
      sample("email.forward", {
        messageId: "<original@example.invalid>",
        messageSha256: rawSha256(raw ?? Buffer.alloc(0)),
        to: ["guest@example.invalid"],
      })
    )
    approve(w, id)
    expect(await w.run(id)).toEqual({ ok: false, code: "not_as_written" })
    expect(w.fake.sent).toEqual([])
  })

  it("sends nothing when the owner signed another sending address", async () => {
    const w = await world()
    const id = w.propose({ ...hello, from: "other@example.invalid" })
    approve(w, id)
    expect(await w.run(id)).toEqual({ ok: false, code: "sender_changed" })
    expect(w.fake.smtpCommands).toEqual([])
  })

  it("sends once under the signed address, whatever its case", async () => {
    const w = await world()
    const id = w.propose({ ...hello, from: USER.toUpperCase() })
    approve(w, id)
    expect(await w.run(id)).toMatchObject({ ok: true })
    await w.run(id)
    expect(w.fake.sent).toHaveLength(1)
  })

  it("sends nothing for an entry with two addresses that was stored before the gate checked them", async () => {
    const w = await world()
    const id = w.propose(hello)
    const stored: Intent = {
      ...hello,
      args: {
        ...hello.args,
        to: ["guest@example.invalid\n\n,evil@example.invalid"],
      },
    }
    w.db
      .prepare("UPDATE intents SET payload_json=?, payload_hash=? WHERE id=?")
      .run(canonicalize(stored), payloadHash(stored), id)
    approve(w, id)
    expect(await w.run(id)).toEqual({ ok: false, code: "bad_recipient" })
    expect(w.fake.smtpCommands).toEqual([])
    expect(intentStatus(w.db, id)?.state).toBe("failed")
  })

  it.each([
    ["the connection breaks after the message", { afterData: "drop" }],
    [
      "Bridge refuses one of the recipients",
      { refuseRecipients: ["copy@example.invalid"] },
    ],
  ] as const)(
    "records an unknown outcome and never sends again when %s",
    async (_, smtp) => {
      const w = await world(protonManifest(), [], smtp)
      const id = w.propose(hello)
      approve(w, id)
      expect(await w.run(id)).toEqual({ ok: false, code: "outcome_unknown" })
      expect(await w.run(id)).toEqual({ ok: false, code: "outcome_unresolved" })
      expect(w.fake.sent).toHaveLength(1)
    }
  )

  it("keeps the approval of a send while Bridge is closed, and sends it once it is open again", async () => {
    const w = await world(protonManifest(), [])
    const id = w.propose(hello)
    approve(w, id)
    const { smtpPort } = w.fake
    await w.fake.close()
    expect(await w.run(id)).toEqual({
      ok: false,
      code: "connector_unavailable",
    })
    expect(intentStatus(w.db, id)?.state).toBe("approved")
    expect(
      w.db.prepare("SELECT COUNT(*) AS n FROM execution_attempts").get()
    ).toEqual({ n: 0 })
    fake = await startFakeBridge({
      username: USER,
      password: PASSWORD,
      smtpPort,
    })
    expect(await w.run(id)).toMatchObject({ ok: true })
    expect(fake.sent).toHaveLength(1)
  })

  it("does the same for a write that first reads the mailbox", async () => {
    const w = await world()
    const id = w.propose(
      sample("email.trash", { messageIds: ["<original@example.invalid>"] })
    )
    approve(w, id)
    await w.fake.close()
    expect(await w.run(id)).toEqual({
      ok: false,
      code: "connector_unavailable",
    })
  })

  it("is not told that nothing was sent when Bridge goes away after a first change", async () => {
    const gone = new BridgeNotOpenedError("handshake_failed", "gone")
    const stub = {
      identity: USER,
      send: () => Promise.resolve({ messageId: "<sent@example.invalid>" }),
      appendDraft: () => Promise.reject(gone),
      moveToTrash: () => Promise.reject(gone),
    } as unknown as ProtonBridge
    const request = async (intent: Intent): Promise<WriteRequest> => {
      const writer = BRIDGE_WRITERS.find(({ kind }) => kind === intent.kind)
      if (writer === undefined) throw new Error("no writer")
      const { method, url, body } = await writer.buildRequest(intent)
      return {
        method,
        url,
        body: canonicalize(body),
        connector: writer.connector,
        operation: "write",
        intentKind: intent.kind,
        idempotencyKey: "id",
      }
    }
    await expect(
      bridgeTransport(stub)(await request(sample("email.draft")))
    ).rejects.toBeInstanceOf(NothingSentError)
    // The invitation went out, and only what follows it failed.
    await expect(
      bridgeTransport(stub, {
        ownerAddress: USER,
        tracker: {
          get: () => undefined,
          has: () => false,
          set: () => {
            throw gone
          },
        },
      })(
        await request(
          sample("calendar.create", { guests: ["guest@example.invalid"] })
        )
      )
    ).rejects.toBe(gone)
  })

  it("records a failure when Bridge itself refuses the message", async () => {
    const w = await world(protonManifest(), [], { afterData: "refuse" })
    const id = w.propose(hello)
    approve(w, id)
    expect(await w.run(id)).toEqual({ ok: false, code: "upstream_error" })
    expect(w.fake.sent).toEqual([])
  })

  it("sends an approved draft and moves only that draft to Trash", async () => {
    const w = await world()
    const draft = rawMessage({
      messageId: "<draft-211@example.invalid>",
      subject: "Draft",
      body: "saved draft",
    })
    w.fake.mailboxes.get("Drafts")?.messages.push({
      uid: 4,
      raw: draft,
      flags: ["\\Draft"],
    })
    const id = w.propose(
      sample("email.send", {
        draftId: "<draft-211@example.invalid>",
        to: ["guest@example.invalid"],
        subject: "Approved subject",
        body: BODY_MARKER,
      })
    )
    approve(w, id)
    expect(await w.run(id)).toMatchObject({ ok: true })
    expect(w.fake.sent[0]?.data).toMatch(/^Subject: Approved subject$/m)
    expect(writes(w.fake)).toEqual(["UID MOVE 4 Trash"])
    expect(w.fake.mailboxes.get("Drafts")?.messages).toEqual([])
    expect(w.fake.mailboxes.get("Trash")?.messages[0]?.raw).toEqual(draft)
    expect(w.fake.imapCommands).not.toContain("EXPUNGE")
  })

  it.each(["<missing@example.invalid>", "proton:INBOX:1700000001:7"])(
    "does not send when draftId %s does not name a draft",
    async (draftId) => {
      const w = await world()
      const id = w.propose(sample("email.send", { draftId }))
      approve(w, id)
      expect(await w.run(id)).toEqual({ ok: false, code: "upstream_error" })
      expect(w.fake.smtpCommands).toEqual([])
      expect(writes(w.fake)).toEqual([])
    }
  )

  it("runs an approved reply-all to Reply-To, To and Cc minus the identity, in the thread", async () => {
    const w = await world()
    const id = w.propose(
      sample("email.reply", {
        messageId: "proton:INBOX:1700000001:7",
        messageSha256: rawSha256(original),
        replyAll: true,
        to: ["desk@example.invalid"],
        cc: ["owner@example.invalid", "carol@example.invalid"],
        body: BODY_MARKER,
      })
    )
    approve(w, id)
    expect(await w.run(id)).toMatchObject({ ok: true })
    expect(w.fake.sent).toHaveLength(1)
    const mail = w.fake.sent[0]
    expect(mail?.from).toBe(USER)
    expect(mail?.to).toEqual([
      "desk@example.invalid",
      "owner@example.invalid",
      "carol@example.invalid",
    ])
    expect(mail?.data).toMatch(/^Subject: Re: Plans$/m)
    expect(mail?.data).toMatch(/^In-Reply-To: <original@example\.invalid>$/m)
    expect(writes(w.fake)).toEqual([])
  })

  it("runs an approved forward with the original attached unparsed", async () => {
    const w = await world()
    const id = w.propose(
      sample("email.forward", {
        messageId: "<original@example.invalid>",
        messageSha256: rawSha256(original),
        to: ["colleague@example.invalid"],
        note: BODY_MARKER,
      })
    )
    approve(w, id)
    expect(await w.run(id)).toMatchObject({ ok: true })
    const mail = w.fake.sent[0]
    expect(mail?.from).toBe(USER)
    expect(mail?.to).toEqual(["colleague@example.invalid"])
    expect(mail?.data).toMatch(/^Subject: Fwd: Plans$/m)
    expect(mail?.data).toMatch(
      /^Content-Type: message\/rfc822; name=forwarded\.eml$/m
    )
    expect(mail?.data).toContain("Message-ID: <original@example.invalid>")
    expect(writes(w.fake)).toEqual([])
  })

  it("replies to the approved message, not a planted one with a copied Message-ID", async () => {
    const w = await world(protonManifest(), [
      { uid: 3, raw: planted, flags: [] },
      { uid: 7, raw: original, flags: [] },
    ])
    const id = w.propose(
      sample("email.reply", {
        messageId: "<original@example.invalid>",
        messageSha256: rawSha256(original),
        replyAll: false,
        to: ["desk@example.invalid"],
        body: BODY_MARKER,
      })
    )
    approve(w, id)
    expect(await w.run(id)).toMatchObject({ ok: true })
    expect(w.fake.sent.map((mail) => mail.to)).toEqual([
      ["desk@example.invalid"],
    ])
  })

  it("forwards the approved message, not a planted one with a copied Message-ID", async () => {
    const w = await world(protonManifest(), [
      { uid: 3, raw: planted, flags: [] },
      { uid: 7, raw: original, flags: [] },
    ])
    const id = w.propose(
      sample("email.forward", {
        messageId: "<original@example.invalid>",
        messageSha256: rawSha256(original),
        to: ["colleague@example.invalid"],
      })
    )
    approve(w, id)
    expect(await w.run(id)).toMatchObject({ ok: true })
    const data = w.fake.sent[0]?.data ?? ""
    expect(data).toContain("lorem ipsum")
    expect(data).not.toContain("planted-body-5e1c")
  })

  it("replies to a sender whose domain is in another alphabet", async () => {
    const raw = rawMessage({
      messageId: "<umlaut@example.invalid>",
      subject: "Plans",
      body: "lorem ipsum",
      replyTo: "info@müller.example",
      to: USER,
    })
    const w = await world(protonManifest(), [{ uid: 9, raw, flags: [] }])
    const id = w.propose(
      sample("email.reply", {
        messageId: "<umlaut@example.invalid>",
        messageSha256: rawSha256(raw),
        replyAll: false,
        to: ["info@xn--mller-kva.example"],
        body: BODY_MARKER,
      })
    )
    approve(w, id)
    expect(await w.run(id)).toMatchObject({ ok: true })
    expect(w.fake.sent[0]?.to).toEqual(["info@xn--mller-kva.example"])
  })

  it("sends no reply when only a planted message carries the id", async () => {
    const w = await world(protonManifest(), [
      { uid: 3, raw: planted, flags: [] },
    ])
    const id = w.propose(
      sample("email.reply", {
        messageId: "<original@example.invalid>",
        messageSha256: rawSha256(original),
        replyAll: false,
        to: ["desk@example.invalid"],
        body: BODY_MARKER,
      })
    )
    approve(w, id)
    expect(await w.run(id)).toEqual({ ok: false, code: "upstream_error" })
    expect(w.fake.smtpCommands).toEqual([])
  })

  it.each([
    [
      "a recipient the message does not name",
      ["mallory@example.invalid"],
      ["owner@example.invalid", "carol@example.invalid"],
    ],
    [
      "a missing Cc of a reply-all",
      ["desk@example.invalid"],
      ["owner@example.invalid"],
    ],
  ])(
    "sends no reply when the approved recipients differ: %s",
    async (_case, to, cc) => {
      const w = await world()
      const id = w.propose(
        sample("email.reply", {
          messageId: "<original@example.invalid>",
          messageSha256: rawSha256(original),
          replyAll: true,
          to,
          cc,
          body: BODY_MARKER,
        })
      )
      approve(w, id)
      expect(await w.run(id)).toEqual({ ok: false, code: "upstream_error" })
      expect(w.fake.smtpCommands).toEqual([])
    }
  )

  it("runs an approved trash as one UID MOVE to Trash and sends nothing", async () => {
    const w = await world()
    const id = w.propose(
      sample("email.trash", { messageIds: ["<original@example.invalid>"] })
    )
    approve(w, id)
    expect(await w.run(id)).toEqual({
      ok: true,
      upstreamRef: null,
      result: { moved: 1 },
    })
    expect(writes(w.fake)).toEqual(["UID MOVE 7 Trash"])
    expect(w.fake.mailboxes.get("INBOX")?.messages).toEqual([])
    expect(w.fake.mailboxes.get("Trash")?.messages.map((m) => m.raw)).toEqual([
      original,
    ])
    expect(w.fake.smtpCommands).toEqual([])
  })

  it("records each execution in the audit log, with no message content", async () => {
    const w = await world()
    const id = w.propose(sample("email.send", { body: BODY_MARKER }))
    approve(w, id)
    await w.run(id)
    const rows = auditRows(w.db).filter((row) => row.target === id)
    expect(rows.map((row) => row.action).slice(-2)).toEqual([
      "execute.started",
      "execute",
    ])
    expect(loggedText(w.db)).not.toContain(BODY_MARKER)
    expect(loggedText(w.db)).not.toContain(PASSWORD)
  })

  it("runs nothing for an approval-tier intent without a signed approval", async () => {
    const w = await world()
    const id = w.propose(sample("email.send"))
    w.db.prepare("UPDATE intents SET state='approved' WHERE id=?").run(id)
    expect(await w.run(id)).toEqual({ ok: false, code: "missing_approval" })
    expect(w.fake.imapCommands).toEqual([])
    expect(w.fake.smtpCommands).toEqual([])
  })

  it("runs nothing for a pending intent", async () => {
    const w = await world()
    const id = w.propose(sample("email.trash"))
    expect(await w.run(id)).toEqual({ ok: false, code: "invalid_state" })
    expect(w.fake.imapCommands).toEqual([])
  })

  it("runs nothing when the approved payload was changed after signing", async () => {
    const w = await world()
    const id = w.propose(
      sample("email.send", { to: ["guest@example.invalid"] })
    )
    approve(w, id)
    const changed = sample("email.send", { to: ["attacker@example.invalid"] })
    w.db
      .prepare("UPDATE intents SET payload_json=? WHERE id=?")
      .run(canonicalize(changed), id)
    expect(await w.run(id)).toEqual({ ok: false, code: "hash_mismatch" })
    expect(w.fake.imapCommands).toEqual([])
    expect(w.fake.smtpCommands).toEqual([])
  })

  it("runs nothing when the bound connector is not the password-auth Proton manifest", async () => {
    const w = await world({
      ...protonManifest(),
      auth: { type: "oauth2", scopes: ["write"] },
    })
    const id = w.propose(sample("email.draft"))
    expect(await w.run(id)).toEqual({
      ok: false,
      code: "connector_misconfigured",
    })
    expect(w.fake.imapCommands).toEqual([])
    expect(auditRows(w.db).at(-1)?.action).toBe(
      "execute.refused.connector_misconfigured"
    )
  })

  it("runs nothing when the Proton manifest declares HTTP egress", async () => {
    const proton = protonManifest()
    const w = await world({
      ...proton,
      egress: {
        hosts: [
          {
            host: "mail.example.invalid",
            methods: ["POST"],
            pathPrefixes: ["/v1"],
          },
        ],
      },
    })
    const id = w.propose(sample("email.draft"))
    expect(await w.run(id)).toEqual({
      ok: false,
      code: "connector_misconfigured",
    })
    expect(w.fake.imapCommands).toEqual([])
  })

  it("runs nothing when another connector is bound to the Bridge kinds", async () => {
    const w = await world(protonManifest("mail"))
    const id = w.propose(sample("email.draft"))
    expect(await w.run(id)).toEqual({
      ok: false,
      code: "unknown_writer",
    })
    expect(w.fake.imapCommands).toEqual([])
    expect(auditRows(w.db).at(-1)?.action).toBe(
      "execute.refused.unknown_writer"
    )
  })

  it("moves nothing when one of the messages to trash is not found", async () => {
    const w = await world()
    const id = w.propose(
      sample("email.trash", {
        messageIds: ["<original@example.invalid>", "<missing@example.invalid>"],
      })
    )
    approve(w, id)
    expect(await w.run(id)).toEqual({ ok: false, code: "upstream_error" })
    expect(writes(w.fake)).toEqual([])
    expect(w.fake.mailboxes.get("INBOX")?.messages).toHaveLength(1)
  })

  it("moves nothing when several messages have the approved Message-ID", async () => {
    const w = await world(undefined, [
      { uid: 6, raw: planted, flags: [] },
      { uid: 7, raw: original, flags: [] },
    ])
    const id = w.propose(
      sample("email.trash", { messageIds: ["<original@example.invalid>"] })
    )
    approve(w, id)
    expect(await w.run(id)).toEqual({ ok: false, code: "message_id_shared" })
    expect(writes(w.fake)).toEqual([])
    expect(w.fake.mailboxes.get("INBOX")?.messages).toHaveLength(2)
  })

  it("moves nothing when a fallback id names a UID the folder does not hold", async () => {
    const w = await world()
    const id = w.propose(
      sample("email.trash", { messageIds: ["proton:INBOX:1700000001:99"] })
    )
    approve(w, id)
    expect(await w.run(id)).toEqual({ ok: false, code: "upstream_error" })
    expect(writes(w.fake)).toEqual([])
  })

  it("sends nothing when the message replied to is not found", async () => {
    const w = await world()
    const id = w.propose(
      sample("email.reply", { messageId: "<missing@example.invalid>" })
    )
    approve(w, id)
    expect(await w.run(id)).toEqual({ ok: false, code: "upstream_error" })
    expect(w.fake.smtpCommands).toEqual([])
  })
})

describe("bridgeTransport", () => {
  const request = (overrides: Partial<WriteRequest>): WriteRequest => ({
    method: "POST",
    url: "bridge:smtp/send",
    body: canonicalize(sample("email.send")),
    connector: PROTON_CONNECTOR,
    operation: "send",
    intentKind: "email.send",
    idempotencyKey: "intent-1",
    ...overrides,
  })
  const unused = createProtonBridge({
    config: {
      host: "127.0.0.1",
      imapPort: 1,
      smtpPort: 1,
      tls: "none",
      username: USER,
      searchFolders: ["INBOX"],
    },
    vault: new InMemoryVault(),
  })

  it.each([
    ["another connector", { connector: "mail" }],
    ["another destination", { url: "bridge:imap/append-draft" }],
    ["another method", { method: "PUT" }],
    [
      "a kind that does not match the body",
      { intentKind: "email.reply" as const },
    ],
    [
      "a kind Bridge does not run",
      {
        body: canonicalize(sample("email.label")),
        intentKind: "email.label" as const,
      },
    ],
    [
      "a body that is not an intent",
      { body: canonicalize({ kind: "email.send" }) },
    ],
  ])("refuses %s before touching Bridge", async (_name, overrides) => {
    await expect(
      bridgeTransport(unused)(request(overrides))
    ).rejects.toMatchObject({
      code: "bridge_error",
    })
  })
})

describe("reply helpers", () => {
  const found = (fields: Partial<FoundMessage>): FoundMessage => ({
    folder: "INBOX",
    uid: 1,
    raw: Buffer.alloc(0),
    messageId: undefined,
    references: undefined,
    subject: undefined,
    from: [{ address: "sender@example.invalid" }],
    replyTo: [],
    to: [],
    cc: [],
    ...fields,
  })

  it("replies to From when there is no Reply-To", () => {
    expect(replyRecipients(found({}), false, USER)).toEqual({
      to: ["sender@example.invalid"],
      cc: [],
    })
  })

  it("replies to the others when the identity wrote the original", () => {
    const own = found({
      from: [{ address: "Assistant@Example.invalid" }],
      to: [{ address: "guest@example.invalid" }],
      cc: [{ address: "guest@example.invalid" }, { name: "No address" }],
    })
    expect(replyRecipients(own, true, USER)).toEqual({
      to: ["guest@example.invalid"],
      cc: [],
    })
    expect(replyRecipients(own, false, USER)).toEqual({ to: [], cc: [] })
  })

  it("compares recipients ignoring case, order and repeats", () => {
    expect(
      sameRecipients(
        ["A@example.invalid", "b@example.invalid"],
        ["b@example.invalid", "a@example.invalid", "a@example.invalid"]
      )
    ).toBe(true)
    expect(
      sameRecipients(["a@example.invalid"], ["a@example.invalid", "c@x.io"])
    ).toBe(false)
    expect(sameRecipients(["a@example.invalid"], ["c@example.invalid"])).toBe(
      false
    )
  })

  it("adds a prefix once", () => {
    expect(prefixed("Re", "Plans")).toBe("Re: Plans")
    expect(prefixed("Re", "RE: Plans")).toBe("RE: Plans")
    expect(prefixed("Fwd", "Fw: Plans")).toBe("Fw: Plans")
    expect(prefixed("Fwd", undefined)).toBe("Fwd:")
  })
})
