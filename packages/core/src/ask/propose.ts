import { unreadApps } from "@eido/schemas"
import type { CoreApiProposalResponse } from "@eido/schemas"
import type { ProposalOutcome } from "../api/proposal-route"
import { formatCount } from "./answer"
import { CHAT_COVERAGE_LABEL } from "./chat"
import type { InferenceQueue } from "../inference/queue"
import type { PromptMemories } from "../memory/prompt"
import type { AskProposer, AskResult } from "./types"

// The propose route of a routed Ask turn (#1295): the owner asked for a change. The turn hands the
// owner's own words, and nothing else, to the proposer behind POST /proposals, which proposes
// intents to the gate's approval queue. Nothing here runs a write: each intent waits for the
// owner's signed approval like any other. The conversation and any material the turn read never
// reach the proposer, so a turn that read fenced mail, message or file text gives it no write path.

/** What was proposed, and what became of a part that was not. */
function made({ intents, status, reason }: CoreApiProposalResponse): string {
  const kinds = [...new Set(intents.map((i) => i.kind))].join(", ")
  const said = `Proposed ${formatCount(intents.length)} ${intents.length === 1 ? "change" : "changes"} for your approval: ${kinds}.`
  if (status !== "proposed") return `${said} The rest was not proposed.`
  const apps = unreadApps(reason)
  return apps === undefined
    ? said
    : `${said} eido couldn't reach ${apps}, so that part was not proposed.`
}

/** The answer for one proposal outcome, written by code. */
export function proposeAnswer(outcome: ProposalOutcome): {
  status: AskResult["status"]
  answer: string
  reason?: string
} {
  if (outcome.limited)
    return {
      status: "refused",
      answer: "",
      reason: "the hourly proposal limit is reached",
    }
  if (outcome.unknownConnector === true)
    return {
      status: "refused",
      answer: "",
      reason: "the mail connector is unknown",
    }
  const { body } = outcome
  // A request whose later part came to nothing still left the proposals before it.
  if (body.intents.length > 0) return { status: "answered", answer: made(body) }
  switch (body.status) {
    case "proposed":
    case "empty":
      return { status: "answered", answer: "Nothing to propose from that." }
    case "rejected":
      return {
        status: "answered",
        answer: "Nothing was proposed: the proposal did not pass its checks.",
      }
    case "needs_connector":
      return {
        status: "answered",
        answer:
          "Nothing was proposed: more than one mail connector could send it.",
      }
    case "needs_choice":
      return {
        status: "answered",
        answer:
          "Nothing was proposed: more than one calendar or list could hold it.",
      }
    case "refused":
      return {
        status: "refused",
        answer: "",
        reason: body.reason ?? "no usable proposal from the model",
      }
  }
}

/**
 * Runs the proposer on the owner's question and answers with what reached the approval queue. The
 * outcome itself goes along, so the chat can ask which account or list to use.
 */
export async function proposeTurn(
  question: string,
  propose: AskProposer,
  options: {
    queue: InferenceQueue
    signal?: AbortSignal
    memory?: PromptMemories
  }
): Promise<AskResult> {
  const { queue, signal, memory } = options
  const outcome = await propose(question, signal, memory, queue)
  const { status, answer, reason } = proposeAnswer(outcome)
  return {
    status,
    answer,
    citations: [],
    coverage: {
      searched: 0,
      matched: 0,
      readInFull: 0,
      readPartially: 0,
      notRead: 0,
      label: CHAT_COVERAGE_LABEL,
    },
    facts: { matchCount: null },
    figures: [],
    followUps: [],
    droppedTags: [],
    possiblyTruncated: false,
    route: "propose",
    ...("body" in outcome ? { proposalResult: outcome.body } : {}),
    ...(reason === undefined ? {} : { reason }),
  }
}
