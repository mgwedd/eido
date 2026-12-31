import type {
  AccessArea,
  AccessHide,
  AccessWhen,
  GateAccessRules,
  Intent,
} from "../generated/types"

// The vocabulary of eido's access rules (ADR 0023): who may receive or change what. Gate, core
// and web read the same tables, so the screen that shows a rule and the code that enforces it
// cannot drift apart. Everything here is data; `decide.ts` is the one function that applies it.

export const ACCESS_AREAS = [
  "email",
  "texts",
  "money",
  "docs",
  "calendar",
  "todos",
  "memories",
] as const satisfies readonly AccessArea[]

/** What can be hidden from a reader, most harmful first. */
export const ACCESS_HIDES = [
  "numbers",
  "sensitive",
  "contact",
  "amounts",
  "people",
  "when",
] as const satisfies readonly AccessHide[]

/** When eido may ask an AI model that a rule opens something to, the most private first. */
export const ACCESS_WHENS = [
  "fails",
  "first",
  "only",
] as const satisfies readonly AccessWhen[]

/** 0 look only, 1 asks before every change, 2 makes some changes without asking. */
export type AccessAct = 0 | 1 | 2

/**
 * How far outside the Mac a party is. The rings are a recommendation, never a limit: the owner
 * may open any line to any party. They decide only where the main dial starts.
 */
export type AccessZone = "mac" | "near" | "outside"

export type AccessParty = {
  id: string
  name: string
  zone: AccessZone
  /** Whether how much it reads can be set. eido itself reads what the owner connected. */
  reads: boolean
  /**
   * An AI model that eido itself asks, when the owner asks eido something. It reads what the rules
   * open to it for that one question, and it can never change anything.
   */
  model?: true
}

export const ACCESS_PARTIES: readonly AccessParty[] = [
  { id: "eido", name: "eido", zone: "mac", reads: false },
  { id: "claude", name: "Claude", zone: "outside", reads: true },
  // Apple says that its on-device model runs on the Mac. It makes no promise that a request never
  // leaves, so it stands just outside the fence.
  {
    id: "apple",
    name: "Apple’s model",
    zone: "near",
    reads: true,
    model: true,
  },
  {
    id: "lumo",
    name: "Proton Lumo",
    zone: "outside",
    reads: true,
    model: true,
  },
  {
    id: "anthropic",
    name: "Anthropic",
    zone: "outside",
    reads: true,
    model: true,
  },
  { id: "openai", name: "OpenAI", zone: "outside", reads: true, model: true },
  { id: "gemini", name: "Gemini", zone: "outside", reads: true, model: true },
]

/** The AI models eido can ask, in the order it asks them where more than one may answer. */
export const MODEL_PARTIES: readonly AccessParty[] = ACCESS_PARTIES.filter(
  ({ model }) => model === true
)

/** The least an AI model is asked with: who an item is from and when. A count answers nothing. */
export const LEAST_TO_ASK = 11

export const isModelParty = (party: string): boolean =>
  MODEL_PARTIES.some(({ id }) => id === party)

/** One place on the scale: how much gets through, what is hidden from it, and what may be done. */
export type AccessLevel = {
  see: number
  hide: readonly AccessHide[]
  act: AccessAct
  /** For an AI model that eido can ask. Left out, only when the Mac's answer is not good enough. */
  when?: AccessWhen
}

const most: readonly AccessHide[] = [
  "numbers",
  "sensitive",
  "contact",
  "amounts",
]
const some: readonly AccessHide[] = ["numbers", "sensitive"]
const few: readonly AccessHide[] = ["numbers"]

const level = (
  see: number,
  hide: readonly AccessHide[],
  act: AccessAct
): AccessLevel => ({ see, hide, act })

export const NO_ACCESS: AccessLevel = level(0, ACCESS_HIDES, 0)
const FULL_ACCESS: AccessLevel = level(100, [], 2)

/**
 * What a setting opens. No setting names memories: what the owner told eido about themselves goes
 * to nobody until they draw a line for it.
 */
type DialRow = Readonly<Record<Exclude<AccessArea, "memories">, AccessLevel>> &
  Readonly<Partial<Record<"memories", never>>>

export type DialTick = {
  name: string
  says: string
  /** What each party starts with here. A party with no row starts with nothing. */
  parties: Readonly<Record<string, DialRow>>
}

const FIRST_EDITION: readonly DialTick[] = [
  { name: "Closed", says: "Only what you open yourself.", parties: {} },
  {
    name: "Privacy gateway",
    says: "Almost nothing gets through.",
    parties: {
      claude: {
        email: level(5, ACCESS_HIDES, 0),
        texts: NO_ACCESS,
        money: NO_ACCESS,
        docs: NO_ACCESS,
        calendar: level(5, ACCESS_HIDES, 0),
        todos: level(15, most, 1),
      },
    },
  },
  {
    name: "Guarded",
    says: "Who, when and what it’s about. You approve each change.",
    parties: {
      claude: {
        email: level(25, most, 1),
        texts: level(5, ACCESS_HIDES, 0),
        money: level(5, ACCESS_HIDES, 0),
        docs: level(25, most, 0),
        calendar: level(25, most, 1),
        todos: level(100, some, 1),
      },
    },
  },
  {
    name: "Balanced",
    says: "Short summaries, private details hidden. To-dos change without asking.",
    parties: {
      claude: {
        email: level(45, most, 1),
        texts: level(25, most, 0),
        money: level(25, most, 0),
        docs: level(45, most, 0),
        calendar: level(80, some, 1),
        todos: level(100, some, 2),
      },
    },
  },
  {
    name: "Open",
    says: "Most of it. Some changes run without asking.",
    parties: {
      claude: {
        email: level(80, some, 2),
        texts: level(45, most, 0),
        money: level(80, some, 0),
        docs: level(80, some, 0),
        calendar: level(100, some, 1),
        todos: level(100, some, 2),
      },
    },
  },
  {
    name: "Relay",
    says: "Every word but passwords, codes and account numbers.",
    parties: {
      claude: {
        email: level(100, few, 2),
        texts: level(100, few, 0),
        money: level(100, few, 0),
        docs: level(100, few, 0),
        calendar: level(100, few, 1),
        todos: level(100, few, 2),
      },
    },
  },
]

/** Apple's model reads at the widest setting alone, and never a sensitive subject. */
const appleRow: DialRow = {
  email: level(100, some, 0),
  texts: level(100, some, 0),
  money: level(100, some, 0),
  docs: level(100, some, 0),
  calendar: level(100, some, 0),
  todos: level(100, some, 0),
}

/**
 * The main dial's settings as published, narrowest first: these are the rules eido comes with.
 * Index 0 is the start: nothing for anyone outside the Mac. Every setting gives each party at
 * least what the one before it gives, so turning the dial down only ever takes access away.
 *
 * An edition never changes once it has shipped, because the owner signed the dial of the edition
 * their rules name. A new default is a new edition, added at the end. It opens nothing until the
 * owner has seen what it would open and signed it (review.ts).
 */
export const ACCESS_EDITIONS: readonly (readonly DialTick[])[] = [
  FIRST_EDITION,
  FIRST_EDITION.map((tick, index) =>
    index === FIRST_EDITION.length - 1
      ? { ...tick, parties: { ...tick.parties, apple: appleRow } }
      : tick
  ),
]

/** The edition new rules start from. */
export const LATEST_EDITION = ACCESS_EDITIONS.length
/** The newest edition's dial, for a screen that names its settings. */
export const ACCESS_DIAL: readonly DialTick[] =
  ACCESS_EDITIONS[LATEST_EDITION - 1] ?? []
/** Where eido suggests the dial starts. */
export const SUGGESTED_DIAL = 3

/** What a party starts with in an area, before any line the owner drew. */
export function dialLevel(
  rules: Pick<GateAccessRules, "edition" | "dial">,
  area: AccessArea,
  party: string
): AccessLevel {
  if (party === "eido") return FULL_ACCESS
  const parties = ACCESS_EDITIONS[rules.edition - 1]?.[rules.dial]?.parties
  return parties !== undefined && Object.hasOwn(parties, party)
    ? (parties[party]?.[area] ?? NO_ACCESS)
    : NO_ACCESS
}

/** Nothing drawn and the dial closed: what a gate with no rules it can trust falls back to. */
export const CLOSED_RULES: GateAccessRules = {
  edition: LATEST_EDITION,
  dial: 0,
  groups: [],
  lines: [],
}

export type SenderKind = {
  id: string
  name: string
  /**
   * Whether it may open anything. Only what the owner did puts a sender in such a kind, never what
   * a sender says or does: one that anybody can join, such as being new, can only close.
   */
  opens: boolean
}

/** Kinds of sender a rule can name instead of a person or a company, from facts eido holds. */
export const SENDER_KINDS: readonly SenderKind[] = [
  { id: "written", name: "Anyone I’ve written to", opens: true },
  { id: "written-business", name: "Any business I’ve written to", opens: true },
  { id: "new", name: "Someone I’ve never written to", opens: false },
  { id: "bulk", name: "Newsletters and automatic mail", opens: false },
]

type IntentKind = Intent["kind"]

/** How a step waiting for the owner is confirmed. */
export type AccessConfirm = "tap" | "passkey"

export type KindAccess = {
  area: AccessArea
  /**
   * `tap` only where nobody else is told and eido stores a working undo, or nothing runs at all.
   * Everything else is signed: a send, a delete, an event, anything others see or that cannot be
   * taken back.
   */
  confirm: AccessConfirm
  /** Per party, whether the step runs without asking where a rule has `act` 2. */
  unasked: Readonly<Partial<Record<string, "runs" | "rules">>>
}

const kind = (
  area: AccessArea,
  confirm: AccessConfirm,
  unasked: KindAccess["unasked"] = {}
): KindAccess => ({ area, confirm, unasked })

/**
 * Every kind of change eido can make. A new kind does not compile until it is listed, and a kind
 * that names no party under `unasked` always asks.
 */
export const KIND_ACCESS: Readonly<Record<IntentKind, KindAccess>> = {
  "email.draft": kind("email", "tap", { eido: "runs" }),
  "email.label": kind("email", "tap", { eido: "runs" }),
  "email.archive": kind("email", "tap", { eido: "runs" }),
  "email.markRead": kind("email", "tap", { eido: "runs" }),
  // One of these can move a whole inbox, so the owner signs the exact list every time.
  "email.sort": kind("email", "passkey"),
  // `rules`: only when every recipient and the text pass the email checks (gate email-checks.ts).
  "email.send": kind("email", "passkey", { claude: "rules" }),
  "email.reply": kind("email", "passkey"),
  "email.forward": kind("email", "passkey"),
  "email.trash": kind("email", "passkey"),
  "email.untrash": kind("email", "passkey"),
  "messages.send": kind("texts", "passkey"),
  "calendar.create": kind("calendar", "passkey", { eido: "runs" }),
  "calendar.edit": kind("calendar", "passkey", { eido: "runs" }),
  "calendar.delete": kind("calendar", "passkey", { eido: "runs" }),
  "apple.event_create": kind("calendar", "passkey"),
  "apple.event_update": kind("calendar", "passkey"),
  "apple.reminder_create": kind("todos", "passkey"),
  "apple.reminder_complete": kind("todos", "passkey"),
  "reminder.create": kind("todos", "passkey"),
  "file.create": kind("docs", "tap", { eido: "runs" }),
  "file.rename": kind("docs", "tap", { eido: "runs" }),
  "file.move": kind("docs", "tap", { eido: "runs" }),
  "file.delete": kind("docs", "passkey"),
  "things.add_todo": kind("todos", "tap", { eido: "runs", claude: "runs" }),
  "things.update_todo": kind("todos", "tap", { claude: "runs" }),
  "things.schedule_todo": kind("todos", "tap", { claude: "runs" }),
  "things.complete_todo": kind("todos", "tap", { claude: "runs" }),
  "things.cancel_todo": kind("todos", "tap", { claude: "runs" }),
  "things.add_project": kind("todos", "tap", { claude: "runs" }),
  // The owner's own answer about a field eido read. Nothing runs and nobody is told.
  "confirm.field": kind("docs", "tap"),
}

/** The kinds the remote assistant has a tool for. */
export const ASSISTANT_KINDS: readonly IntentKind[] = [
  "email.send",
  "messages.send",
  "apple.event_create",
  "apple.event_update",
  "apple.reminder_create",
  "apple.reminder_complete",
  "things.add_todo",
  "things.update_todo",
  "things.schedule_todo",
  "things.complete_todo",
  "things.cancel_todo",
  "things.add_project",
]

/** The most a party can be allowed to do in an area, given what eido can do there at all. */
export function mostAct(party: string, area: AccessArea): AccessAct {
  if (isModelParty(party)) return 0
  let most: AccessAct = 0
  for (const [name, access] of Object.entries(KIND_ACCESS)) {
    if (access.area !== area) continue
    if (party !== "eido" && !ASSISTANT_KINDS.some((own) => own === name))
      continue
    if (access.unasked[party] !== undefined) return 2
    most = 1
  }
  return most
}

/**
 * Whether a tap is still enough for a step whose words came from the owner's session and not from
 * what was proposed. Only for what nobody but the owner sees and they can take back: their own to-dos,
 * and a draft in their own mail. Otherwise a stolen session could turn any waiting step into one of
 * its own and approve that.
 */
const tapsWhenEdited = (intentKind: string): boolean =>
  intentKind.startsWith("things.") || intentKind === "email.draft"

/**
 * How a waiting step is confirmed. Material that tried to give eido orders is signed, except in the
 * owner's own to-dos: nobody else sees those and each change can be undone, so it still waits,
 * with the warning, for a tap. One that the owner's session edited is signed as well.
 */
export function confirmFor(
  intentKind: string,
  flagged: boolean,
  edited = false
): AccessConfirm {
  const access = Object.entries(KIND_ACCESS).find(
    ([name]) => name === intentKind
  )?.[1]
  if (access === undefined) return "passkey"
  if (edited && !tapsWhenEdited(intentKind)) return "passkey"
  return flagged && access.area !== "todos" ? "passkey" : access.confirm
}
