import type { AskState } from "@/lib/ask"
import type { KeptCard } from "@/lib/open-cards"
import {
  lastingParams,
  thingHref,
  thingKey,
  thingOf,
  threadHref,
  type ThingKind,
  type ThingParams,
} from "@/lib/things"

/** A question and whatever became of it: in flight, failed, dropped or answered. */
export type TurnState = Exclude<AskState, { status: "idle" }>

export type CardEntry = KeptCard & {
  type: "card"
  /** The conversation it was opened in; the others do not show it. */
  thread: string
  /** It opened by itself while the owner was in another card, so nothing scrolled to it. */
  quiet?: true
  /** The owner has not saved something in it: no other card folds it or takes its place. */
  unsaved?: boolean
}

/** A question's own name in core, and when it was first asked. Asking it again keeps both. */
export type Asked = { askId: string; askedAt: number }

export type TurnEntry = {
  type: "turn"
  id: string
  asked: Asked
  turn: TurnState
}

/** What this session added under the stored conversation, in the order it happened. */
export type ChatEntry =
  | CardEntry
  | TurnEntry
  /** The owner's words that opened a card without a question to the model. */
  | { type: "said"; id: string; text: string }
  /** A request the gate refused, offered again under the answer that says why. */
  | { type: "retry"; id: string; request: string }

export type ChatLog = {
  entries: readonly ChatEntry[]
  thread: string
  /** The card the owner opened or touched last: single-key shortcuts act on it alone. */
  active: string | null
  /** The card shown full size over the chat. */
  full: string | null
  /**
   * The cards opened over each other at full size, the first at the bottom. The browser's history
   * has the same, so each stays as it is until the owner is back in the chat.
   */
  stack: readonly string[]
  /** What to bring into view, a new object each time something opens. `focus`: it takes the keyboard. */
  show: { id: string; focus?: string } | null
  /** The last card that opened quietly, until the owner goes to it. */
  announced: string | null
  /** The end is not followed: a card came in under the owner's hands, and nothing was shown since. */
  still: boolean
}

// Seeded with the time, so an id in the browser's history never names a card of an earlier load.
let nextId = Date.now()
export function newId(): string {
  nextId += 1
  return String(nextId)
}

export function emptyLog(thread: string): ChatLog {
  return {
    entries: [],
    thread,
    active: null,
    full: null,
    stack: [],
    show: null,
    announced: null,
    still: false,
  }
}

export type ChatAction =
  | { type: "restore"; cards: readonly KeptCard[]; full: string | null }
  | {
      type: "open"
      id: string
      kind: ThingKind
      params: ThingParams
      full: boolean
      /** The owner's words, when typing them opened it. */
      said?: string
      /** The chat opened it by itself, so the keyboard and what is full size stay where they are. */
      unasked?: boolean
      /** The owner is in another card, so one that opens by itself is only announced. */
      elsewhere?: boolean
    }
  /** The owner goes to the card that was announced. */
  | { type: "go" }
  | { type: "unsaved"; id: string; unsaved: boolean }
  | { type: "touch"; id: string }
  | { type: "full"; id: string | null }
  | TurnEntry
  | { type: "drop-turn"; id: string }
  | { type: "retry"; id: string; request: string }
  /** Core's copy of the conversation now holds this session's turns. */
  | { type: "turns-stored" }
  | { type: "thread"; id: string }

const isCard = (entry: ChatEntry): entry is CardEntry => entry.type === "card"

/** The entries of the open conversation. */
export function shownEntries(log: ChatLog): readonly ChatEntry[] {
  return log.entries.filter(
    (entry) => !isCard(entry) || entry.thread === log.thread
  )
}

/** The card shortcuts act on: the full-size one, else the last touched, else the newest open one. */
export function activeCard(log: ChatLog): CardEntry | undefined {
  const cards = shownEntries(log).filter(isCard)
  if (log.full !== null) return cards.find((card) => card.id === log.full)
  const open = cards.filter((card) => !card.folded)
  return open.find((card) => card.id === log.active) ?? open.at(-1)
}

export function latestTurn(log: ChatLog): TurnEntry | undefined {
  return log.entries.filter((entry) => entry.type === "turn").at(-1)
}

/** The card to tell the owner about, while it is still there to go to. */
export function announcedCard(log: ChatLog): CardEntry | undefined {
  return shownEntries(log)
    .filter(isCard)
    .find((card) => card.id === log.announced && !card.folded)
}

/** Where the owner is, as an address: the conversation when it is not `main`, and the card. */
export function placeHref(log: ChatLog, main: string): string {
  const card = activeCard(log)
  const at =
    card &&
    thingHref(card.kind, lastingParams(card.kind, card.params), {
      full: log.full !== null,
    })
  if (log.thread === main) return at ?? "/"
  const thread = threadHref(log.thread)
  return at === undefined ? thread : `${thread}&${at.slice("/?".length)}`
}

/** The stack with this card on it: a new one when nothing is full size. */
const stackedWith = ({ full, stack }: ChatLog, id: string): string[] => [
  ...(full === null ? [] : stack.filter((under) => under !== id)),
  id,
]

function foldOf({ type, thread, id, kind, params }: CardEntry): CardEntry {
  return {
    type,
    thread,
    id,
    kind,
    params: lastingParams(kind, params),
    folded: true,
  }
}

function sameParams(a: ThingParams, b: ThingParams): boolean {
  const names = Object.keys(a)
  return (
    names.length === Object.keys(b).length &&
    names.every((name) => a[name] === b[name])
  )
}

/**
 * The entries once the owner is back in the chat from full size: of the cards of one thing they
 * went through there, the one they were in last stays open. One opened over it goes away, and so
 * does one it would only repeat, the entry right before it; an earlier one is a fold.
 */
function backInChat({
  entries,
  thread,
  full,
  stack,
}: ChatLog): readonly ChatEntry[] {
  const keyOf = (card: CardEntry) => thingKey(card.kind, card.params)
  const through = entries.filter(
    (entry): entry is CardEntry =>
      isCard(entry) && entry.thread === thread && stack.includes(entry.id)
  )
  const last = through.find(({ id }) => id === full)
  const stays = new Map(
    [...through, ...(last === undefined ? [] : [last])].map((card) => [
      keyOf(card),
      card,
    ])
  )
  const kept: ChatEntry[] = []
  /** The things whose open card has been passed, from the end. */
  const passed = new Set<string>()
  for (const entry of [...entries].reverse()) {
    // One with something not saved stays as it is.
    if (!isCard(entry) || !through.includes(entry) || entry.unsaved === true) {
      kept.unshift(entry)
      continue
    }
    const key = keyOf(entry)
    if (stays.get(key) === entry) {
      passed.add(key)
      kept.unshift(entry)
    } else if (passed.has(key) && !repeats(entry, kept[0]))
      kept.unshift(foldOf(entry))
  }
  return kept
}

/** Whether a card would stand right above another card of the same thing. */
const repeats = (card: CardEntry, next: ChatEntry | undefined): boolean =>
  next !== undefined &&
  isCard(next) &&
  thingKey(next.kind, next.params) === thingKey(card.kind, card.params)

/**
 * Appends a card after everything else. The same thing opened before folds into one line where it
 * stood; one it would only repeat, the last entry or an older fold, goes away. So do the steps
 * that led to a signature, once it is given. A card with something not saved is never folded, and
 * asking for it again brings that very card to the end. At full size nothing of what lies under the
 * new card goes yet, since Back returns to it: a list with its search in it.
 */
function openCard(
  log: ChatLog,
  action: Extract<ChatAction, { type: "open" }>
): ChatLog {
  const { id, kind, params, said } = action
  const unasked = action.unasked === true
  // From a full-size card the next one is full size too, and Back returns to the first.
  const full = !unasked && (action.full || log.full !== null)
  const key = thingKey(kind, params)
  const same = shownEntries(log)
    .filter(isCard)
    .find(
      (card) =>
        !card.folded &&
        thingKey(card.kind, card.params) === key &&
        (sameParams(card.params, params) ||
          (card.unsaved === true && Object.keys(params).length === 0))
    )
  const words: ChatEntry[] =
    said === undefined ? [] : [{ type: "said", id: newId(), text: said }]
  // "All of it", pressed in the card itself: the card grows, with what was typed in it.
  if (full && same !== undefined)
    return {
      ...log,
      active: same.id,
      full: same.id,
      stack: stackedWith(log, same.id),
    }
  if (!unasked && same?.unsaved === true)
    return {
      ...log,
      entries: [
        ...log.entries.filter((entry) => entry !== same),
        ...words,
        same,
      ],
      active: same.id,
      show: { id: words[0]?.id ?? same.id, focus: same.id },
      still: false,
    }
  // Nothing on screen moves while the owner is in another card.
  const quiet = unasked && (action.elsewhere === true || log.full !== null)
  const last = shownEntries(log).at(-1)?.id
  const over = params["saved"] === undefined ? [] : (thingOf(kind).ends ?? [])
  const before = log.entries.flatMap((entry): ChatEntry[] => {
    if (!isCard(entry) || entry.thread !== log.thread) return [entry]
    if (over.includes(entry.kind)) return []
    if (thingKey(entry.kind, entry.params) !== key) return [entry]
    if (entry.unsaved === true && !entry.folded) return [entry]
    const fold = foldOf(entry)
    // The one the owner has full size stays there, and is a fold once they close it.
    if (unasked && entry.id === log.full) return [fold]
    if (quiet) return [entry]
    if (log.full !== null && log.stack.includes(entry.id)) return [entry]
    // Nor does what opens by itself take a card from the owner while they are in it.
    if (unasked && entry.id === log.active && !entry.folded) return [entry]
    return entry.folded || entry.id === last ? [] : [fold]
  })
  const card: CardEntry = {
    type: "card",
    thread: log.thread,
    id,
    kind,
    params,
    folded: false,
    ...(quiet ? { quiet } : {}),
  }
  return {
    ...log,
    entries: [...before, ...words, card],
    active: unasked ? log.active : id,
    full: full ? id : unasked ? log.full : null,
    stack: full ? stackedWith(log, id) : log.stack,
    show: quiet
      ? log.show
      : { id: words[0]?.id ?? id, ...(unasked ? {} : { focus: id }) },
    announced: quiet ? id : log.announced,
    still: quiet,
  }
}

/** Shows the announced card, and folds the earlier ones of its kind that were left open for it. */
function goToAnnounced(log: ChatLog): ChatLog {
  const card = announcedCard(log)
  if (card === undefined) return { ...log, announced: null }
  const key = thingKey(card.kind, card.params)
  return {
    ...log,
    entries: log.entries.flatMap((entry): ChatEntry[] =>
      !isCard(entry) ||
      entry === card ||
      entry.thread !== log.thread ||
      thingKey(entry.kind, entry.params) !== key ||
      (entry.unsaved === true && !entry.folded)
        ? [entry]
        : entry.folded
          ? []
          : [foldOf(entry)]
    ),
    active: card.id,
    show: { id: card.id, focus: card.id },
    announced: null,
    still: false,
  }
}

function withTurn(log: ChatLog, said: TurnEntry): ChatLog {
  const { id, turn } = said
  if (log.entries.some((entry) => entry.id === id))
    return {
      ...log,
      entries: log.entries.map((entry) => (entry.id === id ? said : entry)),
    }
  // The answer to a stopped question goes before those asked since, so the last one asked stays the
  // latest. Ids count up.
  const asked = log.entries.findIndex(
    (entry) => entry.type === "turn" && Number(entry.id) > Number(id)
  )
  return {
    ...log,
    still: log.still && turn.status !== "running",
    entries:
      asked === -1
        ? [...log.entries, said]
        : [...log.entries.slice(0, asked), said, ...log.entries.slice(asked)],
  }
}

export function chatLog(log: ChatLog, action: ChatAction): ChatLog {
  switch (action.type) {
    case "restore": {
      const cards = action.cards.map((card): CardEntry => ({
        ...card,
        type: "card",
        thread: log.thread,
      }))
      const newest = cards.filter((card) => !card.folded).at(-1)
      const restored: ChatLog = {
        ...log,
        entries: [...cards, ...log.entries],
        full: cards.some((card) => card.id === action.full)
          ? action.full
          : null,
        // Which of them lay under it is not kept, so all of them stay until it is left.
        stack: cards.filter((card) => !card.folded).map(({ id }) => id),
      }
      return {
        ...restored,
        ...(restored.full === null
          ? { entries: backInChat(restored), stack: [] }
          : {}),
        show: newest === undefined ? null : { id: newest.id },
      }
    }
    case "open":
      return openCard(log, action)
    case "go":
      return goToAnnounced(log)
    case "touch":
      return log.active === action.id && log.announced !== action.id
        ? log
        : {
            ...log,
            active: action.id,
            announced: log.announced === action.id ? null : log.announced,
          }
    case "unsaved":
      return {
        ...log,
        entries: log.entries.map((entry) =>
          isCard(entry) && entry.id === action.id
            ? { ...entry, unsaved: action.unsaved }
            : entry
        ),
      }
    case "full": {
      const { id } = action
      const full = log.entries.some((entry) => entry.id === id) ? id : null
      const entries = full === null ? backInChat(log) : log.entries
      return {
        ...log,
        // What a full-size card said had just happened has been read once it is left.
        entries: entries.map((entry) =>
          isCard(entry) && entry.id === log.full && entry.id !== id
            ? { ...entry, params: lastingParams(entry.kind, entry.params) }
            : entry
        ),
        full,
        stack: full === null ? [] : stackedWith(log, full),
      }
    }
    case "turn":
      return withTurn(log, action)
    case "drop-turn":
      return {
        ...log,
        entries: log.entries.filter((entry) => entry.id !== action.id),
      }
    case "retry":
      return {
        ...log,
        entries: [
          ...log.entries,
          { type: "retry", id: action.id, request: action.request },
        ],
      }
    case "turns-stored":
      return {
        ...log,
        entries: log.entries.filter((entry) => entry.type !== "turn"),
      }
    case "thread":
      return {
        ...log,
        entries: log.entries.filter(isCard),
        thread: action.id,
        full: null,
        stack: [],
        show: null,
      }
  }
}

/** The cards of `thread` a reload brings back: which things, and nothing they show. */
export function keptCards(log: ChatLog, thread: string): KeptCard[] {
  return log.entries.flatMap((entry) =>
    isCard(entry) && entry.thread === thread
      ? [
          {
            id: entry.id,
            kind: entry.kind,
            params: lastingParams(entry.kind, entry.params),
            folded: entry.folded,
          },
        ]
      : []
  )
}
