import type {
  GateAssistantAccess,
  GateAssistantAccessPrepared,
  GateAssistantAccessView,
  GateAssistantEmailRules,
} from "@eido/schemas"

// Synthetic assistant access (ADR 0019): a status tool, two reads, a sensitive read that is off
// and one proposal tool. Names and descriptions are invented for tests.

export const accessView: GateAssistantAccessView = {
  verified: true,
  table: { tools: [{ name: "calendar_events", enabled: false }] },
  tools: [
    {
      name: "approvals_waiting",
      title: "Approvals waiting",
      description: "How many proposals wait for the owner, by kind.",
      group: "status",
      sensitivity: "low",
      readOnly: true,
      defaultEnabled: true,
      enabled: true,
    },
    {
      name: "things_list",
      title: "Things list",
      description: "One Things list, without notes.",
      group: "things",
      sensitivity: "low",
      readOnly: true,
      defaultEnabled: true,
      enabled: true,
    },
    {
      name: "calendar_events",
      title: "Calendar events",
      description: "Events over the next days, without notes or guests.",
      group: "calendar",
      sensitivity: "low",
      readOnly: true,
      defaultEnabled: true,
      enabled: false,
    },
    {
      name: "messages_read",
      title: "Messages",
      description: "Recent messages from allowed conversations.",
      group: "status",
      sensitivity: "sensitive",
      readOnly: true,
      defaultEnabled: false,
      enabled: false,
    },
    {
      name: "propose_things_todo",
      title: "Propose a Things to-do",
      description: "Proposes a new to-do for the owner to approve.",
      group: "proposals",
      sensitivity: "low",
      readOnly: false,
      defaultEnabled: true,
      enabled: true,
      approval: "each",
    },
  ],
}

type AccessTool = GateAssistantAccessView["tools"][number]

/** The tool that proposes emails, off until the owner turns it on. */
export const emailTool: AccessTool = {
  name: "propose_email",
  title: "Propose an email",
  description: "Proposes a new plain-text email for the owner to approve.",
  group: "proposals",
  sensitivity: "sensitive",
  readOnly: false,
  defaultEnabled: false,
  enabled: false,
  approval: "each",
  rulesAllowed: true,
}

/** What the gate suggests while no email rules are signed. */
export const suggestedEmailRules: GateAssistantEmailRules = {
  business: "known_address",
  holdSensitive: true,
  perDay: 10,
  allow: [],
  ask: [],
}

/** The email tool offered, with no rules signed yet. */
export const emailView: GateAssistantAccessView = {
  ...accessView,
  emailRules: suggestedEmailRules,
  tools: [...accessView.tools, emailTool],
}

export const signedEmailRules: GateAssistantEmailRules = {
  business: "ask",
  holdSensitive: false,
  perDay: 5,
  allow: ["billing@example.invalid"],
  ask: ["rival.example.invalid"],
}

/** The email tool on under rules the owner signed. */
export const signedEmailView: GateAssistantAccessView = {
  ...accessView,
  emailRules: signedEmailRules,
  table: { tools: [], email: signedEmailRules },
  tools: [
    ...accessView.tools,
    { ...emailTool, enabled: true, approval: "rules" },
  ],
}

/** The table the view signs as it stands. */
export const accessTable: GateAssistantAccess = {
  tools: [
    { name: "approvals_waiting", enabled: true },
    { name: "things_list", enabled: true },
    { name: "calendar_events", enabled: false },
    { name: "messages_read", enabled: false },
    { name: "propose_things_todo", enabled: true, approval: "each" },
  ],
}

/** The gate's prepare answer for `accessTable`: hash and challenge from Python hashlib. */
export const accessPrepared: GateAssistantAccessPrepared = {
  id: "ctl-9",
  purpose: "policy.set",
  target: "assistant-access",
  payloadHash:
    "dc51d40410513e049ceda8b7690c463240134aa1daf5be2c5bc1d4c6507eb155",
  nonce: "N".repeat(43),
  challenge: "NomeEFmtkD1kCCm2F98-NeA_xGH_Xvg4LJMZCl5v2q8",
  table: accessTable,
}
