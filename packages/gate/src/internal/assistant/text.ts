import { validateGateAssistantTextTarget } from "@eido/schemas"
import type { GateAssistantTextTarget, Intent } from "@eido/schemas"
import { propose, recentRemoteTwin } from "../intents"
import { checkProposedSend } from "../messages/proposal"
import type { MessagesSendCheck } from "../messages/proposal"
import { ArgumentError, onlyKeys, requiredText } from "./args"
import type { Args } from "./args"
import { NEVER_AGAIN, TWIN_MS, visible } from "./email"
import {
  askCore,
  decideFact,
  FACTS_TIMEOUT_MS,
  mayAct,
  topicsOf,
  UNAVAILABLE,
} from "./look"
import type { AssistantContext, ToolResult } from "./types"

// `propose_text` (ADR 0017, ADR 0023): a text to the one person an item of `look` is with. The
// assistant names the item and the words, and never who it goes to, which it may not be shown.
//
// Core says which conversation the item is of, and core is trusted less than the gate. So the gate
// decides on that very person by the owner's rules, and has the Messages reader confirm that the
// conversation is open and is with them alone. A core that lied could at worst put up a card for
// somebody else the rules also let the assistant text, in a conversation the owner opened. The
// owner reads that person's name and number on the card, both from the gate, before they sign.

export const TEXT_PER_HOUR = 10
const TEXT_MOST = 20_000

export const TEXT_INPUT_SCHEMA = {
  type: "object",
  properties: {
    item: {
      type: "string",
      minLength: 1,
      maxLength: 200,
      description: "The id of a texts item from look",
    },
    text: {
      type: "string",
      minLength: 1,
      maxLength: TEXT_MOST,
      description: "The whole message as plain text",
    },
  },
  required: ["item", "text"],
  additionalProperties: false,
}

/**
 * The one answer for every item no text can go to: unknown, closed, a group, or someone the rules
 * let the assistant only read. Which of them it is would tell what the owner closed.
 */
const NOT_THIS_ONE: ToolResult = {
  outcome: "refused",
  message:
    "eido can send no text for that item; use the id of a texts item from look, and only one that has an id",
}

const WAITS =
  "It waits for the owner, who sees who it goes to and all of the text in eido, and can change the text before they approve it with their passkey. It has not been sent. Check proposal_status for what became of it."

type Target = NonNullable<GateAssistantTextTarget["target"]>
type Send = Extract<Intent, { kind: "messages.send" }>

/**
 * Whether the rules in force open the item to the party and let it act on this very person.
 * `propose` decides the act once more as it stores the text.
 */
function allowed(context: AssistantContext, { item, to }: Target): boolean {
  const fact = { ...item, addresses: [...new Set([...item.addresses, to])] }
  const { see, hide } = decideFact(context, "texts", fact)
  return (
    // At a count or less it was never given the item.
    see > 10 &&
    !(item.sensitive && hide.includes("sensitive")) &&
    mayAct(context, "texts", fact)
  )
}

/** Stores one text for the owner to approve. Nothing here sends one. */
export async function proposeText(
  args: Args,
  context: AssistantContext,
  rationale: string
): Promise<ToolResult> {
  onlyKeys(args, ["item", "text"])
  const item = requiredText(args, "item", { min: 1, max: 200 })
  const text = visible(
    "text",
    requiredText(args, "text", { min: 1, max: TEXT_MOST })
      .replaceAll("\r\n", "\n")
      .trim()
  )
  if (text === "") throw new ArgumentError("text must hold text")
  const answer = validateGateAssistantTextTarget(
    await askCore(
      context,
      { kind: "text_target", item, topics: topicsOf(context, "texts") },
      FACTS_TIMEOUT_MS
    )
  )
  if (!answer.ok) return { outcome: "failed", message: UNAVAILABLE }
  const { target } = answer.value
  if (target === undefined || target.item.id !== item) return NOT_THIS_ONE
  const { conversation, to, service } = target
  const intent: Send = {
    kind: "messages.send",
    args: { conversation, to, service, text },
  }
  if (!allowed(context, target)) return NOT_THIS_ONE
  // Said only of an item the party was given an id for, so it tells nothing the rules hide.
  const away: ToolResult = {
    outcome: "failed",
    message:
      "eido cannot reach Messages right now, so nothing was proposed; try again later",
  }
  if (context.messages === undefined) return away
  let messages: MessagesSendCheck
  try {
    messages = await checkProposedSend(
      context.db,
      context.messages,
      intent.args
    )
  } catch {
    return away
  }
  // Read again: the owner may have closed something while the reader answered. Nothing waits
  // between here and storing it.
  if (messages.refusal !== undefined || !allowed(context, target))
    return NOT_THIS_ONE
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
        next: `This same text was already sent or is on its way, so nothing new was made. ${NEVER_AGAIN}`,
      },
    }
  const result = propose(context.db, context.policy, {
    intent,
    messages,
    origin: "reactive",
    party: context.party,
    rationale,
  })
  if (!result.ok) return NOT_THIS_ONE
  const value = { proposalId: result.intentId, state: result.state }
  if (result.duplicate === true)
    return {
      outcome: "ok",
      value: {
        ...value,
        duplicate: true,
        next: `This same text was already waiting, so nothing new was queued. ${WAITS}`,
      },
    }
  context.notifyPending?.()
  return { outcome: "ok", value: { ...value, next: WAITS } }
}
