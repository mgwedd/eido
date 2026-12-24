import type { DatabaseSync } from "node:sqlite"
import type { GateAssistantEmailRules } from "@eido/schemas"
import type { Handler } from "../http"
import type { MailSender } from "../mail-senders"
import type { Policy } from "../policy"
import type { WithheldReason } from "./answers"
import type { AssistantWork } from "./work"

// What the remote assistant's tools share: what a call gets and what it answers.

/** How a proposal tool's proposals are approved (ADR 0019); `each` unless the owner signed another. */
export type ProposalApproval = "each" | "policy" | "auto" | "rules"

export type AssistantContext = {
  db: DatabaseSync
  policy: Policy
  /** The gate's data-plane handler; reads are synthetic GETs against it. */
  dataPlane: Handler
  notifyPending?: () => void
  /** Runs an approved intent; an auto intent proposed under `policy` runs through it. */
  execute?: (id: string) => Promise<unknown>
  /** This call's approval mode, from the signed access table; `each` when absent. */
  approval?: ProposalApproval
  /**
   * This tool as the owner's signed table grants it at the moment of asking, with the email rules
   * when they are on; undefined once it is off.
   */
  grantNow?: () =>
    | { approval: ProposalApproval; emailRules?: GateAssistantEmailRules }
    | undefined
  /** The accounts an email can be sent from now; absent, none can. */
  mailSenders?: () => Promise<readonly MailSender[]>
  /** The work channel to core (#1337); absent, a tool that needs core fails. */
  work?: AssistantWork
  now: () => number
}

export type ToolResult =
  | { outcome: "ok"; value: Record<string, unknown> }
  | { outcome: "refused" | "failed"; message: string }
  /** The remote client sees one fixed text; the reason goes only to the local audit. */
  | { outcome: "withheld"; reason: WithheldReason }
