import {
  REVIEWED_MANIFESTS,
  validateConnectorManifest,
  validateIntent,
} from "@eido/schemas"
import type {
  AssistantSurface,
  EmailRepliesChoice,
  GateAccessRules,
  GateAssistantLookFacts,
  GateAssistantLookReplies,
  GateAssistantLookTexts,
  Intent,
} from "@eido/schemas"
import { accessState } from "../access/layers"
import { append } from "../audit"
import { payloadHash } from "../canonical"
import { createExecutor } from "../executor"
import { gmailWriteTransport } from "../gmail-transport"
import { GMAIL_WRITERS } from "../gmail-writers"
import { editIntent, propose } from "../intents"
import type { ReaderPeople } from "../stand-ins/types"
import {
  auditRows,
  passkeyApprover,
  setup,
  signedAccess,
} from "../test-fixtures"
import type { Setup } from "../test-fixtures"
import { InMemoryVault } from "../vault/vault"
import { listenings } from "./listening"
import type { Listening } from "./listening"
import { createAssistantServer } from "./mcp"
import { contextOf, keyed, workOf } from "./rules.test-support"
import { offeredTools } from "./tools"
import type { WorkJob } from "./work"

// A gate that sends email through a fake Gmail and hears what comes back through a fake core, from
// the remote assistant's call to what it answers. Nothing reaches a network, and every address is
// synthetic.

export const SENDER = "owner@example.invalid"
export const ADA = "ada@example.com"

type Conversation = GateAssistantLookReplies["conversations"][number]
type EmailSend = Extract<Intent, { kind: "email.send" }>

/** A reply as core holds it. */
export type CoreReply = {
  id: string
  from?: string
  marks?: Partial<Conversation["marks"][number]>
  fact?: Partial<GateAssistantLookFacts["items"][number]>
  text?: Omit<GateAssistantLookTexts["items"][number], "id">
}

export function reviewed(name: string) {
  const checked = validateConnectorManifest(
    structuredClone(REVIEWED_MANIFESTS[name])
  )
  if (!checked.ok) throw new Error(checked.errors.join("; "))
  return checked.value
}

/** Rules with nothing but what is given for the remote assistant's email. */
export const emailRules = (
  over: Partial<GateAccessRules["lines"][number]>,
  rest: Partial<GateAccessRules> = {}
): GateAccessRules => ({
  edition: 1,
  dial: 0,
  groups: [],
  ...rest,
  lines: [
    { party: "claude", thing: "area:email", ...over },
    ...(rest.lines ?? []),
  ],
})

export async function hearing(
  rules: GateAccessRules = emailRules({ act: 1 }),
  people?: ReaderPeople
) {
  const s = setup([reviewed("gmail"), reviewed("proton-mail")])
  const gmail = {
    sent: [] as { raw: string; threadId?: string }[],
    answer: () => Response.json({ id: `sent-${String(gmail.sent.length)}` }),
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
          return Promise.resolve(Response.json({ emailAddress: SENDER }))
        const body = JSON.parse(
          typeof init?.body === "string" ? init.body : "{}"
        ) as { raw: string; threadId?: string }
        gmail.sent.push({
          ...body,
          raw: Buffer.from(body.raw, "base64url").toString("utf8"),
        })
        return Promise.resolve(gmail.answer())
      },
    })
  )
  const mail = {
    replies: [] as CoreReply[],
    conversation: {
      checkedAt: "2026-12-24T12:00:00.000Z",
      maybe: false,
      thread: {
        messageId: "<reply@mail.example.com>",
        references: ["<sent@mail.example.com>"],
        threadId: "thread1",
      },
    } as Omit<Conversation, "id" | "facts" | "marks">,
    more: false,
    asked: [] as WorkJob[],
    /** Runs while core works on a job, as the owner's tap might. */
    during: undefined as ((job: WorkJob) => void) | undefined,
    /** What core answers in place of what it should. */
    instead: undefined as ((job: WorkJob) => unknown) | undefined,
  }
  const work = workOf((job) => {
    mail.asked.push(job)
    mail.during?.(job)
    if (mail.instead !== undefined) return Promise.resolve(mail.instead(job))
    if (job.kind === "look_replies")
      return Promise.resolve({
        conversations: job.conversations.map(({ id }) => ({
          id,
          ...mail.conversation,
          facts: {
            items: mail.replies.map((reply) => ({
              id: `reply:${reply.id}`,
              version: `${reply.id}:1`,
              partOf: reply.id,
              addresses: [reply.from ?? ADA],
              titled: reply.text?.about ?? "Re: The plot",
              matches: { topics: [], unjudged: [] },
              sensitive: false,
              length: 40,
              ...reply.fact,
            })),
            more: mail.more,
          },
          marks: mail.replies.map((reply) => ({
            id: `reply:${reply.id}`,
            automatic: false,
            attachments: 0,
            cut: false,
            judged: true,
            orders: false,
            ...reply.marks,
          })),
        })),
      })
    if (job.kind === "look_texts")
      // Every part core has, more than was asked: the gate takes out what it did not let through.
      return Promise.resolve({
        items: mail.replies.map((reply) => ({
          id: `reply:${reply.id}`,
          who: "Ada Byron",
          names: ["Ada Byron"],
          when: "2026-12-24T11:00:00Z",
          about: "Re: The plot",
          text: "Tuesday works for me.",
          summary: "Tuesday works.",
          ...reply.text,
        })),
      })
    throw new Error(job.kind)
  })
  const sign = (next: GateAccessRules): void => {
    signedAccess(s.db, next)
  }
  sign(rules)
  const notified = { count: 0 }
  const contextFor = (party: string) =>
    contextOf(s, {
      party,
      work,
      execute: (id) => executor.execute(id),
      mailSenders: () =>
        Promise.resolve([{ connector: "gmail", address: SENDER }]),
      notifyPending: () => {
        notified.count += 1
      },
    })
  const surfaces: AssistantSurface[] = ["email", "proposals"]
  const serverFor = (party: string, locked = false) => {
    const context = contextFor(party)
    return createAssistantServer(
      {
        offers: () => offeredTools(s.db, surfaces, context),
        context: () => context,
        people: () => Promise.resolve(locked ? undefined : people),
      },
      () => Date.now()
    )
  }
  const server = serverFor("claude")
  const call = async (
    name: string,
    args: Record<string, unknown>,
    by = server
  ) => {
    const reply = await by.handle({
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
  const payload = (id: string): EmailSend => {
    const checked = validateIntent(
      JSON.parse(
        String(
          s.db
            .prepare("SELECT payload_json FROM intents WHERE id = ?")
            .get(id)?.["payload_json"]
        )
      )
    )
    if (!checked.ok || checked.value.kind !== "email.send")
      throw new Error("not an email")
    return checked.value
  }
  const email = async (args: Record<string, unknown> = {}) => {
    const reply = await call("propose_email", {
      ...(args["answers"] === undefined
        ? { to: [ADA], subject: "The plot" }
        : {}),
      body: "Could we meet at ten?",
      ...args,
    })
    const value = reply.structuredContent
    if (value === undefined) throw new Error(reply.content[0]?.text)
    return {
      id: String(value["proposalId"]),
      state: value["state"],
      duplicate: value["duplicate"],
      next: String(value["next"]),
    }
  }
  const execute = (id: string) => executor.execute(id)
  const allow = async (id: string): Promise<void> => {
    approve(id)
    await execute(id)
  }
  return {
    ...s,
    gmail,
    mail,
    sign,
    call,
    serverFor,
    notified,
    approve,
    execute,
    allow,
    payload,
    email,
    /** What the owner changes on the card, as the web sends it. */
    edit: (id: string, change: (email: EmailSend) => unknown) =>
      editIntent(s.db, s.policy, id, change(payload(id)), "approver"),
    /** An email the owner approved with its replies to be heard, and that went. */
    heard: async (args: Record<string, unknown> = {}): Promise<string> => {
      const { id } = await email({ replies: "summary", ...args })
      await allow(id)
      return id
    },
    /** What the assistant is told of one conversation. */
    replies: async (id: string, by = server) => {
      const reply = await call("email_replies", { proposalIds: [id] }, by)
      const value = reply.structuredContent as
        { note?: string; conversations: Record<string, unknown>[] } | undefined
      if (value === undefined) throw new Error(reply.content[0]?.text)
      const [conversation = {}] = value.conversations
      return {
        ...conversation,
        ...(value.note === undefined ? {} : { note: value.note }),
      }
    },
    status: async (id: string) => {
      const reply = await call("proposal_status", { proposalIds: [id] })
      const [first] = (reply.structuredContent?.["proposals"] ?? []) as Record<
        string,
        unknown
      >[]
      return first
    },
    note: (id: string) =>
      String(
        s.db.prepare("SELECT rationale FROM intents WHERE id = ?").get(id)?.[
          "rationale"
        ]
      ),
    accessNow: () => accessState(s.db),
    listening: (): Listening[] => listenings(s.db, Date.now()),
    audit: (action: string) =>
      auditRows(s.db).filter((row) => row.action === action),
    proposeAs: (party: string, intent: unknown) =>
      propose(s.db, s.policy, { intent, party, origin: "reactive" }),
  }
}

/**
 * An email the owner approved with its passkey, as it stands once it went, on any gate that has a
 * mail connector. It answers with the proposal's id.
 */
export function sentAndHeard(
  { db, policy }: Pick<Setup, "db" | "policy">,
  replies: EmailRepliesChoice,
  body: string
): string {
  const proposed = propose(db, policy, {
    intent: {
      kind: "email.send",
      connector: "gmail",
      replies,
      args: { to: [ADA], subject: "The plot", body },
    },
    party: "claude",
    origin: "reactive",
  })
  if (!proposed.ok) throw new Error(proposed.code)
  passkeyApprover(db)(proposed.intentId)
  const done = append(db, {
    actor: "executor",
    action: "execute",
    target: proposed.intentId,
    detailHash: payloadHash({ result: "synthetic" }),
  })
  db.prepare("UPDATE intents SET state = 'executed' WHERE id = ?").run(
    proposed.intentId
  )
  db.prepare(
    "INSERT INTO executions (intent_id, upstream_ref, result, inverse_op, audit_seq) VALUES (?, 'sent-1', '{}', '{}', ?)"
  ).run(proposed.intentId, done.seq)
  return proposed.intentId
}

export type Hearing = Awaited<ReturnType<typeof hearing>>

export const choice = (
  over: Partial<EmailRepliesChoice> = {}
): EmailRepliesChoice => ({
  see: 45,
  hide: ["numbers", "sensitive", "contact", "amounts"],
  days: 30,
  ...over,
})
