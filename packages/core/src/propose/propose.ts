import type { DatabaseSync } from "node:sqlite"
import { GateRequestError } from "@eido/gate"
import type { AppleClient, IntentClient, IntentState, Tier } from "@eido/gate"
import { MODEL_INTENT_KINDS } from "@eido/schemas"
import type { GateIntentInjection, Intent } from "@eido/schemas"
import {
  APPLE_CALENDAR_CONNECTOR,
  appleEventDetails,
  isAppleEventId,
} from "../connectors/apple-calendar/sync"
import { loadAppleTargets } from "../connectors/apple/targets"
import type {
  AppleApp,
  AppleTargets,
  AppleTargetsRequest,
} from "../connectors/apple/targets"
import { renderAppleTargetsBlock } from "../context/apple-targets"
import { assembleContext } from "../context/assemble"
import {
  listMatchingReminders,
  renderRemindersBlock,
} from "../context/reminders"
import { listOpenTodos, renderTodosBlock } from "../context/todos"
import { listMatchingEvents, renderEventsBlock } from "../context/events"
import type { EventLine } from "../context/events"
import {
  APPLE_EVENT_CREATE_KIND,
  APPLE_EVENT_UPDATE_KIND,
  APPLE_REMINDER_COMPLETE_KIND,
  APPLE_REMINDER_CREATE_KIND,
  asksForEvent,
  ID_DEPENDENT_THINGS_KINDS,
  namesEventCreation,
  namesReminderCompletion,
  namesReminderCreation,
  selectTools,
} from "../context/tools"
import { chooseOption } from "../choice/choose"
import type { ChoiceOption } from "../choice/choose"
import { PromptTooLargeError } from "../inference/errors"
import { fence, INJECTION_REASONS, toMaterial } from "../inference/fence"
import type { PromptPart } from "../inference/fence"
import type { InferenceQueue } from "../inference/queue"
import type { ToolDef } from "../inference/types"
import {
  NO_MEMORIES,
  memoryBlock,
  memoryBudget,
  noteUsed,
} from "../memory/prompt"
import type { PromptMemories } from "../memory/prompt"
import { stillKnown } from "../memory/known"
import { wishesOf } from "../memory/wishes"
import { carryAppleDetails, checkReply } from "./check"
import type { AppleUpdateTarget } from "./check"
import { draftBounds, withBareRecipients } from "./draft-recipients"
import { isEmailKind } from "./email-connectors"
import type { EmailConnectorChoice } from "./email-connectors"
import { emptyContextPack } from "./empty-pack"
import { onOwnersTime } from "./owners-times"
import { pinThingsList, thingsListFor } from "./things-list"
import type { ThingsListReader } from "./things-list"
import { recordProposalFailure } from "./failure-log"
import type { ProposalLimiter } from "./limiter"
import { unconfirmedOnceTaken } from "./unconfirmed"
import {
  buildProposalRequest,
  referableMessages,
  type ProposalFailure,
} from "./prompt"

// Plain language in, proposed intents out. Core only proposes: every intent goes to the gate's
// intent API, which validates, canonicalizes, hashes and tiers it and stores it for approval.
// Nothing here calls a connector or an executor.

export interface ProposalRequest {
  /** The caller's id for this request; it goes into the rejection log. */
  id: string
  /** The owner's words: the trusted part of the prompt. */
  text: string
  /**
   * sha256 of the document the request is about; the context pack is built from it. Absent for a
   * request about no document ("remind me to call Cleo"): the pack is then empty, and a reply
   * draft, which needs a seed, is refused.
   */
  seed?: string
  /**
   * The only kinds this request may propose, in place of the kinds `selectTools` picks from the
   * text. A caller that offers one kind (the draft-reply route offers `email.draft`) gets nothing
   * else: any other kind in the reply fails the check as `kind_not_offered`.
   */
  kinds?: readonly Intent["kind"][]
  /** The connector pinned on every proposed intent, overriding any the model named. */
  connector?: string
  /**
   * The mail connector the owner picked for a fresh email. It is pinned on every proposed
   * `email.draft` and `email.send`. Without it, a request that proposes an email goes to the only
   * enabled mail connector (`deps.emailConnectors`), or, with two or more, to the one the local
   * model picks from that list (`chooseOption`); when it is unsure the request is answered
   * `needs_connector` before anything reaches the gate. A pick outside the list is answered
   * `needs_connector` too. Ignored when `connector` is set.
   */
  emailConnector?: string
  /**
   * The Apple calendar the owner picked for the events the request proposes, and the reminder list
   * for its reminders: ids from an earlier `needs_choice` answer. Each is pinned on every proposed
   * `apple.event_create` (`calendarId`) or `apple.reminder_create` (`listId`). Without one, a
   * request with two or more writable calendars or lists goes to the one the local model picks
   * (`chooseOption`); when it is unsure the request is answered `needs_choice` before anything
   * reaches the gate. A pick outside the Helper's list asks again.
   */
  appleCalendar?: string
  appleReminderList?: string
  /**
   * The Things list the owner picked for the to-dos the request proposes, from an earlier
   * `needs_choice` answer: `inbox`, or `project:` or `area:` and an id Things listed. It is set on
   * every proposed `things.add_todo`. Without it the to-do goes in the list the local model picks,
   * the Inbox unless the request points to a project or area; when it is unsure the request is
   * answered `needs_choice`. A pick outside the current lists asks again.
   */
  thingsList?: string
  /**
   * A reply draft: each `email.draft` must go only to the seed's sender or a participant of the
   * seed's thread, carry no bcc, and reply only to the seed. A draft that breaks this fails the
   * check like any other bad reply.
   */
  replyDraft?: boolean
  /** The owner said `text` aloud: the gate keeps each intent waiting for them. */
  spoken?: boolean
}

/** What the owner is asked to pick when the request does not settle an Apple calendar or list, or a Things list. */
export interface ListChoiceAsk {
  target: "apple_calendar" | "apple_reminder_list" | "things_list"
  options: ChoiceOption[]
}

/** From configuration. */
export interface ProposeConfig {
  /** The context budget for `propose` (`ContextBudgets.propose`), in estimated tokens. */
  budgetTokens: number
  /** Intents past this many in one reply are dropped and counted in `limited`. */
  maxIntentsPerRequest: number
  /** Characters per estimated token, as configured for the model client. */
  charsPerToken: number
}

export interface ProposeDeps {
  /** eido-data.db: the index, the context packs and `proposal_failures`. */
  db: DatabaseSync
  queue: InferenceQueue
  /** The gate's intent API (`createIntentClient` from `@eido/gate`). */
  gate: Pick<IntentClient, "propose">
  /** Holds `maxProposalsPerHour` (`createProposalLimiter`). */
  limiter: ProposalLimiter
  config: ProposeConfig
  /**
   * Set when the Apple connector is configured: the read client and the calendars the owner
   * exposed. Without it no Apple create kind is offered, since the model could not name a
   * calendar or list (#948), nor `apple.reminder_complete`, since it could not name a reminder
   * (#956).
   */
  apple?: {
    client: AppleTargetsRequest["client"] & Pick<AppleClient, "listReminders">
    selection?: AppleTargetsRequest["selection"]
  }
  /**
   * The mail connectors the owner can send from: configured and not disconnected. The gate refuses
   * an email intent that names no connector when two of them are enabled (`ambiguous_operation`),
   * so a request that proposes an email is pinned to the only one, or asks the owner to pick.
   * Without it nothing is pinned and the gate decides.
   */
  emailConnectors?: () => Promise<readonly EmailConnectorChoice[]>
  /**
   * The Things projects and areas a new to-do may go in (#1266). Without it every to-do goes in the
   * Inbox, and any project or area the reply named is dropped.
   */
  things?: ThingsListReader
  /** False for a try: neither the context pack nor a failure is kept. */
  store?: boolean
  /**
   * What the owner told eido about how they like things. Its wishes about writing and times shape
   * what is proposed (`wishesOf`). A reply is written again without them when one was deleted or
   * changed before it reached the gate.
   */
  memory?: PromptMemories
  /** Hears each intent the gate stored, as it does: a caller that stops the request still knows. */
  onProposed?: (intent: ProposedIntent) => void
  now?: () => Date
  /** The owner's IANA time zone, read for this request: the clock its dates and times are on. */
  timezone: string
}

export interface ProposedIntent {
  intentId: string
  /** The kind of the intent the gate stored, never the model's words. */
  kind: Intent["kind"]
  /** The title of a to-do, reminder or event the intent adds or renames. */
  title?: string
  status: IntentState
  tier: Tier
  /** The gate's reason when policy refused the intent (state rejected), e.g. `connector_disabled`. */
  reason?: string
}

export interface ProposalResult {
  status:
    | "proposed"
    | "empty"
    | "rejected"
    | "refused"
    | "rate_limited"
    | "needs_connector"
    | "needs_choice"
  intents: ProposedIntent[]
  retried: boolean
  /** Intents dropped because the reply held more than `maxIntentsPerRequest`. */
  limited: number
  /**
   * Code-built: why the request was refused, rejected or rate limited. With `proposed`, the app that
   * could not be read, so the part of the request that needs it is missing.
   */
  reason?: string
  /** With `needs_connector`: the mail connectors to pick from. Nothing was proposed. */
  connectors?: EmailConnectorChoice[]
  /** With `needs_choice`: what the owner is asked to pick, and the Helper's options. Nothing was proposed. */
  choice?: ListChoiceAsk
  /** The model's own words (its reason for proposing nothing). Never part of what the owner approves. */
  modelNote?: string
}

/** What a to-do, reminder or event intent calls its item; mail and files have no title to give. */
function intentTitle(intent: Intent): string | undefined {
  return "title" in intent.args ? intent.args.title || undefined : undefined
}

/** The reason of a request that lacks an action, or a part of one, because an app could not be read. */
const unreadReason = (
  apps: readonly AppleApp[]
): Pick<ProposalResult, "reason"> =>
  apps.length === 0
    ? {}
    : { reason: `${[...apps].sort().join("_and_")}_unread` }

/** Every intent kind a model may write as a write verb, so `selectTools` picks the kinds a request may propose. */
const INTENT_TOOLS: ToolDef[] = MODEL_INTENT_KINDS.map((name) => ({
  type: "function",
  function: { name },
}))

/** A gate refusal of the intent at `index`, with its field paths moved under `$.intents[index]`. */
function gateFailures(
  error: GateRequestError,
  index: number
): ProposalFailure[] {
  const at = `$.intents[${String(index)}]`
  if (error.errors.length === 0) return [{ code: error.code, path: at }]
  return error.errors.map((e) => ({
    code: error.code,
    path: `${at}${e.replace(/: [\s\S]*$/, "").replace(/^\$/, "")}`,
  }))
}

/**
 * What `fence` found in the pack's members and in the fenced blocks added to the prompt (the
 * Todos, Events, Apple reminders and Apple targets blocks, whose titles come from Things and
 * the calendars), for the gate's
 * approval card: every reason anything was flagged for, in the fence's fixed order. Absent when
 * nothing was flagged, so a proposal from clean material carries no flag.
 */
function injectionFlag(
  pack: {
    members: readonly {
      injectionSuspected: boolean
      injectionReasons: readonly string[]
    }[]
  },
  blocks: readonly PromptPart[]
): { injection?: GateIntentInjection } {
  const found = [
    ...pack.members
      .filter((m) => m.injectionSuspected)
      .map((m) => m.injectionReasons),
    ...blocks.flatMap((part) =>
      typeof part !== "string" && part.injectionSuspected ? [part.reasons] : []
    ),
  ]
  if (found.length === 0) return {}
  const reasons = INJECTION_REASONS.filter((reason) =>
    found.some((r) => r.includes(reason))
  )
  return { injection: { reasons } }
}

/** Calendar kinds that name an existing event by its uid: Proton invitation operations. */
const ID_DEPENDENT_CALENDAR_KINDS: ReadonlySet<string> = new Set([
  "calendar.edit",
  "calendar.delete",
])

/**
 * The Apple events the Events block offers for `apple.event_update`, with the location and notes
 * the calendar holds for each. Only the events `listMatchingEvents` marked updatable, and only
 * while the index still has their details and last-modified time: an event whose details or
 * last-modified time are unknown is never offered.
 */
function appleUpdateTargets(
  db: DatabaseSync,
  events: readonly EventLine[]
): AppleUpdateTarget[] {
  return events.flatMap((e): AppleUpdateTarget[] => {
    if (e.appleUpdate !== true || e.calendarId === undefined) return []
    const details = appleEventDetails(db, e.calendarId, e.uid)
    return details?.known === true && details.modifiedAt !== null
      ? [
          {
            id: e.uid,
            calendarId: e.calendarId,
            location: details.location,
            notes: details.notes,
            modifiedAt: details.modifiedAt,
          },
        ]
      : []
  })
}

/** The recipients and subject of the reply's mail intents: what the mail connector choice rests on. */
function mailMaterial(intents: readonly Intent[]): PromptPart[] {
  const lines = intents.flatMap((intent) => {
    if (intent.kind !== "email.draft" && intent.kind !== "email.send") return []
    const { to, cc, subject } = intent.args
    return [
      [
        `${intent.kind} to: ${to.join(", ")}`,
        ...(cc === undefined || cc.length === 0
          ? []
          : [`cc: ${cc.join(", ")}`]),
        `subject: ${subject}`,
      ].join("\n"),
    ]
  })
  return lines.length === 0
    ? []
    : [fence(toMaterial(lines.join("\n\n"), { source: "assistant" }))]
}

/**
 * The mail connector for the reply's email intents, through the shared closed-set choice: the
 * owner's pick, the only connector, or the local model's suggestion when it names one of the
 * owner's connectors. `"ask"` when the owner must pick. A request pinned to one connector, a reply
 * with no email intent, or no known connector needs no choice: the gate decides.
 */
async function emailConnectorFor(
  request: ProposalRequest,
  choices: readonly EmailConnectorChoice[],
  intents: readonly Intent[],
  queue: InferenceQueue
): Promise<{ connector?: string } | "ask"> {
  if (request.connector !== undefined) return {}
  const mail = intents.filter((intent) => isEmailKind(intent.kind))
  if (mail.length === 0) return {}
  const outcome = await chooseOption(
    {
      question:
        "Which of the owner's mail accounts should send this email? Pick one only when the owner's request or the email clearly points to it (for example \"from my proton\").",
      request: request.text,
      material: mailMaterial(mail),
      options: choices.map((c) => ({ value: c.connector, label: c.label })),
      ...(request.emailConnector === undefined
        ? {}
        : { picked: request.emailConnector }),
    },
    queue
  )
  switch (outcome.status) {
    case "chosen":
      return { connector: outcome.value }
    case "ask":
      return "ask"
    case "none":
      return {}
  }
}

/** The titles and times of the reply's Apple events, or the titles of its reminders: what the choice rests on. */
function appleMaterial(intents: readonly Intent[]): PromptPart[] {
  const lines = intents.flatMap((intent) => {
    if (intent.kind === "apple.event_create")
      return [
        `event: ${intent.args.title}\nstart: ${intent.args.start}\nend: ${intent.args.end}`,
      ]
    if (intent.kind === "apple.reminder_create")
      return [`reminder: ${intent.args.title}`]
    return []
  })
  return lines.length === 0
    ? []
    : [fence(toMaterial(lines.join("\n\n"), { source: "assistant" }))]
}

/**
 * The Apple calendar and reminder list for the reply's create intents, through the shared
 * closed-set choice: the owner's pick, the only writable one, or the local model's suggestion when
 * it names one of the Helper's. Calendars are settled before lists; `ask` names the first the
 * owner must pick, with the Helper's options. A reply with no create intent, or a kind with no
 * list read, needs no choice: the check already held the ids to the Helper's lists.
 */
async function appleTargetsFor(
  request: ProposalRequest,
  targets: AppleTargets,
  intents: readonly Intent[],
  queue: InferenceQueue
): Promise<{ calendarId?: string; listId?: string } | ListChoiceAsk> {
  const pins: { calendarId?: string; listId?: string } = {}
  const wants = [
    {
      kind: "apple.event_create",
      target: "apple_calendar",
      available: targets.calendars,
      picked: request.appleCalendar,
      question:
        "Which of the owner's Apple calendars should this event go on? Pick one only when the owner's request clearly points to it (for example \"on my work calendar\").",
    },
    {
      kind: "apple.reminder_create",
      target: "apple_reminder_list",
      available: targets.reminderLists,
      picked: request.appleReminderList,
      question:
        "Which of the owner's Apple reminder lists should this reminder go on? Pick one only when the owner's request clearly points to it (for example \"on my groceries list\").",
    },
  ] as const
  for (const want of wants) {
    const own = intents.filter((intent) => intent.kind === want.kind)
    if (own.length === 0) continue
    const outcome = await chooseOption(
      {
        question: want.question,
        request: request.text,
        material: appleMaterial(own),
        options: want.available.map((t) => ({ value: t.id, label: t.title })),
        ...(want.picked === undefined ? {} : { picked: want.picked }),
      },
      queue
    )
    if (outcome.status === "ask")
      return { target: want.target, options: outcome.options }
    if (outcome.status === "chosen")
      if (want.target === "apple_calendar") pins.calendarId = outcome.value
      else pins.listId = outcome.value
  }
  return pins
}

/** The intent on the Apple calendar or list the choice settled; any other intent as it is. */
function pinAppleTarget(
  intent: Intent,
  pins: { calendarId?: string; listId?: string }
): Intent {
  if (intent.kind === "apple.event_create" && pins.calendarId !== undefined)
    return { ...intent, args: { ...intent.args, calendarId: pins.calendarId } }
  if (intent.kind === "apple.reminder_create" && pins.listId !== undefined)
    return { ...intent, args: { ...intent.args, listId: pins.listId } }
  return intent
}

function validConfig(config: ProposeConfig): void {
  const max = config.maxIntentsPerRequest
  if (!Number.isInteger(max) || max < 1)
    throw new RangeError(
      "maxIntentsPerRequest must be an integer of at least 1"
    )
}

/**
 * Turn a plain-language request into proposed intents: select the kinds the request may propose,
 * build a context pack from the seed, generate under the intent-result schema, check the reply and
 * submit each intent to the gate with `origin: "reactive"`. A failed reply (schema, kind,
 * reference or gate refusal) is retried once with a note naming the failures; a second failure
 * rejects the request and writes a `proposal_failures` row. So is a reply with a time that is not on
 * the owner's clock (`onOwnersTime`), but a second one stands. Rejects with
 * GateUnconfirmedError when it is not known whether the gate has a proposal, or when it fails after
 * the gate took one.
 */
export const proposeIntents = (
  request: ProposalRequest,
  deps: ProposeDeps
): Promise<ProposalResult> =>
  unconfirmedOnceTaken(deps.gate, (gate) => run(request, { ...deps, gate }))

async function run(
  request: ProposalRequest,
  deps: ProposeDeps
): Promise<ProposalResult> {
  validConfig(deps.config)
  const base = { intents: [], retried: false, limited: 0 }
  if (!deps.limiter.tryAcquire())
    return { ...base, status: "rate_limited", reason: "max_proposals_per_hour" }

  const now = deps.now?.() ?? new Date()
  const { timezone } = deps
  const picked =
    request.kinds === undefined
      ? selectTools({ text: request.text, task: "propose" }, INTENT_TOOLS).map(
          (tool) => tool.function.name
        )
      : [...new Set(request.kinds)].sort()
  // The Todos block exists only when an id-dependent kind is offered. A to-do intent needs an id
  // the model was shown, so with no matching to-do those kinds are not offered at all. Nor are
  // they when the two best matches are equally good: the model would pick one of them (#758).
  const listed = picked.some((k) => ID_DEPENDENT_THINGS_KINDS.has(k))
    ? listOpenTodos(deps.db, request.text)
    : { todos: [], matched: 0, ambiguous: false }
  const todos = listed.ambiguous ? { todos: [], matched: 0 } : listed
  // The Events block exists only when a calendar kind is offered, so the model can name an event
  // by its uid. Ambiguous matches get no block, as for to-dos.
  const matching = picked.some(
    (k) => k.startsWith("calendar.") || k === APPLE_EVENT_UPDATE_KIND
  )
    ? listMatchingEvents(deps.db, request.text, now, timezone)
    : { events: [], matched: 0, ambiguous: false }
  const events = matching.ambiguous ? { events: [], matched: 0 } : matching
  // When the request names an indexed event, the uid-dependent calendar kinds are offered only if
  // the best match is one they can act on: they are Proton invitation operations, and an Apple
  // Calendar event is read-only. Otherwise the model can only decline, instead of proposing an
  // intent the check refuses. With no matching event they stay offered: the uid may come from an
  // invitation in the pack.
  const best = events.events[0]
  const readOnlyTarget =
    matching.ambiguous || best?.source === APPLE_CALENDAR_CONNECTOR
  // `apple.event_update` is the Apple counterpart: offered only when the best match is an Apple
  // event the Helper will write (no attendees, not recurring) and whose location and notes core
  // knows, so it can carry them (#785). Anything else, including no match at all, offers no Apple
  // write kind: the model cannot name an event the block did not list.
  const updateTargets =
    best?.appleUpdate === true ? appleUpdateTargets(deps.db, events.events) : []
  const appleUpdate = updateTargets.length > 0
  // `apple.reminder_complete` names a reminder the Reminders block listed (#956). Reading them asks
  // EventKit, so it happens only when the kind is picked and the Apple connector is configured; like
  // to-dos, nothing is offered when no reminder matched or the two best matches tie.
  const listedReminders =
    deps.apple !== undefined && picked.includes(APPLE_REMINDER_COMPLETE_KIND)
      ? await listMatchingReminders({
          client: deps.apple.client,
          text: request.text,
          now,
        })
      : { reminders: [], matched: 0, ambiguous: false, unread: false }
  const reminders = listedReminders.ambiguous
    ? { reminders: [], matched: 0 }
    : listedReminders
  const reminderComplete = reminders.reminders.length > 0
  // The create kinds name a calendar or reminder list the Helper listed. A request that only
  // changes an event the model can update is not offered a create beside it, so the event is not
  // added twice. Nor is a request that only finishes a reminder, whether or not one matched: with
  // no reminder to complete the model can only decline, not add a reminder for what is done.
  // Reading the lists asks EventKit, so it happens only when a create kind is picked.
  const wantsEvent =
    picked.includes(APPLE_EVENT_CREATE_KIND) &&
    !(appleUpdate && !namesEventCreation(request.text))
  const wantsList =
    picked.includes(APPLE_REMINDER_CREATE_KIND) &&
    !(
      namesReminderCompletion(request.text) &&
      !namesReminderCreation(request.text)
    )
  const appleTargets =
    deps.apple === undefined || !(wantsEvent || wantsList)
      ? { calendars: [], reminderLists: [], unread: [] }
      : await loadAppleTargets({
          ...deps.apple,
          want: { calendars: wantsEvent, reminderLists: wantsList },
        })
  // Two reminders that match equally well are why none was offered, whatever else was not read.
  const missesReminder = listedReminders.unread && !listedReminders.ambiguous
  const unread = [
    ...new Set<AppleApp>([
      ...appleTargets.unread,
      ...(missesReminder ? (["reminders"] as const) : []),
    ]),
  ]
  // A request that came to something names only an app whose part it asks for in so many words and
  // that nothing offered could carry out: "add lunch to my calendar and remind me to call Cleo".
  const unreadPart = unread.filter((app) =>
    app === "calendar"
      ? asksForEvent(request.text)
      : (missesReminder && !reminderComplete) ||
        (appleTargets.unread.includes(app) &&
          namesReminderCreation(request.text))
  )
  const kinds = picked.filter(
    (k) =>
      !(todos.todos.length === 0 && ID_DEPENDENT_THINGS_KINDS.has(k)) &&
      !(readOnlyTarget && ID_DEPENDENT_CALENDAR_KINDS.has(k)) &&
      !(k === APPLE_EVENT_UPDATE_KIND && !appleUpdate) &&
      !(k === APPLE_REMINDER_COMPLETE_KIND && !reminderComplete) &&
      !(k === APPLE_EVENT_CREATE_KIND && appleTargets.calendars.length === 0) &&
      !(
        k === APPLE_REMINDER_CREATE_KIND &&
        appleTargets.reminderLists.length === 0
      )
  )
  const pin =
    request.connector === undefined ? {} : { connector: request.connector }
  // The mail connectors an email intent may be sent from, settled after the reply is checked.
  const mailChoices =
    request.connector === undefined && kinds.some(isEmailKind)
      ? [...((await deps.emailConnectors?.()) ?? [])]
      : []
  const assembled =
    request.seed === undefined
      ? await emptyContextPack(deps.db, deps.config.charsPerToken, deps.store)
      : await assembleContext(
          deps.db,
          {
            seed: request.seed,
            task: "propose",
            budgetTokens: deps.config.budgetTokens,
          },
          {
            charsPerToken: deps.config.charsPerToken,
            timezone,
            ...(deps.store === undefined ? {} : { store: deps.store }),
          }
        )
  if ("refused" in assembled)
    return { ...base, status: "refused", reason: assembled.reason }
  const pack = assembled
  const referable = referableMessages(deps.db, pack)
  const input = {
    request: request.text,
    now,
    timezone,
    pack,
    referable,
    kinds,
    todos: renderTodosBlock(todos),
    events: renderEventsBlock(events, { appleUpdate, timezone }),
    reminders: renderRemindersBlock(reminders, timezone),
    appleTargets: renderAppleTargetsBlock({
      calendars: kinds.includes(APPLE_EVENT_CREATE_KIND)
        ? appleTargets.calendars
        : [],
      reminderLists: kinds.includes(APPLE_REMINDER_CREATE_KIND)
        ? appleTargets.reminderLists
        : [],
    }),
  }
  const draft =
    request.replyDraft && request.seed !== undefined
      ? draftBounds(deps.db, referable, request.seed)
      : undefined
  // A reply draft whose seed is not a referable message has no thread to hold it to: refuse it.
  if (request.replyDraft && draft === undefined)
    return { ...base, status: "refused", reason: "no_reply_seed" }
  const context = {
    kinds: new Set(kinds),
    referable,
    todoIds: new Set(todos.todos.map((t) => t.id)),
    isAppleEvent: (eventUid: string) => isAppleEventId(deps.db, eventUid),
    appleUpdates: appleUpdate ? updateTargets : [],
    appleCalendarIds: new Set(appleTargets.calendars.map((c) => c.id)),
    appleReminderListIds: new Set(appleTargets.reminderLists.map((l) => l.id)),
    appleReminderIds: new Set(reminders.reminders.map((r) => r.id)),
    ...(draft === undefined ? {} : { draft }),
  }
  const injection = injectionFlag(pack, [
    ...input.todos,
    ...input.events,
    ...input.reminders,
    ...input.appleTargets,
  ])
  const { budgetTokens, charsPerToken } = deps.config
  const sources = {
    contextPackId: pack.id,
    documentIds: pack.members.map((m) => m.sha256),
  }

  // Intents the gate stored, by their JSON, so a retry does not propose the same intent twice.
  const stored = new Map<string, ProposedIntent>()
  const codes = new Set<string>()
  let failures: ProposalFailure[] = []
  let limited = 0
  let hasPart = false
  // The memories that the reply at hand was written with.
  let memories = NO_MEMORIES
  // Once set, no later try has any: there is none left to go out of date.
  let without = false
  let tries = 2

  for (let attempt = 0; attempt < tries; attempt++) {
    const retried = attempt > 0
    const complete = async (): Promise<string> => {
      const { text } = await deps.queue.run("foreground", (client) => {
        // Read when the prompt is built and not before the wait, so a deleted one is not in it.
        memories =
          without || deps.memory === undefined
            ? NO_MEMORIES
            : memoryBlock(
                wishesOf(deps.memory.known()),
                memoryBudget(budgetTokens),
                charsPerToken
              )
        return client.complete(
          buildProposalRequest({ ...input, memories: memories.text }, failures)
        )
      })
      return text
    }
    let text: string
    try {
      text = await complete().catch((error: unknown) => {
        // The material and the request come first: with no room for both, the memories go.
        if (
          !(error instanceof PromptTooLargeError) ||
          memories.used.length === 0
        )
          throw error
        without = true
        return complete()
      })
    } catch (error) {
      if (!(error instanceof PromptTooLargeError)) throw error
      return {
        intents: [...stored.values()],
        retried,
        limited,
        status: "refused",
        reason: "prompt_too_large",
      }
    }

    const checked = checkReply(text, context, deps.config.maxIntentsPerRequest)
    let stale = false
    const placed = checked.ok
      ? checked.intents
          .slice(0, deps.config.maxIntentsPerRequest)
          .map((intent, index) =>
            onOwnersTime(intent, `$.intents[${String(index)}]`, timezone)
          )
      : []
    failures = checked.ok
      ? placed.flatMap((times) => times.failures)
      : checked.failures
    // A time on another clock is asked about once. Written so again, it is a moment all the same, and
    // the approval card shows the owner when that is.
    if (checked.ok && (retried || failures.length === 0)) {
      failures = []
      const chosen = placed.map((times) => withBareRecipients(times.intent))
      const mailConnector = await emailConnectorFor(
        request,
        mailChoices,
        chosen,
        deps.queue
      )
      if (mailConnector === "ask")
        return {
          intents: [...stored.values()],
          retried,
          limited,
          status: "needs_connector",
          connectors: mailChoices,
        }
      const appleTarget = await appleTargetsFor(
        request,
        appleTargets,
        chosen,
        deps.queue
      )
      if ("target" in appleTarget)
        return {
          intents: [...stored.values()],
          retried,
          limited,
          status: "needs_choice",
          choice: appleTarget,
        }
      const thingsList = await thingsListFor(
        {
          text: request.text,
          ...(request.thingsList === undefined
            ? {}
            : { picked: request.thingsList }),
        },
        deps.things,
        chosen,
        deps.queue
      )
      if (thingsList !== undefined && "ask" in thingsList)
        return {
          intents: [...stored.values()],
          retried,
          limited,
          status: "needs_choice",
          choice: { target: "things_list", options: thingsList.ask },
        }
      const kept: Intent[] = chosen.map((intent) =>
        pinThingsList(
          pinAppleTarget(
            {
              ...carryAppleDetails(intent, context.appleUpdates),
              ...pin,
              ...(isEmailKind(intent.kind) ? mailConnector : {}),
            },
            appleTarget
          ),
          thingsList
        )
      )
      limited = checked.intents.length - kept.length
      for (const [index, intent] of kept.entries()) {
        const key = JSON.stringify(intent)
        if (stored.has(key)) continue
        // Settling the lists and the gate take time, and the owner may delete one meanwhile.
        stale =
          deps.memory !== undefined &&
          !stillKnown(memories.used, deps.memory.known())
        if (stale) {
          // What the gate has may have run, and written again it could come out in other words and
          // be proposed twice. So the rest is left for the owner to ask for again.
          if (stored.size === 0) break
          return {
            intents: [...stored.values()],
            retried,
            limited:
              limited +
              failures.length +
              kept
                .slice(index)
                .filter((left) => !stored.has(JSON.stringify(left))).length,
            // With what was stored, so the owner reads that the rest was not proposed.
            status: "rejected",
            reason: "memory_changed",
          }
        }
        noteUsed(deps.memory, memories)
        try {
          const proposed = await deps.gate.propose({
            intent,
            origin: "reactive",
            sources,
            ...injection,
            ...(request.spoken === true ? { spoken: true as const } : {}),
          })
          const title = intentTitle(intent)
          const held: ProposedIntent = {
            intentId: proposed.id,
            kind: intent.kind,
            ...(title === undefined ? {} : { title }),
            status: proposed.state,
            tier: proposed.tier,
            ...(proposed.reason === undefined
              ? {}
              : { reason: proposed.reason }),
          }
          stored.set(key, held)
          deps.onProposed?.(held)
        } catch (error) {
          if (!(error instanceof GateRequestError)) throw error
          failures.push(...gateFailures(error, index))
        }
      }
      if (failures.length === 0 && !stale) {
        const intents = [...stored.values()]
        if (intents.length === 0 && unread.length > 0)
          return {
            ...base,
            retried,
            status: "refused",
            ...unreadReason(unread),
          }
        return {
          intents,
          retried,
          limited,
          status: intents.length === 0 ? "empty" : "proposed",
          ...unreadReason(unreadPart),
          ...(checked.note === undefined ? {} : { modelNote: checked.note }),
        }
      }
    }
    for (const failure of failures) codes.add(failure.code)
    // The gate has some of it, and may have run it. The model could word the same thing another way
    // the second time, which would make it twice.
    hasPart = [...stored.values()].some((one) => one.status !== "rejected")
    if (hasPart) break
    if (stale) {
      // Written without them it always gets a try. That happens once at most.
      without = true
      tries = attempt + 2
    }
  }

  if (deps.store !== false)
    await recordProposalFailure(deps.db, {
      failedAt: (deps.now?.() ?? new Date()).toISOString(),
      requestId: request.id,
      contextPackId: pack.id,
      failureCodes: [...codes],
    })
  if (hasPart)
    return {
      intents: [...stored.values()],
      retried: false,
      limited,
      status: "rejected",
      reason: "part_failed",
    }
  if (stored.size === 0 && unread.length > 0)
    return {
      ...base,
      retried: true,
      status: "refused",
      ...unreadReason(unread),
    }
  return {
    intents: [...stored.values()],
    retried: true,
    limited,
    status: "rejected",
    reason: "reply_failed_twice",
  }
}
