import {
  Activity,
  Banknote,
  CircleArrowUp,
  Cpu,
  Eraser,
  EyeOff,
  FileText,
  Fingerprint,
  FolderOpen,
  HardDrive,
  History,
  Inbox,
  KeyRound,
  Library,
  LifeBuoy,
  ListChecks,
  Lightbulb,
  MailCheck,
  MessageSquare,
  MessagesSquare,
  Palette,
  Plug,
  Receipt,
  Repeat,
  Reply,
  Sun,
  Terminal,
  UserRound,
  Waypoints,
  type LucideIcon,
} from "lucide-react"

/** What a thing's component is given: only the names its row lists. */
export type ThingParams = Readonly<Record<string, string>>

export type ThingGroup = "now" | "find" | "change" | "settings"

type ThingRow = {
  kind: string
  title: string
  /** Where the Everything list shows it. Without one it opens from another thing or a link only. */
  group?: ThingGroup
  icon: LucideIcon
  /** Whole messages that open it from the question box with no model call. */
  phrases?: readonly string[]
  /** More words the Everything list finds it by. */
  words?: string
  params?: readonly string[]
  /** The parameters that say what just happened. They are shown once: no kept card has them. */
  once?: readonly string[]
  /** The things whose work is over when this one opens with `saved`: Back never returns to them. */
  ends?: readonly string[]
  /** It has a full-size form. */
  full?: true
  /** The key after "g". */
  key?: string
}

/** Everything that opens as a card, in the order the Everything list shows. */
export const THINGS = [
  {
    kind: "day",
    title: "My day",
    group: "now",
    icon: Sun,
    phrases: [
      "my day",
      "today",
      "what's today",
      "what's on today",
      "how's my day",
      "show my day",
      "what does my day look like",
    ],
    words: "today brief calendar schedule events morning",
    params: ["entity"],
    full: true,
    key: "t",
  },
  {
    kind: "waiting",
    title: "Waiting for you",
    group: "now",
    icon: Inbox,
    phrases: [
      "what's waiting",
      "what's waiting for me",
      "what needs me",
      "what needs my approval",
      "approvals",
      "my approvals",
      "queue",
      "my queue",
      "show the queue",
      "open the queue",
    ],
    words: "queue approvals approve pending needs",
    params: ["intent"],
    full: true,
    key: "q",
  },
  {
    kind: "bills",
    title: "Bills and dates",
    group: "now",
    icon: Receipt,
    phrases: [
      "bills",
      "my bills",
      "show my bills",
      "bills and dates",
      "what's due",
      "what do i owe",
      "ledger",
      "my ledger",
    ],
    words: "ledger due obligations pay owe deadlines",
    params: ["obligation", "entity", "status"],
    full: true,
    key: "l",
  },
  {
    kind: "replies",
    title: "Replies you owe",
    group: "now",
    icon: Reply,
    phrases: [
      "replies",
      "my replies",
      "replies i owe",
      "who do i owe a reply",
      "who is waiting for a reply",
      "who needs a reply",
    ],
    words: "respond answer owed mail email texts write",
    params: ["entity", "doc"],
    full: true,
  },
  {
    kind: "documents",
    title: "Documents",
    group: "find",
    icon: FileText,
    phrases: [
      "documents",
      "my documents",
      "show my documents",
      "files",
      "my files",
    ],
    words: "files search upload lease",
    params: ["entity", "source", "q"],
    full: true,
    key: "d",
  },
  {
    kind: "document",
    title: "Document",
    icon: FileText,
    params: ["id", "start", "end", "page", "line"],
    full: true,
  },
  {
    kind: "collections",
    title: "Collections",
    group: "find",
    icon: Library,
    phrases: ["collections", "my collections"],
    words: "documents folder group",
    params: ["collection"],
    full: true,
  },
  {
    kind: "money",
    title: "Money",
    group: "find",
    icon: Banknote,
    phrases: [
      "money",
      "my money",
      "transactions",
      "my transactions",
      "show my transactions",
    ],
    words: "transactions bank spending",
    params: ["entity", "account"],
    full: true,
  },
  {
    kind: "done",
    title: "What eido did",
    group: "find",
    icon: History,
    phrases: [
      "what did you do",
      "what have you done",
      "what eido did",
      "activity",
      "my activity",
      "history",
      "my history",
    ],
    words: "activity log undo history audit",
    params: ["intent", "run"],
    full: true,
    key: "a",
  },
  {
    kind: "chats",
    title: "Past chats",
    group: "find",
    icon: MessagesSquare,
    phrases: [
      "past chats",
      "my past chats",
      "my chats",
      "my conversations",
      "search conversations",
      "search past chats",
    ],
    words: "conversations threads search questions leanings",
    params: ["search", "conversation", "turn"],
    full: true,
  },
  {
    kind: "inbox",
    title: "Clear the inbox",
    group: "change",
    icon: MailCheck,
    phrases: [
      "clear my inbox",
      "clean up my inbox",
      "my inbox",
      "inbox zero",
      "catch up",
    ],
    words: "mail email archive label sort newsletters undo",
    full: true,
  },
  {
    kind: "access",
    title: "Who gets what",
    group: "change",
    icon: Waypoints,
    phrases: [
      "who gets what",
      "access",
      "my access rules",
      "permissions",
      "my permissions",
      "what can claude see",
      "claude access",
    ],
    words: "access permissions rules claude privacy dial",
    params: ["review", "thing", "party"],
    full: true,
  },
  {
    kind: "routines",
    title: "Routines",
    group: "change",
    icon: Repeat,
    phrases: [
      "routines",
      "my routines",
      "show my routines",
      "new routine",
      "schedules",
      "my schedules",
      "what do you do by yourself",
      "what does eido do by itself",
    ],
    words: "schedule repeat every day week month again automatic",
    params: ["routine", "suggested"],
    full: true,
  },
  {
    kind: "clean",
    title: "Clean a text",
    group: "change",
    icon: Eraser,
    phrases: [
      "clean a text",
      "clean text",
      "clean this text",
      "my cleaned texts",
      "clean this before i share it",
      "bring back the details",
    ],
    words: "hide private redact mask share stand-in privacy names restore",
    full: true,
  },
  {
    kind: "names",
    title: "Hidden names",
    group: "change",
    icon: EyeOff,
    phrases: [
      "my hidden names",
      "who is hidden",
      "real names",
      "stand-ins",
      "my stand-ins",
    ],
    words: "people person company always show hide claude start over",
    params: ["find"],
    full: true,
  },
  {
    kind: "connections",
    title: "Connections",
    group: "change",
    icon: Plug,
    phrases: [
      "connections",
      "my connections",
      "connectors",
      "my connectors",
      "show my connections",
    ],
    words:
      "connectors gmail calendar things bank sync sign in folders messages password manager proton drive",
    params: ["connector", "google", "connected", "error", "saved"],
    once: ["google", "connected", "error", "saved"],
    ends: ["folders", "folders-review"],
    full: true,
  },
  {
    kind: "folders",
    title: "Folders",
    icon: FolderOpen,
    full: true,
  },
  {
    kind: "folders-review",
    title: "Review folders",
    icon: FolderOpen,
    params: ["list"],
    full: true,
  },
  {
    kind: "messages",
    title: "Messages",
    icon: MessageSquare,
    phrases: [
      "messages",
      "texts",
      "imessage",
      "my messages",
      "set up messages",
      "choose messages",
      "who can eido read messages from",
    ],
    params: ["saved", "ask", "check"],
    once: ["saved"],
    ends: ["messages-review"],
    full: true,
  },
  {
    kind: "messages-review",
    title: "Review messages",
    icon: MessageSquare,
    full: true,
  },
  {
    kind: "pass",
    title: "Password manager",
    icon: KeyRound,
    phrases: [
      "password manager",
      "my password manager",
      "show my password manager",
    ],
    full: true,
  },
  {
    kind: "passwords",
    title: "Move a password to your manager",
    icon: KeyRound,
    phrases: ["move a password", "move my passwords"],
    params: ["id"],
    full: true,
  },
  {
    kind: "drive",
    title: "Proton Drive",
    icon: HardDrive,
    phrases: ["proton drive", "my proton drive"],
    full: true,
  },
  {
    kind: "you",
    title: "You and your accounts",
    group: "settings",
    icon: UserRound,
    phrases: ["profile", "my profile", "my accounts"],
    words: "profile name sign-off time zone business sign out",
    full: true,
    key: "p",
  },
  {
    kind: "memories",
    title: "Memories",
    group: "settings",
    icon: Lightbulb,
    phrases: [
      "my memories",
      "show my memories",
      "what do you remember",
      "what do you remember about me",
      "what do you know about me",
    ],
    words: "memory remember forget preferences know about likes",
    full: true,
  },
  {
    kind: "model",
    title: "AI model",
    group: "settings",
    icon: Cpu,
    phrases: [
      "ai model",
      "my ai model",
      "model",
      "my model",
      "which model are you using",
    ],
    words: "inference admin llama provider keys",
    full: true,
  },
  {
    kind: "devices",
    title: "Passkeys and devices",
    group: "settings",
    icon: Fingerprint,
    phrases: [
      "devices",
      "my devices",
      "passkeys",
      "my passkeys",
      "add my phone",
    ],
    words: "enroll phone revoke admin code",
    full: true,
  },
  {
    kind: "look",
    title: "Look, alerts and shortcuts",
    group: "settings",
    icon: Palette,
    phrases: [
      "settings",
      "my settings",
      "notifications",
      "my notifications",
      "alerts",
      "my alerts",
      "theme",
      "my theme",
      "shortcuts",
      "my shortcuts",
    ],
    words: "theme dark light notifications keyboard settings",
    full: true,
    key: "s",
  },
  {
    kind: "setup",
    title: "Set up eido",
    group: "settings",
    icon: ListChecks,
    phrases: [
      "setup",
      "my setup",
      "set up",
      "set up eido",
      "get started",
      "what's left",
    ],
    words: "guided start connect add features steps install",
    params: ["feature"],
    full: true,
  },
  {
    kind: "update",
    title: "Updates",
    group: "settings",
    icon: CircleArrowUp,
    phrases: [
      "update",
      "my updates",
      "update eido",
      "look for updates",
      "is there an update",
      "what's new",
    ],
    words: "new version upgrade install changes",
    full: true,
  },
  {
    kind: "health",
    title: "Is eido healthy",
    group: "settings",
    icon: Activity,
    phrases: ["is eido healthy", "status", "health", "is everything working"],
    words:
      "admin status backups restart logs version start stop doctor problems fix",
    full: true,
  },
  {
    kind: "dev",
    title: "Developer",
    group: "settings",
    icon: Terminal,
    phrases: ["developer", "troubleshooting"],
    words: "dev diagnostics logs traces",
    full: true,
  },
  {
    kind: "recovery",
    title: "Recovery",
    group: "settings",
    icon: LifeBuoy,
    phrases: ["recovery", "my recovery", "recovery key", "my recovery key"],
    words: "lost passkey key cancel",
    full: true,
  },
] as const satisfies readonly ThingRow[]

export type ThingKind = (typeof THINGS)[number]["kind"]

/** One row, with the optional fields every row may have. */
export type Thing = ThingRow & { kind: ThingKind }

export const GROUP_TITLES: Readonly<Record<ThingGroup, string>> = {
  now: "Now",
  find: "Look up",
  change: "Change",
  settings: "Settings",
}

const GROUPS: readonly ThingGroup[] = ["now", "find", "change", "settings"]

const BY_KIND: ReadonlyMap<string, Thing> = new Map(
  THINGS.map((thing): [string, Thing] => [thing.kind, thing])
)

export function thingOf(kind: ThingKind): Thing {
  const thing = BY_KIND.get(kind)
  if (thing === undefined) throw new Error(`no thing is called ${kind}`)
  return thing
}

export function isThingKind(value: string): value is ThingKind {
  return BY_KIND.has(value)
}

/** The address that opens a thing in the chat. `full` opens it full size. */
export function thingHref(
  kind: ThingKind,
  params: ThingParams = {},
  options: { full?: boolean } = {}
): string {
  const search = new URLSearchParams({ open: kind })
  for (const [name, value] of Object.entries(params)) search.set(name, value)
  if (options.full === true) search.set("full", "1")
  return `/?${search.toString()}`
}

export type OpenThing = { kind: ThingKind; params: ThingParams; full: boolean }

/**
 * Only the parameters the thing's row lists, from an address's query. "." and ".." are none: they
 * are the only values that change the path of a request when they are encoded into it.
 */
export function paramsOf(kind: ThingKind, query: URLSearchParams): ThingParams {
  const params: Record<string, string> = {}
  for (const name of thingOf(kind).params ?? []) {
    const value = query.get(name)
    if (value !== null && value !== "." && value !== "..") params[name] = value
  }
  return params
}

/** The parameters that still hold later: what just happened is not one of them. */
export function lastingParams(
  kind: ThingKind,
  params: ThingParams
): ThingParams {
  const once = thingOf(kind).once
  return once === undefined
    ? params
    : Object.fromEntries(
        Object.entries(params).filter(([name]) => !once.includes(name))
      )
}

/** The thing an address opens, with only the parameters its row lists. */
export function openedThing(search: string): OpenThing | null {
  const query = new URLSearchParams(search)
  const kind = query.get("open")
  if (kind === null || !isThingKind(kind)) return null
  return {
    kind,
    params: paramsOf(kind, query),
    full: query.get("full") === "1",
  }
}

/** The address of one conversation in the chat; the main one has none of its own. */
export function threadHref(id: string): string {
  return `/?${new URLSearchParams({ thread: id }).toString()}`
}

/** Two cards show the same thing when this is the same: one card of each kind, one per document. */
export function thingKey(kind: ThingKind, params: ThingParams): string {
  return kind === "document" ? `document ${params["id"] ?? ""}` : kind
}

/** A message as phrases are compared: case, punctuation, courtesy and eido's name do not count. */
function plain(message: string): string {
  return message
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/ (?:please|eido)$/u, "")
}

const PHRASES: ReadonlyMap<string, ThingKind> = new Map(
  THINGS.flatMap((thing: Thing) =>
    [
      ...(thing.group === undefined ? [] : [thing.title]),
      ...(thing.phrases ?? []),
    ].map((phrase): [string, ThingKind] => [plain(phrase), thing.kind])
  )
)

/** The thing a whole message asks for, or null when it is a question for the assistant. */
export function thingAskedFor(message: string): ThingKind | null {
  return PHRASES.get(plain(message)) ?? null
}

/** The things this build can open. The developer panel is in some builds only. */
export function canOpen(kind: ThingKind, devPanel: boolean): boolean {
  return kind !== "dev" || devPanel
}

const FOUND_BY: ReadonlyMap<ThingKind, string> = new Map(
  THINGS.map((thing: Thing): [ThingKind, string] => [
    thing.kind,
    plain([thing.title, ...(thing.phrases ?? []), thing.words].join(" ")),
  ])
)

/** The Everything list for what is typed: every word has to be in the title, a phrase or the words. */
export function findThings(
  query: string,
  devPanel: boolean
): { group: ThingGroup; things: Thing[] }[] {
  const words = plain(query)
    .split(" ")
    .filter((word) => word !== "")
  const matches = THINGS.filter(
    (thing: Thing) =>
      canOpen(thing.kind, devPanel) &&
      words.every((word) => FOUND_BY.get(thing.kind)?.includes(word))
  )
  return GROUPS.map((group) => ({
    group,
    things: matches.filter((thing: Thing) => thing.group === group),
  })).filter(({ things }) => things.length > 0)
}
