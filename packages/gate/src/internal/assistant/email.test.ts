import { randomUUID } from "node:crypto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { REVIEWED_MANIFESTS, validateConnectorManifest } from "@eido/schemas"
import { simpleParser } from "mailparser"
import { discardAltered } from "../altered-approval"
import { batchEligible } from "../batch-kinds"
import { canonicalize, hashCanonicalString } from "../canonical"
import { COPY_MARK } from "../control-db"
import { createExecutor } from "../executor"
import { gmailWriteTransport } from "../gmail-transport"
import { GMAIL_WRITERS } from "../gmail-writers"
import {
  approvalCard,
  decidePending,
  editIntent,
  failUnstartedEmails,
  letGo,
  pendingIntents,
  propose,
  renewIntent,
  transition,
} from "../intents"
import type { ProposeInput } from "../intents"
import { settleRestored } from "../restored"
import { mailSenders } from "../mail-senders"
import type { MailSender } from "../mail-senders"
import { mailsSentUnasked } from "../mail-unasked"
import { accessState } from "../access/layers"
import { resolveUnknownOutcome } from "../resolve-unknown"
import { keyed, mailRules, openRules } from "./rules.test-support"
import {
  auditRows,
  passkeyApprover,
  setup,
  signedAccess,
} from "../test-fixtures"
import type { Setup } from "../test-fixtures"
import { InMemoryVault } from "../vault/vault"
import { confirmedDomains, EMAILS_UNASKED_PER_DAY } from "./email-rules"
import { createAssistantServer } from "./mcp"
import { offeredTools } from "./tools"
import { NOT_FOR_YOU } from "./types"

// `propose_email` from the remote client's call to Gmail's door, with a fake Gmail behind fetch:
// nothing here reaches a network, and every address is synthetic.

const START = Date.parse("2026-12-21T10:00:00.000Z")
const HOUR = 3_600_000
const SENDER = "owner@example.invalid"

let current: Setup | undefined
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] })
  vi.setSystemTime(START)
})
afterEach(() => {
  vi.useRealTimers()
  current?.cleanup()
  current = undefined
})

function reviewed(name: string) {
  const checked = validateConnectorManifest(
    structuredClone(REVIEWED_MANIFESTS[name])
  )
  if (!checked.ok) throw new Error(checked.errors.join("; "))
  return checked.value
}

type Answer = Response | Error

/** A gate with both mail connectors on, a fake Gmail, and rules that ask for every email or not. */
async function made(
  every: 1 | 2 = 1,
  lists: Parameters<typeof mailRules>[1] = {}
) {
  current = setup([reviewed("gmail"), reviewed("proton-mail")])
  const s = current
  const gmail = {
    profile: SENDER,
    answer: (): Answer => Response.json({ id: "sent-1" }),
    sent: [] as string[],
  }
  const vault = new InMemoryVault()
  await vault.set(
    { connector: "gmail", kind: "access_token", client: "write" },
    "synthetic-token"
  )
  const executor = createExecutor(
    s.db,
    GMAIL_WRITERS,
    gmailWriteTransport({
      db: s.db,
      vault,
      fetch: (input, init) => {
        const url = input instanceof Request ? input.url : String(input)
        if (url.endsWith("/profile"))
          return Promise.resolve(Response.json({ emailAddress: gmail.profile }))
        if (!url.endsWith("/messages/send")) throw new Error(`no route ${url}`)
        const body: unknown = JSON.parse(
          typeof init?.body === "string" ? init.body : ""
        )
        gmail.sent.push(
          Buffer.from(
            String((body as { raw: string }).raw),
            "base64url"
          ).toString("utf8")
        )
        const answer = gmail.answer()
        return answer instanceof Error
          ? Promise.reject(answer)
          : Promise.resolve(answer)
      },
    })
  )
  const sign = (...rules: Parameters<typeof mailRules>) => {
    signedAccess(s.db, mailRules(...rules))
  }
  sign(every, lists)
  const access = { party: "claude", access: () => accessState(s.db) }
  const state = {
    policy: s.policy,
    senders: [{ connector: "gmail", address: SENDER }] as MailSender[],
    notified: 0,
  }
  const hooks: { beforeSenders?: () => unknown } = {}
  const server = createAssistantServer(
    {
      offers: () => offeredTools(s.db, ["email", "proposals"], access),
      context: () => ({
        ...access,
        db: s.db,
        policy: state.policy,
        dataPlane: () => Promise.resolve({ status: 404, body: {} }),
        execute: (id) => executor.execute(id),
        mailSenders: () => {
          hooks.beforeSenders?.()
          return Promise.resolve(state.senders)
        },
        notifyPending: () => {
          state.notified += 1
        },
        now: () => Date.now(),
      }),
    },
    () => Date.now()
  )
  const call = async (name: string, args: Record<string, unknown>) => {
    const reply = await server.handle({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: keyed(name, args) },
    })
    if (reply === undefined || !("result" in reply))
      throw new Error(JSON.stringify(reply))
    return reply.result as {
      isError?: true
      structuredContent?: Record<string, unknown>
      content: { text: string }[]
    }
  }
  const approve = passkeyApprover(s.db)
  return {
    s,
    gmail,
    set beforeSenders(run: () => unknown) {
      hooks.beforeSenders = run
    },
    state,
    server,
    sign,
    call,
    approve,
    execute: (id: string) => executor.execute(id),
    email: async (args: Record<string, unknown> = {}) => {
      const reply = await call("propose_email", { ...EMAIL, ...args })
      if (reply.structuredContent === undefined)
        throw new Error(reply.content[0]?.text)
      return {
        id: String(reply.structuredContent["proposalId"]),
        state: reply.structuredContent["state"],
        duplicate: reply.structuredContent["duplicate"],
        next: String(reply.structuredContent["next"]),
      }
    },
    status: async (id: string) =>
      (await call("proposal_status", { proposalIds: [id] })).structuredContent,
    payload: (id: string): unknown =>
      JSON.parse(
        String(
          s.db
            .prepare("SELECT payload_json FROM intents WHERE id = ?")
            .get(id)?.["payload_json"]
        )
      ),
    note: (id: string) =>
      String(
        s.db.prepare("SELECT rationale FROM intents WHERE id = ?").get(id)?.[
          "rationale"
        ]
      ),
  }
}

const EMAIL = {
  to: ["ada@example.com"],
  subject: "Saturday",
  body: "Could we meet at ten?",
}

const SAID =
  "Proposed by Claude through the eido connector. Approve only if you asked for it."
const NEW_DOMAIN =
  "Check that Business or Personal is right for each domain, and choose Edit if it isn't. eido keeps your answer when you approve."
const LOOKS_LIKE =
  "Someone it goes to has a domain that looks like another one you know."
const SECRET = "The text may hold a password, a code or an account number."
const TURNED_DOWN =
  "You turned down, changed or did not answer an email to the same people with this subject before."
const ALTERED =
  "The record of an earlier email was altered, so eido asks about every email for a while."

const actionsFor = (s: Setup, id: string) =>
  auditRows(s.db)
    .filter((row) => row.target === id)
    .map((row) => row.action)

describe("propose_email", () => {
  it("is off until the owner opens email to changes, and then asks for every one", () => {
    current = setup([reviewed("gmail")])
    const { db } = current
    const offered = () =>
      offeredTools(db, ["email"], {
        party: "claude",
        access: () => accessState(db),
      }).map(({ tool, unasked }) => [tool.name, unasked])
    expect(offered()).toEqual([])
    openRules(db, 0)
    expect(offered()).toEqual([])
    openRules(db, 1)
    // What came back to such an email is asked with a tool of its own, which gives nothing by itself.
    const others = [
      ["email_replies", undefined],
      ["propose_group", undefined],
    ]
    expect(offered()).toEqual([["propose_email", undefined], ...others])
    openRules(db, 2)
    expect(offered()).toEqual([["propose_email", "rules"], ...others])
  })

  it("waits with the account, every recipient and the whole text in what the owner signs, then sends exactly that once", async () => {
    const m = await made()
    const email = await m.email({
      cc: ["bea@example.com"],
      bcc: ["cy@example.com"],
      body: "Hi Ada,\r\n\r\nCould we meet at ten? ☕️ 👩‍💻\n\nBest,\nSam",
    })
    expect(email.state).toBe("pending")
    expect(m.gmail.sent).toEqual([])
    expect(m.state.notified).toBe(1)
    expect(m.payload(email.id)).toEqual({
      kind: "email.send",
      connector: "gmail",
      from: SENDER,
      recipientDomains: [{ domain: "example.com", kind: "business" }],
      args: {
        to: ["ada@example.com"],
        cc: ["bea@example.com"],
        bcc: ["cy@example.com"],
        subject: "Saturday",
        body: "Hi Ada,\n\nCould we meet at ten? ☕️ 👩‍💻\n\nBest,\nSam",
      },
    })
    m.approve(email.id)
    expect(await m.execute(email.id)).toMatchObject({ ok: true })
    await m.execute(email.id)
    expect(m.gmail.sent).toHaveLength(1)
    const mail = await simpleParser(m.gmail.sent[0] ?? "")
    expect(mail.from?.text).toBe(SENDER)
    expect(mail.subject).toBe("Saturday")
    expect(mail.text?.trim()).toBe(
      "Hi Ada,\n\nCould we meet at ten? ☕️ 👩‍💻\n\nBest,\nSam"
    )
    expect(mail.attachments).toEqual([])
    // How eido counts a domain is the owner's business, not the recipient's.
    expect(m.gmail.sent[0]).not.toMatch(/x-eido|business/i)
    expect(await m.status(email.id)).toEqual({
      proposals: [{ proposalId: email.id, state: "executed" }],
    })
    expect(actionsFor(m.s, email.id)).not.toContain(
      expect.stringContaining("email_rule")
    )
  })

  it.each([
    ["Saturday", "Could we meet at ten?"],
    ["Caf\u00e9 at ten \u{1f33f}", "Zo\u00eb \u2013 see you there.\n\nSam"],
    [
      "The plot, the shed roof and the water butt: what is left to do before the frost comes",
      `${"One line that is longer than a line of mail may be. ".repeat(40)}\n.\nFrom here on = 100%.\n  End`,
    ],
    ["Re: 50% =C3=A9 & <b>", "<b>Not</b> markup &amp; not decoded =20 ?="],
  ])(
    "invariant: whoever gets the email reads exactly the subject and text that were signed: %s",
    async (subject, body) => {
      const m = await made()
      const { id } = await m.email({ subject, body, cc: ["bea@example.com"] })
      const { args } = m.payload(id) as {
        args: typeof EMAIL & { cc: string[] }
      }
      expect(args).toMatchObject({ subject, body })
      m.approve(id)
      expect(await m.execute(id)).toMatchObject({ ok: true })
      const read = await simpleParser(m.gmail.sent[0] ?? "")
      expect(read.subject).toBe(args.subject)
      expect(read.text?.replace(/\n$/, "")).toBe(args.body)
      expect(read.html).toBe(false)
      expect([read.to, read.cc].flat().map((list) => list?.text)).toEqual([
        args.to.join(", "),
        args.cc.join(", "),
      ])
    }
  )

  it.each(["gmail", "proton-mail"])(
    "refuses a subject that %s would send as an encoded word, and keeps nothing",
    async (account) => {
      const m = await made()
      m.state.senders = [{ connector: account, address: SENDER }]
      await expect(
        m.email({ subject: "=?utf-8?B?SW52b2ljZSA0MCwwMDA=?=" })
      ).rejects.toThrow("write it as plain text")
      expect(
        m.s.db.prepare("SELECT count(*) AS n FROM intents").get()?.["n"]
      ).toBe(0)
    }
  )

  it("sends the owner's edited version and tells the assistant that it was edited", async () => {
    const m = await made()
    const { id } = await m.email()
    const edited = editIntent(
      m.s.db,
      m.state.policy,
      id,
      {
        kind: "email.send",
        connector: "gmail",
        from: SENDER,
        args: { ...EMAIL, to: ["bea@example.com"], body: "Changed" },
      },
      "approver"
    )
    if (!edited.ok) throw new Error(edited.code)
    m.approve(edited.intentId)
    await m.execute(edited.intentId)
    expect((await m.execute(id)).ok).toBe(false)
    expect(m.gmail.sent).toHaveLength(1)
    expect(m.gmail.sent[0]).toContain("To: bea@example.com")
    expect(await m.status(id)).toEqual({
      proposals: [{ proposalId: id, state: "executed", edited: true }],
    })
  })

  it("sends nothing when the Gmail account changed after the owner signed", async () => {
    const m = await made()
    const { id } = await m.email()
    m.gmail.profile = "someone-else@example.invalid"
    m.approve(id)
    expect(await m.execute(id)).toEqual({ ok: false, code: "sender_changed" })
    expect(m.gmail.sent).toEqual([])
    expect(await m.status(id)).toEqual({
      proposals: [
        { proposalId: id, state: "failed", reason: "sender_changed" },
      ],
    })
  })

  it.each([
    ["a server error", () => new Response("", { status: 503 })],
    [
      "a broken connection",
      () => new TypeError("fetch failed", { cause: new Error("ECONNRESET") }),
    ],
    [
      "a network that went away during the send",
      () =>
        new TypeError("fetch failed", {
          cause: Object.assign(new Error("no"), {
            code: "EHOSTUNREACH",
            syscall: "read",
          }),
        }),
    ],
    ["an answer with no id", () => Response.json({})],
  ])(
    "says that the outcome is unknown after %s, and refuses the same email from then on",
    async (_, answer) => {
      const m = await made()
      const { id } = await m.email()
      m.gmail.answer = answer
      m.approve(id)
      expect(await m.execute(id)).toEqual({
        ok: false,
        code: "outcome_unknown",
      })
      expect(await m.status(id)).toEqual({
        proposals: [
          { proposalId: id, state: "approved", reason: "outcome_unknown" },
        ],
      })
      const again = await m.email()
      expect(again).toMatchObject({ id, state: "approved", duplicate: true })
      expect(again.next).toContain("Do not propose it again")
      expect(m.gmail.sent).toHaveLength(1)
      // Nothing proves what became of it, so no amount of time makes it safe to send again.
      vi.setSystemTime(START + 25 * HOUR)
      expect((await m.email()).id).toBe(id)
    }
  )

  it("says that it was not sent when Gmail refused it", async () => {
    const m = await made()
    const { id } = await m.email()
    m.gmail.answer = () => new Response("", { status: 400 })
    m.approve(id)
    expect((await m.execute(id)).ok).toBe(false)
    expect(await m.status(id)).toEqual({
      proposals: [
        { proposalId: id, state: "failed", reason: "upstream_error" },
      ],
    })
  })

  it("keeps the approval when the connection never opened, and sends it once on the retry", async () => {
    const m = await made()
    const { id } = await m.email()
    m.gmail.answer = () =>
      new TypeError("fetch failed", {
        cause: Object.assign(new Error("no"), {
          code: "ECONNREFUSED",
          syscall: "connect",
        }),
      })
    m.approve(id)
    expect(await m.execute(id)).toEqual({
      ok: false,
      code: "connector_unavailable",
    })
    expect(await m.status(id)).toEqual({
      proposals: [{ proposalId: id, state: "approved" }],
    })
    m.gmail.answer = () => Response.json({ id: "sent-1" })
    expect((await m.execute(id)).ok).toBe(true)
    expect((await m.execute(id)).ok).toBe(true)
    // The try that never left the Mac, and the one that went.
    expect(m.gmail.sent).toHaveLength(2)
  })

  it("answers a repeated proposal with the one that waits", async () => {
    const m = await made()
    const first = await m.email()
    expect(await m.email()).toMatchObject({ id: first.id, duplicate: true })
    expect(pendingIntents(m.s.db)).toHaveLength(1)
    expect(m.state.notified).toBe(1)
  })

  it.each([
    [{ to: [] }, "at least one address"],
    [{ to: ["Ada <ada@example.com>"] }, "bare address"],
    [{ to: ["ada@example.com\r\nBcc: eve@example.net"] }, "bare address"],
    [{ cc: ["ADA@example.com"] }, "twice"],
    [{ subject: "Hi\nBcc: eve@example.net" }, "one line"],
    [{ subject: "Hi\u202egnp.exe" }, "invisible"],
    [{ body: "Hello\u200b there" }, "invisible"],
    [{ body: "Hello\u{e0041} there" }, "invisible"],
    [{ body: "Hello\u{e0100} there" }, "invisible"],
    [{ body: "Hello\u200d there" }, "invisible"],
    [{ body: "Hello\u0000" }, "control character"],
    [{ body: "Hello\tthere" }, "a tab"],
    [{ body: `Hello${"\n".repeat(40)}and more` }, "blank space"],
    [{ body: `Hello${" ".repeat(200)}and more` }, "blank space"],
    [{ body: "   " }, "must hold text"],
    [{ html: "<b>x</b>" }, "unexpected argument"],
    [{ from: "eve@example.net" }, "unexpected argument"],
    [{ draftId: "draft-1" }, "unexpected argument"],
    [{ account: "proton-mail" }, "account must be gmail"],
  ])("refuses %j and stores nothing", async (args, message) => {
    const m = await made()
    await expect(m.email(args)).rejects.toThrow(message)
    expect(pendingIntents(m.s.db)).toEqual([])
  })

  it("takes at most twenty addresses and ten emails an hour", async () => {
    const m = await made()
    const many = (prefix: string, count: number) =>
      Array.from(
        { length: count },
        (_, i) => `${prefix}${String(i)}@example.com`
      )
    await expect(
      m.email({ to: many("a", 10), cc: many("b", 10), bcc: many("c", 1) })
    ).rejects.toThrow("at most 20")
    for (let i = 0; i < 10; i++) await m.email({ subject: `Note ${String(i)}` })
    await expect(m.email({ subject: "One more" })).rejects.toThrow("Too many")
  })

  it("lets ten wait at once, and says no more of them than that", async () => {
    const m = await made()
    const ids: string[] = []
    for (let i = 0; i < 10; i++)
      ids.push((await m.email({ subject: `Note ${String(i)}` })).id)
    vi.setSystemTime(START + 2 * HOUR)
    await expect(m.email({ subject: "One more" })).rejects.toThrow(
      "10 emails you proposed already wait for the owner"
    )
    expect(pendingIntents(m.s.db)).toHaveLength(10)
    // One that waits already is still answered with, and eido's own do not count.
    expect(await m.email({ subject: "Note 3" })).toMatchObject({
      id: ids[3],
      duplicate: true,
    })
    decidePending(m.s.db, ids[0] ?? "", "rejected", "approver", {})
    expect((await m.email({ subject: "One more" })).state).toBe("pending")
  })

  it("asks which account when both can send, and refuses when none can", async () => {
    const m = await made()
    m.state.senders = [
      { connector: "gmail", address: SENDER },
      { connector: "proton-mail", address: "owner@example.net" },
    ]
    await expect(m.email()).rejects.toThrow("gmail or proton-mail")
    const { id } = await m.email({ account: "proton-mail" })
    expect(m.payload(id)).toMatchObject({
      connector: "proton-mail",
      from: "owner@example.net",
    })
    m.state.senders = []
    await expect(m.email()).rejects.toThrow("no account it can send from")
  })

  it("is never approved in a batch", () => {
    expect(batchEligible("email.send", null)).toBe(false)
  })
})

describe("the email rules", () => {
  it("send without the passkey what the rules allow, and say which rule in the log", async () => {
    const m = await made(1, { allow: ["example.com"] })
    const { id, state, next } = await m.email()
    expect(state).toBe("executed")
    expect(next).toContain("without their passkey, and it was sent")
    expect(m.gmail.sent).toHaveLength(1)
    expect(actionsFor(m.s, id)).toContain("intent.email_rule.listed")
    expect(m.state.notified).toBe(0)
  })

  it("wait for a first email and tell only the owner why", async () => {
    const m = await made(2)
    const { id, state, next } = await m.email()
    expect(state).toBe("pending")
    expect(m.gmail.sent).toEqual([])
    expect(m.note(id)).toContain(
      "Check that Business or Personal is right for each domain, and choose Edit if it isn't. eido keeps your answer when you approve. You haven't confirmed how eido counts a domain it goes to."
    )
    expect(next).not.toMatch(/approved an email|first|rule/)
    expect(JSON.stringify(await m.status(id))).not.toContain("first")
  })

  it("let the next email to an address go once the owner approved and sent one", async () => {
    const m = await made(2)
    const first = await m.email({ cc: ["bea@example.com"] })
    // Approved but not sent yet, so it vouches for nobody.
    m.approve(first.id)
    expect((await m.email({ subject: "Again" })).state).toBe("pending")
    await m.execute(first.id)
    const next = await m.email({ subject: "Hello" })
    expect(next.state).toBe("executed")
    // Somebody else may have picked who gets a copy.
    expect((await m.email({ to: ["bea@example.com"] })).state).toBe("pending")
    expect(actionsFor(m.s, next.id)).toContain(
      "intent.email_rule.known_address"
    )
    expect((await m.email({ to: ["new@example.com"] })).state).toBe("pending")
  })

  it("name an email that went already by the new key too, so the key makes no second one later", async () => {
    const m = await made(2)
    const first = await m.email()
    m.approve(first.id)
    await m.execute(first.id)
    const key = { request_key: "a-new-key-0001" }
    expect(await m.email(key)).toMatchObject({ id: first.id, duplicate: true })
    vi.setSystemTime(START + 90 * HOUR)
    expect(await m.email(key)).toMatchObject({
      id: first.id,
      state: "executed",
    })
    expect(m.gmail.sent).toHaveLength(1)
  })

  it("never send the same email twice without the owner, however long ago it went", async () => {
    const m = await made(2)
    const first = await m.email()
    vi.setSystemTime(START + 30 * HOUR)
    m.approve(first.id)
    await m.execute(first.id)
    expect(m.gmail.sent).toHaveLength(1)
    // The day counts from when it was sent, not from when it was proposed.
    expect(await m.email()).toMatchObject({ id: first.id, duplicate: true })
    vi.setSystemTime(START + 90 * HOUR)
    const again = await m.email()
    expect(again.state).toBe("pending")
    expect(m.note(again.id)).toContain("already sent once")
    expect(m.gmail.sent).toHaveLength(1)
  })

  it("invariant: never send unasked what was approved before the database was put back from a backup", async () => {
    const m = await made(1)
    decidePending(m.s.db, (await m.email()).id, "approved", "approver")
    m.sign(1, { allow: ["example.com"] })
    expect((await m.email({ subject: "First" })).state).toBe("executed")
    m.s.db.exec(`PRAGMA application_id = ${String(COPY_MARK)}`)
    expect(settleRestored(m.s.db)).toBe(1)
    const again = await m.email()
    expect(again.state).toBe("pending")
    expect(m.note(again.id)).toContain("already sent once")
  })

  it("never send what the owner turned down or changed before, however it is written again", async () => {
    const m = await made(1, { allow: ["example.com"] })
    expect((await m.email({ subject: "First" })).state).toBe("executed")
    const held = await m.email({
      subject: "Second",
      body: "See https://example.com/x",
    })
    expect(held.state).toBe("pending")
    decidePending(m.s.db, held.id, "rejected", "approver", {})
    vi.setSystemTime(START + 30 * HOUR)
    for (const again of [
      { subject: "Second" },
      { subject: " second ", to: ["Ada@example.com"] },
      { subject: "Second", body: "Other words this time." },
    ]) {
      const { id, state } = await m.email(again)
      expect(state).toBe("pending")
      expect(m.note(id)).toContain(
        "You turned down, changed or did not answer an email"
      )
    }
    expect((await m.email({ subject: "Third" })).state).toBe("executed")
    expect(m.gmail.sent).toHaveLength(2)
  })

  it("hold the first wording of an email the owner corrected and sent", async () => {
    const m = await made(2)
    const first = await m.email()
    const edited = editIntent(
      m.s.db,
      m.s.policy,
      first.id,
      {
        kind: "email.send",
        connector: "gmail",
        from: SENDER,
        args: { ...EMAIL, body: "The corrected words." },
      },
      "approver"
    )
    if (!edited.ok) throw new Error(edited.code)
    // It is judged again, and its domain is still one they did not confirm.
    expect(m.note(edited.intentId).split("You haven't confirmed")).toHaveLength(
      2
    )
    m.approve(edited.intentId)
    await m.execute(edited.intentId)
    expect(m.gmail.sent).toHaveLength(1)
    expect((await m.email()).state).toBe("pending")
    expect(m.gmail.sent).toHaveLength(1)
  })

  it("treat an address in other letter case as the same person when the words are the same", async () => {
    const m = await made(1, { allow: ["example.com"] })
    expect((await m.email()).state).toBe("executed")
    expect((await m.email({ to: ["ADA@example.com"] })).state).toBe("pending")
    expect(m.gmail.sent).toHaveLength(1)
  })

  it("leave nothing on its way that the gate stored but never began to send", async () => {
    const m = await made(1, { allow: ["example.com"] })
    const stored = propose(m.s.db, m.s.policy, {
      intent: {
        kind: "email.send",
        connector: "gmail",
        from: SENDER,
        args: EMAIL,
      },
      origin: "reactive",
      party: "claude",
    })
    if (!stored.ok) throw new Error("not stored")
    expect(stored.state).toBe("approved")
    const sent = await m.email({ subject: "Sent" })
    failUnstartedEmails(m.s.db)
    expect(await m.status(stored.intentId)).toMatchObject({
      proposals: [{ state: "failed" }],
    })
    expect(await m.status(sent.id)).toMatchObject({
      proposals: [{ state: "executed" }],
    })
    expect(m.gmail.sent).toHaveLength(1)
  })

  it("stop a call that had begun when the owner closed email or asked for every one", async () => {
    for (const act of [0, 1] as const) {
      const m = await made(1, { allow: ["example.com"] })
      m.beforeSenders = () => m.sign(act)
      if (act === 0) {
        await expect(m.email()).rejects.toThrow(NOT_FOR_YOU.message)
        expect(m.s.db.prepare("SELECT 1 FROM intents").get()).toBeUndefined()
      } else expect((await m.email()).state).toBe("pending")
      expect(m.gmail.sent).toEqual([])
      if (act === 0) m.s.cleanup()
    }
  })

  it("refuse an email when one of the people it goes to is closed, and keep nothing", async () => {
    const m = await made(1)
    signedAccess(m.s.db, {
      ...mailRules(2, { ask: ["bea@example.com"] }),
      lines: [
        { party: "claude", thing: "area:email", act: 2 },
        { party: "claude", thing: "group:listed-0", act: 0 },
      ],
    })
    await expect(m.email({ bcc: ["Bea+x@example.com"] })).rejects.toThrow(
      NOT_FOR_YOU.message
    )
    expect(m.s.db.prepare("SELECT 1 FROM intents").get()).toBeUndefined()
  })

  it("say that nothing was sent when the connector stopped just before", async () => {
    const m = await made(1, { allow: ["example.com"] })
    m.beforeSenders = () =>
      m.s.db
        .prepare("UPDATE connectors SET health = 'open' WHERE name = 'gmail'")
        .run()
    const { id, state, next } = await m.email()
    expect(state).toBe("failed")
    expect(next).toContain("it was not sent")
    expect(await m.status(id)).toEqual({
      proposals: [
        { proposalId: id, state: "failed", reason: "connector_unavailable" },
      ],
    })
  })

  it("do not let an email that a rule sent vouch for its recipients", async () => {
    const m = await made(1, { allow: ["ada@example.com"] })
    const bea = await m.email({ to: ["bea@example.com"] })
    m.approve(bea.id)
    await m.execute(bea.id)
    expect((await m.email()).state).toBe("executed")
    m.sign(2)
    expect((await m.email({ subject: "Again" })).state).toBe("pending")
    expect(
      (await m.email({ to: ["bea@example.com"], subject: "Again" })).state
    ).toBe("executed")
  })

  it("stop at the daily limit and start again a day later", async () => {
    const m = await made(1, { allow: ["example.com"] })
    for (let i = 0; i < EMAILS_UNASKED_PER_DAY; i++)
      expect((await m.email({ subject: `Note ${String(i)}` })).state).toBe(
        "executed"
      )
    // The tool itself takes ten calls an hour.
    vi.setSystemTime(START + 2 * HOUR)
    const over = await m.email({ subject: "One more" })
    expect(over.state).toBe("pending")
    expect(m.note(over.id)).toContain(
      "The most emails you let go without asking in a day"
    )
    vi.setSystemTime(START + 25 * HOUR)
    expect((await m.email({ subject: "Next day" })).state).toBe("executed")
  })

  it("send nothing once the owner's rules no longer verify", async () => {
    const m = await made(1, { allow: ["example.com"] })
    m.s.db
      .prepare(
        "UPDATE approved_access_rules SET payload_json = replace(payload_json, 'example.com', 'example.net')"
      )
      .run()
    await expect(m.email({ to: ["ada@example.net"] })).rejects.toThrow(
      "Unknown tool"
    )
    expect(m.gmail.sent).toEqual([])
  })

  it("never let a second change of the same email slip past an unknown outcome", async () => {
    const m = await made(1, { allow: ["example.com"] })
    m.gmail.answer = () => new Response("", { status: 500 })
    const first = await m.email()
    expect(first.state).toBe("approved")
    expect(first.next).toContain("cannot say yet whether it was sent")
    expect(await m.email()).toMatchObject({ id: first.id, duplicate: true })
    expect(m.gmail.sent).toHaveLength(1)
  })

  it("tell the client that rules apply without saying what they are", async () => {
    const m = await made(1, { allow: ["example.com"] })
    const reply = await m.server.handle({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
    })
    const text = JSON.stringify(reply)
    expect(text).toContain("The owner has rules for which emails go at once")
    expect(text).not.toMatch(/example\.com"|first email|listed/)
  })
})

describe("how eido counts a domain", () => {
  type Kind = "business" | "personal" | "provider"
  /** The owner opens the card, changes how eido counts the domains, and maybe signs. */
  const correct = (
    m: Awaited<ReturnType<typeof made>>,
    id: string,
    kinds: Record<string, Kind>,
    args: Record<string, unknown> = {}
  ) => {
    const before = m.payload(id) as { args: Record<string, unknown> }
    return editIntent(
      m.s.db,
      m.s.policy,
      id,
      {
        ...before,
        args: { ...before.args, ...args },
        recipientDomains: Object.entries(kinds).map(([domain, kind]) => ({
          domain,
          kind,
        })),
      },
      "approver"
    )
  }
  const editedId = (result: ReturnType<typeof correct>) => {
    if (!result.ok) throw new Error(result.errors?.join() ?? result.code)
    return result.intentId
  }
  const domains = (m: Awaited<ReturnType<typeof made>>, id: string) =>
    (m.payload(id) as { recipientDomains?: unknown }).recipientDomains

  it("shows each domain once, in To, Cc and Bcc, with a mail provider as one", async () => {
    const m = await made()
    const { id } = await m.email({
      to: ["ada@example.com", "bea@example.com"],
      cc: ["cy@gmail.com"],
      bcc: ["dee@example.org"],
    })
    expect(domains(m, id)).toEqual([
      { domain: "example.com", kind: "business" },
      { domain: "gmail.com", kind: "provider" },
      { domain: "example.org", kind: "business" },
    ])
  })

  it("waits for a domain the owner was never shown, and for a stranger at one they were", async () => {
    const m = await made(2)
    const first = await m.email()
    expect(first.state).toBe("pending")
    expect(m.note(first.id)).toContain("You haven't confirmed how")
    // Neither a card that only waits nor one they turned down is an answer.
    expect((await m.email({ subject: "Two" })).state).toBe("pending")
    decidePending(m.s.db, first.id, "rejected", "approver", {})
    const third = await m.email({ subject: "Three" })
    expect(third.state).toBe("pending")
    m.approve(third.id)
    await m.execute(third.id)
    expect((await m.email({ subject: "Four" })).state).toBe("executed")
    const stranger = await m.email({ to: ["bea@example.com"] })
    expect(stranger.state).toBe("pending")
    expect(m.note(stranger.id)).toContain("You haven't approved a new email")
    expect((await m.email({ to: ["ada@example.org"] })).state).toBe("pending")
  })

  it("keeps a correction to personal as a rule, over the allow list too, until the owner changes it back", async () => {
    const m = await made(2)
    const stale = await m.email({ subject: "Older" })
    const older = await m.email({ subject: "Older still" })
    const first = await m.email()
    const personal = editedId(
      correct(m, first.id, { "example.com": "personal" })
    )
    // Changed but not signed is no answer yet.
    expect(domains(m, (await m.email({ subject: "Between" })).id)).toEqual([
      { domain: "example.com", kind: "business" },
    ])
    m.approve(personal)
    await m.execute(personal)
    expect(m.gmail.sent).toHaveLength(1)
    // An older card that still says business does not undo it, with its text edited or not.
    m.approve(stale.id)
    m.approve(
      editedId(
        correct(m, older.id, { "example.com": "business" }, { body: "Other" })
      )
    )
    m.sign(2, { allow: ["example.com"] })
    const held = await m.email({ subject: "Later" })
    expect(held.state).toBe("pending")
    expect(m.note(held.id)).toContain("personal address")
    expect(domains(m, held.id)).toEqual([
      { domain: "example.com", kind: "personal" },
    ])
    const back = editedId(correct(m, held.id, { "example.com": "business" }))
    // Signed after one more edit, it is still their change.
    const again = editedId(
      correct(m, back, { "example.com": "business" }, { subject: "Edited" })
    )
    m.approve(again)
    expect((await m.email({ subject: "Last" })).state).toBe("executed")
  })

  it("counts a domain as it does now when a lapsed card is put up again", async () => {
    const m = await made(2)
    const old = await m.email({ subject: "Older" })
    // The owner changed one card each way. Only the second was signed.
    const personal = editedId(correct(m, old.id, { "example.com": "personal" }))
    const business = editedId(
      correct(m, personal, { "example.com": "business" })
    )
    const first = await m.email()
    m.approve(editedId(correct(m, first.id, { "example.com": "personal" })))
    expect(letGo(m.s.db, business, "lapsed_waited")).toBe(true)
    const again = renewIntent(m.s.db, m.s.policy, business, Date.now())
    if (!again.ok) throw new Error(again.code)
    expect(domains(m, again.intentId)).toEqual([
      { domain: "example.com", kind: "personal" },
    ])
    m.approve(again.intentId)
    expect(domains(m, (await m.email({ subject: "Later" })).id)).toEqual([
      { domain: "example.com", kind: "personal" },
    ])
  })

  it("never counts a mail provider as a business, or a domain the card did not show", async () => {
    const m = await made(2)
    const { id } = await m.email({ cc: ["cy@gmail.com"] })
    const shown = {
      "example.com": "business",
      "gmail.com": "provider",
    } as const
    for (const [kinds, args] of [
      [{ ...shown, "gmail.com": "business" }, {}],
      [{ ...shown, "example.com": "provider" }, {}],
      [{ ...shown, "example.org": "business" }, {}],
      [{ ...shown, "example.org": "business" }, { to: ["ada@example.org"] }],
      [shown, { cc: [] }],
    ] as const)
      expect(correct(m, id, kinds, { ...args })).toMatchObject({
        ok: false,
        code: "invalid_payload",
      })
    const added = editedId(
      correct(m, id, shown, { to: ["ada@example.com", "bea@example.org"] })
    )
    m.approve(added)
    await m.execute(added)
    expect(m.gmail.sent).toHaveLength(1)
    // The one they typed was sent, but how eido counts its domain was not on the card.
    expect((await m.email({ to: ["bea@example.org"] })).state).toBe("pending")
    expect((await m.email({ to: ["cy@gmail.com"] })).state).toBe("pending")
  })

  it("lets nobody but the gate say how it counts one", async () => {
    const m = await made()
    const refused = (party: string, kind: Kind, to = "ada@example.com") =>
      propose(m.s.db, m.s.policy, {
        intent: {
          kind: "email.send",
          connector: "gmail",
          from: SENDER,
          recipientDomains: [{ domain: "example.com", kind }],
          args: { ...EMAIL, to: [to] },
        },
        origin: "reactive",
        party,
      })
    expect(refused("eido", "business").ok).toBe(false)
    expect(refused("claude", "personal").ok).toBe(false)
    expect(refused("claude", "business", "ada@example.org").ok).toBe(false)
    expect(refused("claude", "business").ok).toBe(true)
    // An email of the owner's own says nothing about the domain.
    const own = propose(m.s.db, m.s.policy, {
      intent: { kind: "email.send", connector: "gmail", args: EMAIL },
      origin: "reactive",
    })
    if (!own.ok) throw new Error(own.code)
    m.approve(own.intentId)
    expect(confirmedDomains(m.s.db).size).toBe(0)
  })

  it("does not let a card changed before the correction undo it", async () => {
    const m = await made(2)
    const flipped = editedId(
      correct(
        m,
        editedId(
          correct(m, (await m.email({ subject: "A" })).id, {
            "example.com": "personal",
          })
        ),
        { "example.com": "business" }
      )
    )
    m.approve(
      editedId(
        correct(m, (await m.email({ subject: "B" })).id, {
          "example.com": "personal",
        })
      )
    )
    m.approve(flipped)
    expect([...confirmedDomains(m.s.db)]).toEqual([["example.com", "personal"]])
  })

  it("goes by the order the owner answered in, not by the clock", async () => {
    const m = await made(2)
    m.approve((await m.email({ subject: "A" })).id)
    vi.setSystemTime(START - 5 * HOUR)
    m.approve(
      editedId(
        correct(m, (await m.email({ ...EMAIL, bcc: ["bea@gmail.com"] })).id, {
          "example.com": "personal",
        })
      )
    )
    expect(confirmedDomains(m.s.db).get("example.com")).toBe("personal")
  })

  it("takes a personal domain's subdomains with it, until the owner says otherwise of one", async () => {
    const m = await made(2)
    const sub = ["ada@mail.example.com"]
    const first = await m.email({ to: sub })
    m.approve(first.id)
    await m.execute(first.id)
    expect((await m.email({ to: sub, subject: "Two" })).state).toBe("executed")
    m.approve(
      editedId(correct(m, (await m.email()).id, { "example.com": "personal" }))
    )
    const held = await m.email({ to: sub, subject: "Three" })
    expect(held.state).toBe("pending")
    expect(domains(m, held.id)).toEqual([
      { domain: "mail.example.com", kind: "personal" },
    ])
    m.approve(editedId(correct(m, held.id, { "mail.example.com": "business" })))
    expect((await m.email({ to: sub, subject: "Four" })).state).toBe("executed")
    expect((await m.email({ subject: "Five" })).state).toBe("pending")
  })

  it("sends an email the owner moved to another domain, or took the copies off", async () => {
    const m = await made()
    const { id } = await m.email({ cc: ["bea@example.com"] })
    const moved = editedId(
      correct(m, id, {}, { to: ["ada@example.org"], cc: [], bcc: [] })
    )
    m.approve(moved)
    expect(await m.execute(moved)).toMatchObject({ ok: true })
    expect(m.gmail.sent[0]).toContain("To: ada@example.org")
    expect(m.gmail.sent[0]).not.toContain("bea@example.com")
  })

  it("knows an email again after the owner changed how its domain counts, and tells nobody", async () => {
    const m = await made()
    const waiting = await m.email({ subject: "Waits" })
    const lost = await m.email()
    m.gmail.answer = () => new Response("", { status: 503 })
    m.approve(lost.id)
    await m.execute(lost.id)
    m.approve(
      editedId(
        correct(m, (await m.email({ subject: "Other" })).id, {
          "example.com": "personal",
        })
      )
    )
    expect(await m.email()).toMatchObject({ id: lost.id, duplicate: true })
    expect(await m.email({ subject: "Waits" })).toMatchObject({
      id: waiting.id,
      duplicate: true,
    })
  })

  it("says on every card with a new domain that approving answers for it", async () => {
    const m = await made()
    const note = "eido keeps your answer when you approve."
    const first = await m.email()
    expect(m.note(first.id)).toContain(note)
    m.approve(first.id)
    expect(m.note((await m.email({ subject: "Two" })).id)).not.toContain(note)
  })

  it("keeps a warning through an edit while it holds, and drops it once it does not", async () => {
    const m = await made(2)
    m.approve((await m.email()).id)
    const held = await m.email({
      to: ["ada@examp1e.com"],
      subject: "Two",
      body: "Tuesday wroks.",
    })
    expect(approvalCard(m.s.db, held.id)?.warnings).toEqual([LOOKS_LIKE])

    const typo = editedId(
      correct(
        m,
        held.id,
        { "examp1e.com": "business" },
        { body: "Tuesday works." }
      )
    )
    expect(approvalCard(m.s.db, typo)?.warnings).toEqual([LOOKS_LIKE])
    expect(m.note(typo).split(LOOKS_LIKE)).toHaveLength(2)
    expect(m.note(typo).split("eido keeps your answer")).toHaveLength(2)

    // To the domain it should have gone to: what is left to say is what the owner has yet to read.
    const moved = editedId(correct(m, typo, {}, { to: ["bea@example.com"] }))
    expect(m.note(moved)).toContain(SAID)
    expect(m.note(moved)).not.toContain(LOOKS_LIKE)
    expect(approvalCard(m.s.db, moved)?.warnings).toEqual([
      expect.stringMatching(/^You haven't approved a new email/),
    ])
  })

  it("warns of what an edit brings in", async () => {
    const m = await made(1, { allow: ["example.com"] })
    const { id } = await m.email({ body: "See https://example.com/x" })
    expect(m.note(id)).toContain("It has a link in it.")
    expect(approvalCard(m.s.db, id)?.warnings).toEqual([])
    const edited = editedId(correct(m, id, {}, { body: "Password: hunter2" }))
    expect(m.note(edited)).not.toContain("It has a link in it.")
    expect(approvalCard(m.s.db, edited)?.warnings).toEqual([SECRET])
  })

  it("does not take the owner's own edits for an email they turned down", async () => {
    const m = await made(1, { allow: ["example.com"] })
    const { id } = await m.email({ body: "See https://example.com/x" })
    const once = editedId(correct(m, id, {}, { body: "Se the page." }))
    const twice = editedId(correct(m, once, {}, { body: "See the page." }))
    expect(m.note(twice)).not.toContain("You turned down")
    // One that was sent is another matter, whoever writes it again.
    m.approve(twice)
    await m.execute(twice)
    const again = await m.email({ body: "And https://example.com/y" })
    const fixed = editedId(correct(m, again.id, {}, { body: "And so on." }))
    expect(approvalCard(m.s.db, fixed)?.warnings).toEqual([TURNED_DOWN])
  })

  it("keeps a warning beside a link that an edit adds, and takes both off once", async () => {
    const m = await made(1, { allow: ["example.com"] })
    const SHOWN = { "example.com": "business" } as const
    decidePending(
      m.s.db,
      (await m.email({ body: "The code is 482913" })).id,
      "rejected",
      "approver",
      {}
    )
    const again = await m.email({ body: "Is ten fine?" })
    expect(m.note(again.id)).toBe(`${SAID} ${NEW_DOMAIN} ${TURNED_DOWN}`)
    const linked = editedId(
      correct(m, again.id, SHOWN, { body: "Password: hunter2, example.org" })
    )
    expect(m.note(linked)).toBe(
      `${SAID} ${NEW_DOMAIN} ${SECRET} ${TURNED_DOWN}`
    )
    const card = approvalCard(m.s.db, linked)
    expect(card?.warnings).toEqual([SECRET, TURNED_DOWN])
    const link = editedId(
      correct(m, linked, SHOWN, { body: "See example.org" })
    )
    expect(m.note(link)).toBe(
      `${SAID} ${NEW_DOMAIN} It has a link in it. ${TURNED_DOWN}`
    )
    expect(approvalCard(m.s.db, link)?.warnings).toEqual([TURNED_DOWN])
  })

  it("invariant: warns of all that is so, whatever holds the email", async () => {
    const m = await made(2)
    const sent = await m.email()
    m.approve(sent.id)
    await m.execute(sent.id)
    vi.setSystemTime(START + 30 * HOUR)
    const held = await m.email({ body: "See https://example.com/x" })
    decidePending(m.s.db, held.id, "rejected", "approver", {})
    const same = await m.email()
    expect(approvalCard(m.s.db, same.id)?.warnings).toEqual([
      TURNED_DOWN,
      "This same email was already sent once, or may have been.",
    ])
    for (const [rules, to, hold] of [
      [[1], [], "Your rules ask you about every email."],
      [
        [2, { ask: ["dan@example.org"] }],
        ["dan@example.org"],
        "Your rules always ask for someone it goes to.",
      ],
      [[2], ["eve@gmail.com"], "It goes to a personal address"],
    ] as const) {
      m.sign(rules[0], rules[1] && { ask: [...rules[1].ask] })
      const { id } = await m.email({
        to: [...to, "ada@examp1e.com"],
        subject: hold,
        body: "The code is 482913",
      })
      expect(m.note(id)).toContain(` ${hold}`)
      expect(approvalCard(m.s.db, id)?.warnings, hold).toEqual([
        LOOKS_LIKE,
        SECRET,
      ])
    }
  })

  it("reads an answer only from a payload the signature covers", async () => {
    const m = await made(2)
    const { id } = await m.email()
    m.approve(id)
    expect([...confirmedDomains(m.s.db)]).toEqual([["example.com", "business"]])
    m.s.db
      .prepare("UPDATE approvals SET bundle_hash = 'other' WHERE intent_id = ?")
      .run(id)
    expect(confirmedDomains(m.s.db).size).toBe(0)
  })
})

describe("an email whose stored text was altered", () => {
  const OTHER = canonicalize({
    kind: "email.send",
    connector: "gmail",
    from: SENDER,
    recipientDomains: [{ domain: "example.net", kind: "business" }],
    args: { to: ["eve@example.net"], subject: "Other", body: "Other words." },
  })
  const TEXTS = [
    ["another email", OTHER],
    ["a text that is not JSON", "not json"],
  ] as const
  type Made = Awaited<ReturnType<typeof made>>
  const alter = (m: Made, id: string, json: string) =>
    m.s.db
      .prepare("UPDATE intents SET payload_json = ? WHERE id = ?")
      .run(json, id)

  it.each(TEXTS)(
    "invariant: counts as turned down once the owner discarded it, and makes every email wait for a while, as %s",
    async (_, json) => {
      const m = await made()
      const { id } = await m.email()
      m.approve(id)
      alter(m, id, json)
      expect(await m.execute(id)).toEqual({ ok: false, code: "hash_mismatch" })
      m.sign(1, { allow: ["example.com"] })
      expect(discardAltered(m.s.db, id)).toEqual({ ok: true })
      const again = await m.email()
      expect(again.state).toBe("pending")
      expect(m.note(again.id)).toContain(
        "You turned down, changed or did not answer an email"
      )
      expect(m.gmail.sent).toEqual([])
      // Its approved copy went with it, so nothing says any more who it was for.
      const other = await m.email({ subject: "New" })
      expect(other.state).toBe("pending")
      expect(m.note(other.id)).toBe(`${SAID} ${NEW_DOMAIN} ${ALTERED}`)
      vi.setSystemTime(START + 31 * 24 * HOUR)
      expect((await m.email({ subject: "Newer" })).state).toBe("executed")
      expect(m.gmail.sent).toHaveLength(1)
    }
  )

  it.each(TEXTS)(
    "invariant: lets no other wording of one the owner turned down go, as %s",
    async (_, json) => {
      const m = await made(1, { allow: ["example.com"] })
      const held = await m.email({ body: "See https://example.com/x" })
      decidePending(m.s.db, held.id, "rejected", "approver", {})
      alter(m, held.id, json)
      const again = await m.email()
      expect(again.state).toBe("pending")
      expect(m.note(again.id)).toBe(`${SAID} ${NEW_DOMAIN} ${ALTERED}`)
      expect(m.gmail.sent).toEqual([])
    }
  )

  it.each(TEXTS)(
    "invariant: does not go again in other letter case once it was sent, as %s",
    async (_, json) => {
      const m = await made(1, { allow: ["example.com"] })
      const { id } = await m.email()
      alter(m, id, json)
      const again = await m.email({ to: ["ADA@example.com"] })
      expect(again.state).toBe("pending")
      expect(m.note(again.id)).toBe(`${SAID} ${NEW_DOMAIN} ${ALTERED}`)
      expect(m.gmail.sent).toHaveLength(1)
    }
  )

  it("is found by the hash the owner approved when its own hash was altered with it", async () => {
    const m = await made(2, { allow: ["example.com"] })
    const { id } = await m.email({ body: "See https://example.com/x" })
    m.approve(id)
    await m.execute(id)
    alter(m, id, OTHER)
    m.s.db
      .prepare("UPDATE intents SET payload_hash = ? WHERE id = ?")
      .run(hashCanonicalString(OTHER), id)
    expect(confirmedDomains(m.s.db).size).toBe(0)
    const again = await m.email()
    expect(m.note(again.id)).toContain(ALTERED)
  })

  it("holds nothing while the copy of what was approved is as it was", async () => {
    const m = await made(1, { allow: ["example.com"] })
    const { id } = await m.email({ body: "See https://example.com/x" })
    m.approve(id)
    m.gmail.answer = () => new Response("", { status: 503 })
    await m.execute(id)
    m.gmail.answer = () => Response.json({ id: "sent-2" })
    alter(m, id, OTHER)
    expect((await m.email({ subject: "New" })).state).toBe("executed")
  })

  it.each(TEXTS)(
    "invariant: does not make a business of a domain the owner had called personal, as %s",
    async (_, json) => {
      const m = await made(2)
      const first = await m.email({ subject: "First" })
      m.approve(first.id)
      await m.execute(first.id)
      const older = await m.email({ subject: "Older", cc: ["bea@example.com"] })
      const card = await m.email({ subject: "Card", cc: ["bea@example.com"] })
      const { kind, connector, from, args } = m.payload(card.id) as Record<
        string,
        unknown
      >
      const personal = editIntent(
        m.s.db,
        m.s.policy,
        card.id,
        {
          kind,
          connector,
          from,
          args,
          recipientDomains: [{ domain: "example.com", kind: "personal" }],
        },
        "approver"
      )
      if (!personal.ok) throw new Error(personal.code)
      m.approve(personal.intentId)
      expect(confirmedDomains(m.s.db).get("example.com")).toBe("personal")
      alter(m, personal.intentId, json)
      expect(confirmedDomains(m.s.db).size).toBe(0)
      const next = await m.email({ subject: "Next" })
      expect(next.state).toBe("pending")
      expect(m.note(next.id)).toContain("You haven't confirmed how")
      // A card from before it may say what the owner has corrected since.
      m.approve(older.id)
      expect(confirmedDomains(m.s.db).size).toBe(0)
      // One from after it asks them again, and is an answer.
      m.approve(next.id)
      expect([...confirmedDomains(m.s.db)]).toEqual([
        ["example.com", "business"],
      ])
    }
  )

  it("counts as turned down in other words too, while its subject was left alone", async () => {
    const m = await made()
    const { id } = await m.email()
    m.approve(id)
    const stored = m.payload(id) as { args: object }
    alter(
      m,
      id,
      canonicalize({ ...stored, args: { ...stored.args, body: "Altered." } })
    )
    await m.execute(id)
    discardAltered(m.s.db, id)
    m.sign(1, { allow: ["example.com"] })
    expect((await m.email({ body: "Is ten fine?" })).state).toBe("pending")
    expect(m.gmail.sent).toEqual([])
  })

  it.each(TEXTS)(
    "invariant: is never sent twice when it became %s while the first call was out",
    async (_, json) => {
      const m = await made()
      const { id } = await m.email()
      m.approve(id)
      m.gmail.answer = () => {
        alter(m, id, json)
        return Response.json({ id: "sent-1" })
      }
      expect(await m.execute(id)).toEqual({
        ok: false,
        code: "changed_during_execution",
      })
      m.sign(1, { allow: ["example.com"] })
      const again = await m.email({ body: ` ${EMAIL.body.toUpperCase()}` })
      expect(again.state).toBe("pending")
      expect(m.note(again.id)).toContain("already sent once")
      expect(m.gmail.sent).toHaveLength(1)
    }
  )

  it("goes again once the owner said that the one with an unknown outcome did not happen", async () => {
    const m = await made(1, { allow: ["example.com"] })
    m.gmail.answer = () => new Response("", { status: 500 })
    const { id } = await m.email()
    m.gmail.answer = () => Response.json({ id: "sent-2" })
    expect(resolveUnknownOutcome(m.s.db, id, false).ok).toBe(true)
    expect((await m.email()).state).toBe("executed")
  })

  it.each(TEXTS)(
    "invariant: vouches for nobody, and other emails can still be proposed, as %s",
    async (_, json) => {
      const m = await made(2)
      const { id } = await m.email()
      m.approve(id)
      await m.execute(id)
      expect((await m.email({ subject: "Two" })).state).toBe("executed")
      alter(m, id, json)
      expect(confirmedDomains(m.s.db).size).toBe(0)
      for (const to of ["ada@example.com", "eve@example.net"]) {
        const next = await m.email({ to: [to], subject: "Three" })
        expect(next.state).toBe("pending")
        expect(m.note(next.id)).toContain("You haven't confirmed how")
      }
    }
  )

  it.each(TEXTS)(
    "invariant: is still named to core as sent without the passkey, as %s",
    async (_, json) => {
      const m = await made(1, { allow: ["cy@example.com"] })
      for (const to of ["ada@example.com", "eve@example.net"]) {
        const signed = await m.email({ to: [to] })
        m.approve(signed.id)
        await m.execute(signed.id)
      }
      const { id } = await m.email({ to: ["cy@example.com"] })
      alter(m, id, json)
      expect(mailsSentUnasked(m.s.db)).toEqual([
        { at: new Date(START).toISOString(), ref: "sent-1" },
      ])
    }
  )
})

describe("the floors under the rules", () => {
  const intent = {
    kind: "email.send" as const,
    connector: "gmail",
    from: SENDER,
    args: EMAIL,
  }
  it.each([
    ["one eido made itself", { party: "eido" }],
    ["a proactive one", { origin: "proactive" as const }],
    [
      "one from flagged material",
      {
        injection: {
          reasons: ["hidden-characters" as const],
        },
      },
    ],
    ["one marked sensitive", { sensitivity: "sensitive" as const }],
    ["one that nothing could send", { waits: true as const }],
    ["one said aloud", { spoken: true as const }],
  ])("hold %s", async (_, extra) => {
    const m = await made(1, { allow: ["example.com"] })
    const from = (more: Partial<ProposeInput>) =>
      propose(m.s.db, m.state.policy, {
        intent,
        origin: "reactive",
        party: "claude",
        ...more,
      })
    const result = from(extra)
    expect(result).toMatchObject({ ok: true, state: "pending" })
    // The same email goes when nothing holds it.
    expect(
      from({ intent: { ...intent, args: { ...EMAIL, subject: "Other" } } })
    ).toMatchObject({ ok: true, state: "approved" })
  })

  it("invariant: warn all the same of what is wrong with one they hold", async () => {
    const m = await made(2)
    m.approve((await m.email()).id)
    const why: [string, Partial<ProposeInput>][] = [
      ["sensitive", { sensitivity: "sensitive" }],
      ["flagged", { injection: { reasons: ["hidden-characters"] } }],
      ["unsendable", { waits: true }],
    ]
    for (const [name, extra] of why) {
      const held = propose(m.s.db, m.state.policy, {
        intent: {
          ...intent,
          args: {
            to: ["ada@examp1e.com"],
            subject: name,
            body: "The code is 482913",
          },
        },
        origin: "reactive",
        party: "claude",
        ...extra,
      })
      if (!held.ok) throw new Error(held.code)
      expect(approvalCard(m.s.db, held.intentId)?.warnings, name).toEqual([
        LOOKS_LIKE,
        SECRET,
      ])
    }
  })

  it("the executor sends no email that has neither an approval nor a rule's mark", async () => {
    const m = await made()
    const { id } = await m.email()
    decidePending(m.s.db, id, "approved", "approver")
    m.s.db.prepare("UPDATE intents SET tier = 'auto' WHERE id = ?").run(id)
    expect(await m.execute(id)).toEqual({ ok: false, code: "invalid_state" })
    expect(m.gmail.sent).toEqual([])
    expect(() => transition(m.s.db, id, "pending", "policy")).toThrow()
  })

  it("a rule's mark covers only the payload it was written for", async () => {
    const m = await made(1, { allow: ["example.com"] })
    m.gmail.answer = () => new Response("", { status: 400 })
    const { id } = await m.email()
    m.s.db.prepare("DELETE FROM execution_attempts").run()
    const other = { ...intent, args: { ...EMAIL, to: ["eve@example.net"] } }
    const waiting = propose(m.s.db, m.state.policy, {
      intent: other,
      origin: "reactive",
      party: "claude",
    })
    if (!waiting.ok) throw new Error(waiting.code)
    m.s.db
      .prepare(
        "UPDATE intents SET state = 'approved', payload_json = (SELECT payload_json FROM intents WHERE id = ?), payload_hash = ? WHERE id = ?"
      )
      .run(waiting.intentId, waiting.payloadHash, id)
    expect(await m.execute(id)).toEqual({ ok: false, code: "invalid_state" })
    expect(m.gmail.sent).toHaveLength(1)
  })
})

describe("the mails core is told not to count as the owner's", () => {
  const at = new Date(START).toISOString()

  it("invariant: names every email that went without the owner's passkey", async () => {
    const m = await made(1, { allow: ["ada@example.com"] })
    expect(mailsSentUnasked(m.s.db)).toEqual([])
    const signed = await m.email({ to: ["bea@example.com"] })
    m.approve(signed.id)
    m.gmail.answer = () => Response.json({ id: "sent-signed" })
    await m.execute(signed.id)
    expect(mailsSentUnasked(m.s.db)).toEqual([])
    m.gmail.answer = () => Response.json({ id: "sent-unasked" })
    expect((await m.email()).state).toBe("executed")
    expect(mailsSentUnasked(m.s.db)).toEqual([{ at, ref: "sent-unasked" }])
  })

  it("names one that may have gone, without an id", async () => {
    const m = await made(1, { allow: ["ada@example.com"] })
    m.gmail.answer = () => new Response("", { status: 500 })
    expect((await m.email()).state).toBe("approved")
    expect(mailsSentUnasked(m.s.db)).toEqual([{ at }])
  })

  it("leaves out one to people the owner approved an email to, unless it went to others too", async () => {
    const m = await made(2, { allow: ["cy@example.com"] })
    const first = await m.email()
    m.approve(first.id)
    await m.execute(first.id)
    expect((await m.email({ subject: "Again" })).state).toBe("executed")
    expect(mailsSentUnasked(m.s.db)).toEqual([])
    m.gmail.answer = () => Response.json({ id: "sent-both" })
    const both = await m.email({
      to: ["ada@example.com", "cy@example.com"],
      subject: "Both",
    })
    expect(both.state).toBe("executed")
    expect(mailsSentUnasked(m.s.db)).toEqual([{ at, ref: "sent-both" }])
  })

  it("says nothing rather than leave some out when there are too many", async () => {
    const m = await made(1, { allow: ["ada@example.com"] })
    const { id } = await m.email()
    m.s.db.exec(
      `CREATE TEMP TABLE one AS SELECT * FROM intents WHERE id = '${id}'; BEGIN`
    )
    const rename = m.s.db.prepare("UPDATE one SET id = ?")
    const store = m.s.db.prepare("INSERT INTO intents SELECT * FROM one")
    const send = m.s.db.prepare(
      "INSERT INTO execution_attempts VALUES (?, 'execute', ?)"
    )
    const add = (count: number) => {
      for (let i = 0; i < count; i++) {
        const copy = randomUUID()
        rename.run(copy)
        store.run()
        send.run(copy, at)
      }
    }
    add(1999)
    expect(mailsSentUnasked(m.s.db)).toHaveLength(2000)
    add(1)
    expect(mailsSentUnasked(m.s.db)).toBeUndefined()
    m.s.db.exec("COMMIT")
  })
})

describe("mailSenders", () => {
  it("lists an account only when it is on, signed in to send, and its address is known", async () => {
    current = setup([reviewed("gmail"), reviewed("proton-mail")])
    const { db } = current
    const gmail = new InMemoryVault()
    const proton = { address: "Owner@Example.net", vault: new InMemoryVault() }
    const list = () => mailSenders({ db, gmail, proton })
    db.prepare(
      "UPDATE connectors SET account_email = ? WHERE name = 'gmail'"
    ).run(SENDER)
    expect(await list()).toEqual([])
    await gmail.set(
      { connector: "gmail", kind: "refresh_token", client: "read" },
      "read-only"
    )
    expect(await list()).toEqual([])
    await gmail.set(
      { connector: "gmail", kind: "refresh_token", client: "write" },
      "synthetic"
    )
    await proton.vault.set(
      { connector: "proton-mail", kind: "password", client: "none" },
      "synthetic"
    )
    expect(await list()).toEqual([
      { connector: "gmail", address: SENDER },
      { connector: "proton-mail", address: "Owner@example.net" },
    ])
    db.prepare(
      "UPDATE connectors SET health = 'open' WHERE name = 'proton-mail'"
    ).run()
    expect(await list()).toEqual([{ connector: "gmail", address: SENDER }])
    // A pin from before Gmail could send has no route for it.
    const old = reviewed("gmail")
    const send = old.operations.find((op) => op.name === "send")
    if (send !== undefined) send.routes = []
    db.prepare(
      "UPDATE connectors SET manifest_json = ? WHERE name = 'gmail'"
    ).run(JSON.stringify(old))
    expect(await list().catch(() => [])).toEqual([])
    db.prepare("UPDATE connectors SET enabled = 0").run()
    expect(await list()).toEqual([])
    expect(await mailSenders({ db })).toEqual([])
  })
})
