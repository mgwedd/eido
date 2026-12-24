import { looksLikeRoleSender } from "../obligations/senders"
import { isTheirs } from "./facts"
import type { Facts, InboxMessage, Mail } from "./facts"
import type { FiledEntry, Category, GroupKind, Why } from "./types"
import { isCategory, KEPT, STUCK } from "./types"
import {
  attentionOf,
  categoryOf,
  fold,
  isReadable,
  localPart,
  siteOf,
} from "./words"

// Decides, for every message of the inbox, which group it is in. A thread is sorted as one, and the
// first rule that fits decides. The rules that keep mail in the inbox come first, and a rule that
// clears mail needs a sign that a program sent it; anything else stays, in `unsure`.

const DAY_MS = 86_400_000
/** Mail this new has perhaps not been seen yet. */
const RECENT_DAYS = 3
/** Words of a deadline, of money or of security hold a message this long. */
export const ATTENTION_DAYS = 60
/** A sender whose list mail came at least this often is a list, whatever its address looks like. */
const STEADY = 3
/** A sender has a habit once so much of their mail was filed. */
const MIN_FILED = 3
/** A clear request names 30 groups at most, and the categories take eight. */
const MAX_LABEL_GROUPS = 20

export interface OwnMailbox {
  id: string
  kind: "label" | "folder"
  name: string
  /** Set for the label that clearing this category puts on: its senders belong there. */
  category?: Category
}

export interface Place {
  /** The group's id. */
  group: string
  kind: GroupKind
  why: Why
  /** For a group made from one of the owner's labels or folders. */
  own?: OwnMailbox
}

export interface Sorted {
  /** The place of each message, in the order of the facts. */
  places: Place[]
  /** Senders only the local model can place: a program's by all signs, but of what kind? */
  guessable: string[]
}

export interface Preferences {
  /** The owner's moves: a group's id, or null to keep the sender in the inbox. */
  senders: ReadonlyMap<string, string | null>
  /** The local model's answers; null when it was not sure. */
  guesses: ReadonlyMap<string, Category | null>
  filed: readonly FiledEntry[]
  /** The owner's labels and folders by the id of their group. */
  mailboxes: ReadonlyMap<string, OwnMailbox>
  /** Whether the body of a mail speaks to its reader the way a person does. */
  readsPersonal: (sha256: string) => boolean
}

/** Mail services people have their own address at. A company writes from its own domain. */
const PERSONAL_SITES: ReadonlySet<string> = new Set(
  "gmail googlemail outlook hotmail msn yahoo ymail rocketmail icloud aol proton protonmail gmx zoho fastmail tutanota tuta yandex naver daum hanmail laposte wanadoo libero virgilio t-online freenet comcast verizon sbcglobal btinternet bigpond optusnet terra seznam onet interia ziggo kpnmail".split(
    " "
  )
)
const PERSONAL_DOMAINS: ReadonlySet<string> = new Set(
  "live.com live.co.uk live.nl live.fr me.com mac.com pm.me mail.com mail.ru web.de free.fr sfr.fr orange.fr hey.com sky.com att.net shaw.ca telus.net rogers.com uol.com.br bol.com.br ya.ru qq.com 163.com 126.com wp.pl o2.pl".split(
    " "
  )
)
/** What stands behind a discussion list's address is people. */
const DISCUSSION =
  /(?:^|\.)(?:googlegroups\.com|groups\.io|freelists\.org|lists?\.[^@]+)$/
/** Authorities, courts and schools. What they write is never swept away on a rule of thumb. */
const AUTHORITY =
  /(?:^|\.)(?:gov|gouv|gob|govt|mil|judiciary|courts?|admin|bund|europa)(?:\.[a-z]{2,3}){0,2}$|\.edu(?:\.[a-z]{2})?$|\.ac\.[a-z]{2}$|\.int$/
const NO_REPLY = /no[-_.]?reply|do[-_.]?not[-_.]?reply/
const GREETING =
  /^(?:hello|hi|hey|contact|office|mail|email|post|kontakt|bonjour|hola|ciao|ola|community|editors?|editorial|digest|press|events?|calendar|invites?|careers|jobs|customer(?:service|care)?|member(?:s)?|welcome|messages?|automail|robot|bot|crew|friends)$/

const domainOf = (address: string): string =>
  address.slice(address.lastIndexOf("@") + 1)
const isPersonalAddress = (address: string): boolean =>
  PERSONAL_SITES.has(siteOf(address)) || PERSONAL_DOMAINS.has(domainOf(address))

/** Whether an address is a mailbox of a service rather than of someone. */
const isService = (address: string): boolean =>
  looksLikeRoleSender(address) ||
  GREETING.test(localPart(address)) ||
  localPart(address) === siteOf(address)

type Verdict = "certain" | "possible" | "none"

/** What the whole inbox says of its senders, by the mail that is theirs. */
class Senders {
  readonly #steady: ReadonlySet<string>
  readonly #colleagues: ReadonlySet<string>

  constructor(facts: Facts) {
    const seen = new Map<string, { mails: number; steady: boolean }>()
    for (const message of facts.messages) {
      if (!isTheirs(message)) continue
      const { mail } = message
      const { sender, bulk, reply } = mail
      const known = seen.get(sender) ?? { mails: 0, steady: true }
      known.mails += 1
      known.steady &&= bulk !== null && !reply
      seen.set(sender, known)
    }
    this.#steady = new Set(
      [...seen]
        .filter(([, { mails, steady }]) => steady && mails >= STEADY)
        .map(([sender]) => sender)
    )
    this.#colleagues = new Set(
      [...facts.own]
        .filter((address) => !isPersonalAddress(address))
        .map(domainOf)
    )
  }

  /**
   * How sure it is that a program sent a mail. `possible` has a sign of one and may still be a
   * person: a lone mail to a list from someone's own address, or a shop's shared mailbox.
   */
  verdict({ sender, bulk, reply, via }: Mail): Verdict {
    if (
      via ||
      sender === "" ||
      AUTHORITY.test(domainOf(sender)) ||
      DISCUSSION.test(domainOf(sender))
    )
      return "none"
    if (NO_REPLY.test(localPart(sender))) return "certain"
    if (isPersonalAddress(sender)) return "none"
    const service = isService(sender)
    if (service && bulk !== null) return "certain"
    if (this.#colleagues.has(domainOf(sender))) return "none"
    if (this.#steady.has(sender)) return "certain"
    return !reply && (service || bulk !== null) ? "possible" : "none"
  }
}

/** The label or folder most of a sender's filed mail is in, for each sender with a habit. */
function habits(
  filed: readonly FiledEntry[],
  mailboxes: ReadonlyMap<string, OwnMailbox>
): Map<string, OwnMailbox> {
  const byName = new Map(
    [...mailboxes.values()].map((own) => [`${own.kind}\0${own.name}`, own])
  )
  const senders = new Map<
    string,
    { all: Set<string>; by: Map<OwnMailbox, number> }
  >()
  for (const { kind, name, id, sender } of filed) {
    const own = byName.get(`${kind}\0${name}`)
    if (own === undefined || sender === "") continue
    const known = senders.get(sender) ?? { all: new Set(), by: new Map() }
    known.all.add(id)
    known.by.set(own, (known.by.get(own) ?? 0) + 1)
    senders.set(sender, known)
  }
  const found = new Map<string, OwnMailbox>()
  for (const [sender, { all, by }] of senders)
    for (const [own, count] of by)
      if (count >= MIN_FILED && count * 2 > all.size) {
        found.set(sender, own)
        break
      }
  return found
}

/** The habits that get a group: the ones with the most inbox mail. */
function usedHabits(
  facts: Facts,
  all: ReadonlyMap<string, OwnMailbox>
): Map<string, OwnMailbox> {
  const counts = new Map<OwnMailbox, number>()
  for (const { sender } of facts.messages) {
    const own = all.get(sender)
    if (own !== undefined) counts.set(own, (counts.get(own) ?? 0) + 1)
  }
  const used = new Set(
    [...counts]
      .sort(([a, x], [b, y]) => y - x || (a.id < b.id ? -1 : 1))
      .slice(0, MAX_LABEL_GROUPS)
      .map(([own]) => own)
  )
  return new Map([...all].filter(([, own]) => used.has(own)))
}

const place = (group: string, kind: GroupKind, why: Why): Place => ({
  group,
  kind,
  why,
})
const UNSURE = place("unsure", "unsure", "unsure")

const ownPlace = (own: OwnMailbox, why: Why): Place =>
  own.category === undefined
    ? { group: own.id, kind: "label", why, own }
    : place(own.category, own.category, why)

export function sortInbox(
  facts: Facts,
  preferences: Preferences,
  now: Date
): Sorted {
  const { senders: moves, guesses, mailboxes } = preferences
  const senders = new Senders(facts)
  const habit = usedHabits(facts, habits(preferences.filed, mailboxes))
  const guessable = new Set<string>()

  const time = (date: string | null | undefined): number =>
    date === null || date === undefined ? Number.NaN : Date.parse(date)
  /** The later of the two dates known of a message, so a wrong one cannot make it look old. */
  const receivedAt = ({ date, mail }: InboxMessage): number => {
    const known = [time(date), time(mail?.date)].filter(Number.isFinite)
    return known.length === 0 ? Number.NaN : Math.max(...known)
  }

  /** Where the owner put this sender, or undefined. */
  const moved = (sender: string): Place | undefined => {
    const to = moves.get(sender)
    if (to === undefined || to === null) return undefined
    if (isCategory(to)) return place(to, to, "owner")
    const own = mailboxes.get(to)
    return own === undefined ? undefined : ownPlace(own, "owner")
  }
  /** The owner said that this sender's mail may go, by moving it or on the Mail page. */
  const mayGo = (sender: string): boolean =>
    moved(sender) !== undefined || facts.marked.has(sender)

  /** The place of one message, once nothing in its thread keeps it in the inbox. */
  const clear = (mail: Mail, old: boolean): Place => {
    const { sender, sha256, bulk } = mail
    const move = moved(sender)
    if (move !== undefined) return move
    const own = habit.get(sender)
    if (own !== undefined) return ownPlace(own, "label")
    const verdict = senders.verdict(mail)
    const category = categoryOf(fold(mail.subject), sender)
    if (verdict === "certain") {
      const kind = category ?? (bulk === "list" ? "newsletters" : "notices")
      return place(kind, kind, bulk ?? "service")
    }
    if (facts.marked.has(sender)) {
      const kind = category ?? "notices"
      return place(kind, kind, "owner")
    }
    if (verdict === "none") return UNSURE
    // A shop's shared mailbox: a program's receipt and a person's question come from one address.
    if (bulk === null) {
      if (!(old && category !== null) && preferences.readsPersonal(sha256))
        return UNSURE
      if (category !== null) return place(category, category, "service")
    }
    guessable.add(sender)
    const guess = guesses.get(sender)
    return guess === undefined || guess === null
      ? UNSURE
      : place(guess, guess, "model")
  }

  const placeThread = (thread: string, messages: InboxMessage[]): Place => {
    const mails = messages.flatMap(({ mail }) => mail ?? [])
    const all = [...mails, ...(facts.elsewhere.get(thread) ?? [])]
    const from = new Set([
      ...messages.map(({ sender }) => sender),
      ...all.map(({ sender }) => sender),
    ])
    if ([...from].some((sender) => moves.get(sender) === null))
      return place(KEPT, "unsure", "owner")
    if (mails.some(({ suspicious }) => suspicious))
      return place("suspicious", "suspicious", "suspicious")
    if (facts.owed.has(thread)) return place("replies", "replies", "reply")
    if (facts.due.has(thread)) return place("dates", "dates", "deadline")
    if (messages.some(({ starred }) => starred))
      return place("starred", "starred", "starred")
    const people = all.filter(
      ({ own, person, sender }) => (own || person !== null) && !mayGo(sender)
    )
    // The owner's own answer to a sender they let go is no reason to keep the thread.
    const others = [...from].filter((sender) => !facts.own.has(sender))
    if (
      people.some(({ own }) => !own) ||
      (people.length > 0 && !(others.length > 0 && others.every(mayGo)))
    )
      return place(
        "people",
        "people",
        people.some(({ own, person }) => own || person === "known")
          ? "wrote_to"
          : "person"
      )
    if (messages.some(({ mail, unclear }) => mail === undefined || unclear))
      return UNSURE
    const dates = messages.map(receivedAt)
    if (dates.some(Number.isNaN)) return UNSURE

    const isOld = (index: number): boolean =>
      now.getTime() - (dates[index] ?? now.getTime()) > ATTENTION_DAYS * DAY_MS
    for (const [index, mail] of mails.entries()) {
      if (isOld(index)) continue
      // Words in a script the rules cannot read may say anything.
      if (!isReadable(mail.subject) && !mayGo(mail.sender)) return UNSURE
      const asks = attentionOf(fold(mail.subject), mail.bulk === "list")
      if (asks === "care") return UNSURE
      if (asks === "date") return place("dates", "dates", "deadline")
    }
    const newest = dates.indexOf(Math.max(...dates))
    const places = mails.map((mail, index) => clear(mail, isOld(index)))
    const last = places[newest] ?? UNSURE
    if (
      now.getTime() - Math.max(...dates) < RECENT_DAYS * DAY_MS &&
      last.why !== "owner"
    )
      return place("recent", "recent", "recent")
    // One message nobody could place keeps its whole thread.
    return places.some((one) => one === UNSURE) ? UNSURE : last
  }

  const threads = new Map<string, InboxMessage[]>()
  for (const message of facts.messages) {
    const known = threads.get(message.thread)
    if (known === undefined) threads.set(message.thread, [message])
    else known.push(message)
  }
  const placeOf = new Map(
    [...threads].map(([thread, messages]) => [
      thread,
      placeThread(thread, messages),
    ])
  )
  const stuck = place(STUCK, "unsure", "unsure")
  return {
    places: facts.messages.map((message) =>
      message.stuck ? stuck : (placeOf.get(message.thread) ?? UNSURE)
    ),
    guessable: [...guessable],
  }
}
