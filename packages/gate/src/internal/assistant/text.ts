import { validateGateAssistantTextTarget } from "@eido/schemas"
import type { GateAssistantTextTarget, Intent } from "@eido/schemas"
import { propose, recentRemoteTwin, textTurnedDown } from "../intents"
import { checkProposedSend } from "../messages/proposal"
import type { MessagesSendCheck } from "../messages/proposal"
import { ArgumentError, onlyKeys, requiredText } from "./args"
import type { Args } from "./args"
import {
  keepRequestKey,
  MOST_WAITING,
  NEVER_AGAIN,
  tooManyWaiting,
  TWIN_MS,
  visible,
} from "./email"
import {
  askCore,
  decideFact,
  FACTS_TIMEOUT_MS,
  mayAct,
  UNAVAILABLE,
} from "./look"
import { NOT_FOR_YOU } from "./types"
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

const TURNED_DOWN: ToolResult = {
  outcome: "refused",
  message:
    "the owner turned down or changed this same text for that item within the last day; ask them before you propose it again",
}

const WAITS =
  "It waits for the owner, who sees who it goes to and all of the text in eido, and can change the text before they approve it with their passkey. It has not been sent. Check proposal_status for what became of it."

type Target = NonNullable<GateAssistantTextTarget["target"]>
type Send = Extract<Intent, { kind: "messages.send" }>

/**
 * Whether the rules in force open the item to the party and let it act on this very person: whoever
 * else core names on it can only close it. `propose` decides the act once more as it stores the
 * text.
 */
function allowed(context: AssistantContext, { item, to }: Target): boolean {
  const others = new Set([...item.addresses, ...(item.others ?? [])])
  others.delete(to)
  const fact = { ...item, addresses: [to], others: [...others] }
  const { see, hide } = decideFact(context, "texts", fact).level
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
    await askCore(context)(
      {
        kind: "text_target",
        item,
        party: context.party,
        layers: [...context.access().layers],
      },
      FACTS_TIMEOUT_MS
    )
  )
  if (!answer.ok) return { outcome: "failed", message: UNAVAILABLE }
  const { target } = answer.value
  if (target === undefined || target.item.id !== item) return NOT_FOR_YOU
  const { conversation, to, service } = target
  const intent: Send = {
    kind: "messages.send",
    args: { conversation, to, service, text },
  }
  if (!allowed(context, target)) return NOT_FOR_YOU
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
    return NOT_FOR_YOU
  const { db, party, requestKey } = context
  const dayAgo = new Date(context.now() - TWIN_MS).toISOString()
  // All of this goes by the item it was asked for. That the same words went, wait or were turned
  // down for another item would tell that both are with one person.
  const about = [item]
  const twin = recentRemoteTwin(db, intent, party, dayAgo, {
    documentIds: about,
  })
  if (twin !== undefined) {
    if (requestKey !== undefined) keepRequestKey(context, requestKey, twin.id)
    return {
      outcome: "ok",
      value: {
        proposalId: twin.id,
        state: twin.state,
        duplicate: true,
        next: `This same text was already sent or is on its way, so nothing new was made. ${NEVER_AGAIN}`,
      },
    }
  }
  if (textTurnedDown(db, { item, text, party }, dayAgo)) return TURNED_DOWN
  const result = propose(db, context.policy, {
    intent,
    messages,
    origin: "reactive",
    party,
    rationale,
    documentIds: about,
    mostWaiting: MOST_WAITING,
    ...(requestKey === undefined ? {} : { requestKey }),
  })
  if (!result.ok)
    return result.code === "too_many_waiting"
      ? tooManyWaiting("texts")
      : NOT_FOR_YOU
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
