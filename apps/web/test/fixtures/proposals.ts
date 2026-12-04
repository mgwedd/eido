import type { CoreApiProposalResponse } from "@eido/schemas"

type Intent = CoreApiProposalResponse["intents"][number]

const approvalIntent: Intent = {
  intentId: "intent-approval-1",
  tier: "approval",
  state: "pending",
  activityHref: "/activity?intent=intent-approval-1",
}

const autoIntent: Intent = {
  intentId: "intent-auto-2",
  tier: "auto",
  state: "executed",
  activityHref: "/activity?intent=intent-auto-2",
}

export const proposedTwo: CoreApiProposalResponse = {
  status: "proposed",
  intents: [approvalIntent, autoIntent],
}

export const proposedOne: CoreApiProposalResponse = {
  status: "proposed",
  intents: [approvalIntent],
}

export const emptyReply: CoreApiProposalResponse = {
  status: "empty",
  intents: [],
}

export const rejectedReply: CoreApiProposalResponse = {
  status: "rejected",
  intents: [],
  reason: "invalid_reply",
}

export const refusedReply: CoreApiProposalResponse = {
  status: "refused",
  intents: [],
  reason: "model_unavailable",
}
