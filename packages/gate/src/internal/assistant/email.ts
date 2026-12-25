import type { DatabaseSync } from "node:sqlite"
import type { Intent } from "@eido/schemas"
import { GMAIL_CONNECTOR, gmailSendWriter } from "../gmail-writers"
import { intentStatus, propose, recentRemoteTwin, transition } from "../intents"
import { payloadHash } from "../canonical"
import { encodedField, readsAsWritten } from "../mail-read-back"
import type { MailSender } from "../mail-senders"
import {
  ArgumentError,
  onlyKeys,
  optionalText,
  optionalTextList,
  requiredText,
} from "./args"
import type { Args } from "./args"
import { plainAddress, recipientDomains } from "./email-rules"
import { NOT_FOR_YOU } from "./types"
import type { AssistantContext, ToolResult } from "./types"
import { holdsUnseen, withoutEmoji } from "../unseen"

// `propose_email` (ADR 0019, decision 9): a new plain-text email from one of the owner's own
// accounts. The owner reads all of it in eido and signs that one email, unless their access rules
// and the email checks let it go (email-rules.ts). Replies in a thread and attachments are not offered.

export const EMAIL_PER_HOUR = 10
export const MAX_RECIPIENTS = 20
/** How many emails, and how many texts, of one party may wait for the owner at once. */
export const MOST_WAITING = 10
const MAX_LIST = 10
/** How long the same proposal counts as one that was already made. */
export const TWIN_MS = 86_400_000

const ADDRESS_LIST = {
  type: "array",
  maxItems: MAX_LIST,
  items: { type: "string", minLength: 3, maxLength: 254 },
}

export const EMAIL_INPUT_SCHEMA = {
  type: "object",
  properties: {
    to: {
      ...ADDRESS_LIST,
      minItems: 1,
      description: "Bare addresses, such as name@example.com, with no names",
    },
    cc: ADDRESS_LIST,
    bcc: ADDRESS_LIST,
    subject: { type: "string", minLength: 1, maxLength: 200 },
    body: {
      type: "string",
      minLength: 1,
      maxLength: 20_000,
      description: "The whole email as plain text",
    },
    account: {
      type: "string",
      minLength: 1,
      maxLength: 100,
      description:
        "gmail or proton-mail; needed only when the owner can send from both",
    },
  },
  required: ["to", "subject", "body"],
  additionalProperties: false,
}

/** Enough blank space to push text out of sight on a card. */
const GAP = /(?:[^\S\n]*\n){6}|[^\S\n]{21}/u

/** Enough stacked marks to draw over the text around them. */
const STACKED = /\p{M}{4}/u

/** Refuses text the owner would not see on the card as it is sent. */
export function visible(key: string, text: string): string {
  const plain = withoutEmoji(text)
  if (holdsUnseen(plain.replaceAll("\n", "")))
    throw new ArgumentError(
      `${key} holds a tab, a control character or an invisible one; use plain text`
    )
  if (STACKED.test(plain))
    throw new ArgumentError(`${key} holds stacked marks; use plain text`)
  if (GAP.test(plain))
    throw new ArgumentError(`${key} holds a long run of blank space`)
  return text
}

function addresses(args: Args, key: string): string[] {
  return (optionalTextList(args, key, MAX_LIST, 254) ?? []).map((entry) => {
    const address = plainAddress(entry)
    if (address === undefined)
      throw new ArgumentError(
        `each ${key} entry must be one bare address such as name@example.com`
      )
    return address
  })
}

function draftOf(args: Args) {
  onlyKeys(args, ["to", "cc", "bcc", "subject", "body", "account"])
  const to = addresses(args, "to")
  const cc = addresses(args, "cc")
  const bcc = addresses(args, "bcc")
  if (to.length === 0) throw new ArgumentError("to needs at least one address")
  const all = [...to, ...cc, ...bcc].map((address) => address.toLowerCase())
  if (all.length > MAX_RECIPIENTS)
    throw new ArgumentError(
      `an email goes to at most ${String(MAX_RECIPIENTS)} addresses in all`
    )
  if (new Set(all).size !== all.length)
    throw new ArgumentError("an address is listed twice")
  const subject = visible(
    "subject",
    requiredText(args, "subject", { min: 1, max: 200 }).trim()
  )
  if (subject === "" || subject.includes("\n"))
    throw new ArgumentError("subject must be one line of text")
  if (encodedField({ subject }) !== undefined)
    throw new ArgumentError(
      "subject holds an encoded word; write it as plain text"
    )
  const body = visible(
    "body",
    requiredText(args, "body", { min: 1, max: 20_000 })
      .replaceAll("\r\n", "\n")
      .trim()
  )
  if (body === "") throw new ArgumentError("body must hold text")
  return {
    args: {
      to,
      ...(cc.length === 0 ? {} : { cc }),
      ...(bcc.length === 0 ? {} : { bcc }),
      subject,
      body,
    },
    account: optionalText(args, "account", { min: 1, max: 100 }),
  }
}

/** The account to send from, or what to tell the assistant when there is none or it must say. */
function chosenSender(
  senders: readonly MailSender[],
  account: string | undefined
): MailSender | ToolResult {
  const names = senders.map((sender) => sender.connector).join(" or ")
  if (senders.length === 0)
    return {
      outcome: "refused",
      message:
        "eido has no account it can send from now; the owner can check Gmail and Proton Mail under Connectors in eido, where one may wait for their review",
    }
  if (account === undefined && senders.length > 1)
    throw new ArgumentError(`say which account sends it: ${names}`)
  const chosen =
    account === undefined
      ? senders[0]
      : senders.find((sender) => sender.connector === account)
  if (chosen === undefined) throw new ArgumentError(`account must be ${names}`)
  return chosen
}

const WAITS =
  "It waits for the owner, who sees all of it in eido and can change it before they approve it with their passkey. It has not been sent. Check proposal_status for what became of it."

/** Says how much of the party's own waits, and nothing else. */
export const tooManyWaiting = (what: "emails" | "texts"): ToolResult => ({
  outcome: "refused",
  message: `${String(MOST_WAITING)} ${what} you proposed already wait for the owner, and no more can until they decide on one; nothing was proposed`,
})

export const NEVER_AGAIN =
  "Do not propose it again: check proposal_status, and ask the owner if the outcome stays unknown."

/** Whether the executor turned an approved email away before it claimed the send. */
function neverStarted(db: DatabaseSync, id: string): boolean {
  return (
    intentStatus(db, id)?.state === "approved" &&
    db
      .prepare(
        "SELECT 1 FROM execution_attempts WHERE intent_id = ? AND direction = 'execute'"
      )
      .get(id) === undefined
  )
}

type EmailSend = Extract<Intent, { kind: "email.send" }>

/** Whether whoever gets this email would read exactly what the owner is shown. */
async function readsBack(
  connector: string,
  written: EmailSend
): Promise<boolean> {
  if (connector !== GMAIL_CONNECTOR)
    return readsAsWritten({ ...written.args, text: written.args.body })
  const built = await gmailSendWriter.buildRequest(written)
  const back = await gmailSendWriter
    .intentFromRequest(built, connector)
    .catch(() => undefined)
  return back !== undefined && payloadHash(back) === payloadHash(written)
}

/** Stores one email for the owner to approve, or sends it when their rules let it go. */
export async function proposeEmail(
  rawArgs: Args,
  context: AssistantContext,
  tool: {
    rationale: string
    finishes: (running: Promise<unknown>) => Promise<boolean>
  }
): Promise<ToolResult> {
  const { args, account } = draftOf(rawArgs)
  const sender = chosenSender((await context.mailSenders?.()) ?? [], account)
  if ("outcome" in sender) return sender
  const counted = () => ({
    kind: "email.send" as const,
    connector: sender.connector,
    from: sender.address,
    recipientDomains: recipientDomains(context.db, args),
    args,
  })
  // The executor sends only a message that reads back as exactly what was signed, so one that
  // would not is refused now and not after the owner approved it.
  if (!(await readsBack(sender.connector, counted())))
    return {
      outcome: "refused",
      message:
        "this text cannot be sent exactly as written; use simpler characters or shorter lines",
    }
  // Counted again now: nothing waits between here and storing it, so the owner's answer holds.
  const intent = counted()
  const twin = recentRemoteTwin(
    context.db,
    intent,
    context.party,
    new Date(context.now() - TWIN_MS).toISOString()
  )
  if (twin !== undefined)
    return {
      outcome: "ok",
      value: {
        proposalId: twin.id,
        state: twin.state,
        duplicate: true,
        next: `This same email was already sent or is on its way, so nothing new was made. ${NEVER_AGAIN}`,
      },
    }
  // `propose` reads the owner's rules as it stores the email, so closing a line holds for a call
  // that had already begun. Without the executor nothing could be sent, so nothing is let go.
  const result = propose(context.db, context.policy, {
    intent,
    origin: "reactive",
    party: context.party,
    ...(context.execute === undefined ? { waits: true as const } : {}),
    rationale: tool.rationale,
    mostWaiting: MOST_WAITING,
  })
  if (!result.ok && result.code === "too_many_waiting")
    return tooManyWaiting("emails")
  if (!result.ok)
    return result.code === "invalid_payload"
      ? {
          outcome: "refused",
          message: `eido refused this email: ${result.errors[0] ?? result.code}`,
        }
      : NOT_FOR_YOU
  const value = {
    proposalId: result.intentId,
    state: result.state,
    account: sender.connector,
  }
  if (result.duplicate === true)
    return {
      outcome: "ok",
      value: {
        ...value,
        duplicate: true,
        next: `This same email was already waiting, so nothing new was queued. ${WAITS}`,
      },
    }
  if (result.emailRule === undefined || context.execute === undefined) {
    context.notifyPending?.()
    return { outcome: "ok", value: { ...value, next: WAITS } }
  }
  const finished = await tool.finishes(context.execute(result.intentId))
  // Refused before it started, for example because the connector had just stopped: nothing was
  // sent, and nobody is waiting to try it again.
  if (finished && neverStarted(context.db, result.intentId))
    transition(
      context.db,
      result.intentId,
      "failed",
      "executor",
      "connector_unavailable"
    )
  const state = intentStatus(context.db, result.intentId)?.state ?? result.state
  return {
    outcome: "ok",
    value: {
      ...value,
      state,
      next:
        finished && state === "executed"
          ? "The owner's rules let this email go without their passkey, and it was sent. It cannot be recalled."
          : finished && state === "failed"
            ? "The owner's rules let this email go without their passkey, but it was not sent. eido shows them why."
            : `The owner's rules let this email go without their passkey, but eido cannot say yet whether it was sent. ${NEVER_AGAIN}`,
    },
  }
}
