import type { DatabaseSync } from "node:sqlite"
import type { AccessState } from "../access/layers"
import type { StepRules } from "../decisions/places"
import type { Handler } from "../http"
import type { MailSender } from "../mail-senders"
import type { MessagesReader } from "../messages/reader-client"
import type { Policy } from "../policy"
import type { RequestKey } from "../request-keys"
import type { Args } from "./args"
import type { AssistantWork } from "./work"

// What the remote assistant's tools share: what a call gets and what it answers.

/** The owner's rules in force: the layers every reading and step is decided by. */
export type AccessNow = Pick<StepRules, "layers" | "carried"> &
  Pick<AccessState, "carriedOver" | "off">

/** One call of a group (group.ts). */
export type GroupCall = {
  tool: string
  /** The tool's own arguments with the key, as a client sends them for a single call. */
  args: Args
}

export type AssistantContext = {
  db: DatabaseSync
  policy: Policy
  /** Who is asking: one connection is one party of the owner's access rules (ADR 0023). */
  party: string
  /**
   * The rules in force, read each time they are asked for: a line the owner closes while a call is
   * running holds for the rest of that call.
   */
  access: () => AccessNow
  /** The gate's data-plane handler; reads are synthetic GETs against it. */
  dataPlane: Handler
  notifyPending?: () => void
  /** Runs an approved intent, for a step the rules let go without asking. */
  execute?: (id: string) => Promise<unknown>
  /** The accounts an email can be sent from now; absent, none can. */
  mailSenders?: () => Promise<readonly MailSender[]>
  /** Reads the conversations a text can go to; absent, none can. */
  messages?: MessagesReader
  /** The work channel to core (#1337); absent, a tool that needs core fails. */
  work?: AssistantWork
  now: () => number
  /** The tools on offer whose answers this call may gather, for a tool that does. */
  gathers?: readonly string[]
  /** The name the client gave the proposal this call makes (request-key.ts). */
  requestKey?: RequestKey
  /** Until when, for all calls of one group together, a proposal that runs is waited for. */
  waitUntil?: number
  /** Makes each of these calls as it would be made by itself; only for the tool that groups them. */
  callEach?: (calls: readonly GroupCall[]) => Promise<ToolResult[]>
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

/**
 * The one answer for whatever eido will not do for a party, whether a rule, a connector or a limit
 * of eido's stands in the way. A reason would say what the owner closed, and for whom.
 */
export const NOT_FOR_YOU: Extract<ToolResult, { message: string }> = {
  outcome: "refused",
  message:
    "eido cannot do this for you. Do not try it another way: ask the owner.",
}
