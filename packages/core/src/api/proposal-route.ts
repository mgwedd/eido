import { randomUUID } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import { GateUnconfirmedError } from "@eido/gate"
import type { AppleClient, IntentClient } from "@eido/gate"
import type { CoreApiProposalResponse } from "@eido/schemas"
import type { AppleCalendarSelection } from "../connectors/apple-calendar/config"
import { abortable } from "../inference/abortable"
import type { InferenceQueue } from "../inference/queue"
import type { PromptMemories } from "../memory/prompt"
import type { ProposalLimiter } from "../propose/limiter"
import { proposeIntents } from "../propose/propose"
import type { ProposalResult, ProposedIntent } from "../propose/propose"
import type { EmailConnectorChoice } from "../propose/email-connectors"
import type { ThingsListReader } from "../propose/things-list"
import { activityHref } from "./reply-draft-route"

// POST /proposals (#957): the owner's own words in, intents proposed to the gate. The request is
// about no document, so the model reads only the request text, the owner's todos and calendar
// events, and, when the Apple connector is configured, the Apple calendars and reminder lists
// it may name (`apple.event_create`, `apple.reminder_create`). Every intent goes to the gate for
// the owner's approval like any other; nothing here runs a write.

export const PROPOSALS_PATH = "/proposals"

export interface ProposalRouteDeps {
  /** eido-data.db: the Things and calendar index, the context packs and `proposal_failures`. */
  db: DatabaseSync
  gate: Pick<IntentClient, "propose">
  queue: () => Promise<InferenceQueue>
  limiter: ProposalLimiter
  /** Context budget for the request's pack, in estimated tokens. Read per call: it can depend on the model. */
  budgetTokens: () => number
  charsPerToken: number
  maxIntentsPerRequest: number
  /**
   * Set when the Apple connector is configured (`EIDO_APPLE_CALENDARS`): the Helper read client
   * and the calendars the owner exposed. Unset: no Apple write kind is offered.
   */
  apple?: {
    client: Pick<
      AppleClient,
      "listCalendars" | "listReminderLists" | "listReminders"
    >
    selection: AppleCalendarSelection
  }
  /**
   * The mail connectors the owner can send from (see `ProposeDeps.emailConnectors`). Unset: an
   * email is proposed with no connector named, and the gate decides.
   */
  emailConnectors?: () => Promise<readonly EmailConnectorChoice[]>
  /** The Things projects and areas a new to-do may go in (see `ProposeDeps.things`). */
  things?: ThingsListReader
  now?: () => Date
  /** The owner's IANA time zone. Read per call: the owner travels. */
  timezone: () => Promise<string>
}

/** Proposes intents for the owner's request text (from a validated `CoreApiProposalRequest`). */
export type ProposalOutcome =
  | { limited: true }
  | { limited: false; unknownConnector: true }
  | { limited: false; unknownConnector?: false; body: CoreApiProposalResponse }

/**
 * What the owner picked after a `needs_connector` or `needs_choice` answer: the mail connector, and
 * the Apple calendar and reminder list, and the Things list (`CoreApiProposalRequest.picks`).
 */
export interface ProposalPicks {
  connector?: string
  appleCalendar?: string
  appleReminderList?: string
  thingsList?: string
}

export interface ProposerOptions {
  /** The owner said the text aloud, so whatever it proposes waits for them. */
  spoken?: boolean
  /**
   * A stopped request proposes nothing more. What the gate had accepted by then stays there, so the
   * request ends with those intents; with none it rejects with the signal's reason.
   */
  signal?: AbortSignal
  /** Given for the owner's own request alone (`ProposeDeps.memory`). */
  memory?: PromptMemories
}

export type Proposer = (
  text: string,
  picks?: ProposalPicks,
  options?: ProposerOptions
) => Promise<ProposalOutcome>

/** `gate` that refuses to be asked once `signal` aborts. */
function untilStopped(
  gate: Pick<IntentClient, "propose">,
  signal: AbortSignal
): Pick<IntentClient, "propose"> {
  return {
    propose: async (...args) => {
      signal.throwIfAborted()
      return gate.propose(...args)
    },
  }
}

export function createProposer(deps: ProposalRouteDeps): Proposer {
  return async (text, picks = {}, { spoken = false, signal, memory } = {}) => {
    const { connector, appleCalendar, appleReminderList, thingsList } = picks
    if (connector !== undefined) {
      const choices = (await deps.emailConnectors?.()) ?? []
      if (!choices.some((choice) => choice.connector === connector))
        return { limited: false, unknownConnector: true }
    }
    const queue = await deps.queue()
    const accepted: ProposedIntent[] = []
    const result: ProposalResult = await proposeIntents(
      {
        id: `proposal-${randomUUID()}`,
        text,
        spoken,
        ...(connector === undefined ? {} : { emailConnector: connector }),
        ...(appleCalendar === undefined ? {} : { appleCalendar }),
        ...(appleReminderList === undefined ? {} : { appleReminderList }),
        ...(thingsList === undefined ? {} : { thingsList }),
      },
      {
        db: deps.db,
        queue: signal === undefined ? queue : abortable(queue, signal),
        gate:
          signal === undefined ? deps.gate : untilStopped(deps.gate, signal),
        limiter: deps.limiter,
        config: {
          budgetTokens: deps.budgetTokens(),
          maxIntentsPerRequest: deps.maxIntentsPerRequest,
          charsPerToken: deps.charsPerToken,
        },
        ...(deps.apple === undefined ? {} : { apple: deps.apple }),
        ...(deps.things === undefined ? {} : { things: deps.things }),
        ...(deps.emailConnectors === undefined
          ? {}
          : { emailConnectors: deps.emailConnectors }),
        ...(memory === undefined ? {} : { memory }),
        ...(deps.now === undefined ? {} : { now: deps.now }),
        timezone: await deps.timezone(),
        onProposed: (intent) => accepted.push(intent),
      }
    ).catch((error: unknown) => {
      // Only the stop itself ends it well. When the gate gave no clear answer, one more may have run
      // than the ones it accepted.
      const cause = error instanceof GateUnconfirmedError ? error.cause : error
      if (signal?.aborted !== true || accepted.length === 0) throw error
      if (cause !== signal.reason) throw error
      return {
        status: "proposed",
        intents: accepted,
        retried: false,
        limited: 0,
      }
    })
    if (result.status === "rate_limited") return { limited: true }
    const { status } = result
    const body: CoreApiProposalResponse = {
      status,
      intents: result.intents.map((intent) => ({
        intentId: intent.intentId,
        kind: intent.kind,
        ...(intent.title === undefined ? {} : { title: intent.title }),
        tier: intent.tier,
        state: intent.status,
        activityHref: activityHref(intent.intentId),
        ...(intent.reason === undefined ? {} : { reason: intent.reason }),
      })),
      ...(result.reason === undefined ? {} : { reason: result.reason }),
      ...(result.connectors === undefined
        ? {}
        : { connectors: result.connectors }),
      ...(result.choice === undefined ? {} : { choice: result.choice }),
    }
    return { limited: false, body }
  }
}
