import type { CoreApiProposalResponse } from "@eido/schemas"

type Intent = CoreApiProposalResponse["intents"][number]

const approvalIntent: Intent = {
  intentId: "intent-approval-1",
  kind: "email.send",
  tier: "approval",
  state: "pending",
  activityHref: "/?open=done&intent=intent-approval-1",
}

const autoIntent: Intent = {
  intentId: "intent-auto-2",
  kind: "things.add_todo",
  title: "Buy stamps",
  tier: "auto",
  state: "executed",
  activityHref: "/?open=done&intent=intent-auto-2",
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
  reason: "reply_failed_twice",
}

/** One part was proposed, and what came after it did not pass its checks. */
export const partlyRejectedReply: CoreApiProposalResponse = {
  status: "rejected",
  intents: [autoIntent],
  reason: "reply_failed_twice",
}

/** One part was proposed; the part for Reminders could not be. */
export const partlyProposedReply: CoreApiProposalResponse = {
  status: "proposed",
  intents: [autoIntent],
  reason: "reminders_unread",
}

export const refusedReply: CoreApiProposalResponse = {
  status: "refused",
  intents: [],
  reason: "prompt_too_large",
}

export const needsConnectorReply: CoreApiProposalResponse = {
  status: "needs_connector",
  intents: [],
  connectors: [
    { connector: "gmail", label: "casey@example.invalid" },
    { connector: "proton-mail", label: "casey@proton.example.invalid" },
  ],
}

export const needsCalendarReply: CoreApiProposalResponse = {
  status: "needs_choice",
  intents: [],
  choice: {
    target: "apple_calendar",
    options: [
      { value: "cal-personal", label: "Personal" },
      { value: "cal-work", label: "Work" },
    ],
  },
}

export const needsReminderListReply: CoreApiProposalResponse = {
  status: "needs_choice",
  intents: [],
  choice: {
    target: "apple_reminder_list",
    options: [
      { value: "list-tasks", label: "Tasks" },
      { value: "list-groceries", label: "Groceries" },
    ],
  },
}

export const needsThingsListReply: CoreApiProposalResponse = {
  status: "needs_choice",
  intents: [],
  choice: {
    target: "things_list",
    options: [
      { value: "inbox", label: "Inbox" },
      { value: "area:area-home", label: "Home (area)" },
      { value: "project:proj-garden", label: "Garden shed" },
    ],
  },
}

/** A needs_choice answer without its choice: the schema allows it, the box shows an error. */
export const needsChoiceWithoutChoiceReply: CoreApiProposalResponse = {
  status: "needs_choice",
  intents: [],
}

export const ambiguousReply: CoreApiProposalResponse = {
  status: "proposed",
  intents: [
    {
      intentId: "intent-ambiguous-3",
      kind: "email.send",
      tier: "approval",
      state: "rejected",
      activityHref: "/?open=done&intent=intent-ambiguous-3",
      reason: "ambiguous_operation",
    },
  ],
}
