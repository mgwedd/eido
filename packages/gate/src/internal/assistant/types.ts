import type { DatabaseSync } from "node:sqlite"
import type { GateAccessRules } from "@eido/schemas"
import type { Handler } from "../http"
import type { MailSender } from "../mail-senders"
import type { Policy } from "../policy"
import type { AssistantWork } from "./work"

// What the remote assistant's tools share: what a call gets and what it answers.

/** How the old access table had a tool's proposals approved (ADR 0019). */
export type ProposalApproval = "each" | "policy" | "auto" | "rules"

export type AssistantContext = {
  db: DatabaseSync
  policy: Policy
  /** Who is asking: one connection is one party of the owner's access rules (ADR 0023). */
  party: string
  /**
   * The rules in force, read each time they are asked for: a line the owner closes while a call is
   * running holds for the rest of that call.
   */
  layers: () => readonly GateAccessRules[]
  /** The gate's data-plane handler; reads are synthetic GETs against it. */
  dataPlane: Handler
  notifyPending?: () => void
  /** Runs an approved intent, for a step the rules let go without asking. */
  execute?: (id: string) => Promise<unknown>
  /** The accounts an email can be sent from now; absent, none can. */
  mailSenders?: () => Promise<readonly MailSender[]>
  /** The work channel to core (#1337); absent, a tool that needs core fails. */
  work?: AssistantWork
  now: () => number
}

/** Why an answer did not reach the remote client; written to the local audit only. */
export type WithheldReason =
  | "too_long"
  | "address"
  | "mail_header"
  | "sensitive"
  | "verbatim"
  | "no_match"
  | "declined"
  | "not_open"

export type ToolResult =
  | { outcome: "ok"; value: Record<string, unknown> }
  | { outcome: "refused" | "failed"; message: string }
  /** The remote client sees one fixed text; the reason goes only to the local audit. */
  | { outcome: "withheld"; reason: WithheldReason }
