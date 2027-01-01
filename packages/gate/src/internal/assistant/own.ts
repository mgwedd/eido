import {
  ACCESS_HIDES,
  HIDDEN,
  beforeQuote,
  findPrivate,
  foldText,
  isAfter,
  isBefore,
  isSubject,
  isWritten,
  maskedText,
  once,
  PERSON_STAND_IN,
  readTitle,
  sameItem,
} from "@eido/schemas"
import type {
  AccessArea,
  AccessHide,
  Between,
  GateAssistantApart,
  MaskOptions,
} from "@eido/schemas"
import { itemWrites, mailWrites } from "../party-writes"
import type { ItemKind, ItemWrite, MailWrite } from "../party-writes"
import { between, realText } from "../written"
import type { AssistantContext } from "./types"

// What a party reads back of what it wrote by stand-in (ADR 0025). The real people are in it now, so
// a name there would say who a stand-in is. It is the item that is treated differently and never a
// name: what the party wrote reads as it wrote it, and what is left reads [hidden]. Nothing here
// looks for a name, or compares a text with one that the party has not seen. So a name it guessed
// reads the same whether it is the right one or not.

type Reader = Pick<AssistantContext, "db" | "party" | "people">

const STAND_INS = new RegExp(PERSON_STAND_IN, "gu")

/**
 * A text the party wrote, as it reads it: only a password or a code in it is hidden. A stand-in is
 * neither, though it stands beside a word such as "code" and has digits in it.
 */
export function ownWords(
  asWritten: string,
  terms: MaskOptions["terms"]
): string {
  const standIns = [...asWritten.matchAll(STAND_INS)].map(
    ({ 0: standIn, index }) => ({ from: index, to: index + standIn.length })
  )
  const hidden = new Uint8Array(asWritten.length)
  // Read by itself: what else is on the item may hold a name.
  const { stretches } = findPrivate(asWritten, { hide: [], terms })
  for (const { at, value, given = { at, value } } of stretches)
    // "The code is [Person KQR26], as ever" gives none away.
    if (!standIns.some(({ from, to }) => from <= given.at && given.at < to))
      hidden.fill(1, given.at, given.at + given.value.length)
  for (const { from, to } of standIns) hidden.fill(0, from, to)
  if (!hidden.includes(1)) return asWritten
  const text = Array.from({ length: asWritten.length }, (_, i) =>
    hidden[i] !== 1 ? asWritten.charAt(i) : hidden[i - 1] === 1 ? "" : HIDDEN
  ).join("")
  return maskedText([{ text }])
}

/** What the party wrote with nobody in it, to stand beside another text while that is masked. */
export const withoutStandIns = (asWritten: string): string =>
  asWritten.replace(STAND_INS, HIDDEN)

// Every call of a tool has a context of its own.
const itemsBy = once(({ db, party }: Reader) => itemWrites(db, party))
const mailBy = once(({ db, party }: Reader) => mailWrites(db, party))

/** The words around the names, and [hidden] for each name. */
const withGaps = (written: Between): string => written.join(HIDDEN)

/** The same text, whatever an app makes of its ends and line breaks. */
const same = (a: string, b: string): boolean => {
  const plain = (text: string) =>
    text.normalize("NFC").replace(/\r\n?/g, "\n").trim()
  return plain(a) === plain(b)
}

const areaOf = (kind: ItemKind): AccessArea =>
  kind === "event" ? "calendar" : "todos"

/** How a text field of an item reads; undefined as any other does. */
export type OwnItem = (key: string, value: string) => string | undefined

/**
 * An item that goes back to a proposal of the party's with stand-ins in it, or undefined. A field
 * that is exactly what the party wrote reads as it wrote it, with its stand-ins, or with [hidden]
 * for each while those cannot be read. Any other is hidden whole: somebody else had a hand in it.
 *
 * One whose making has no known end is found by its title, with gaps for the names: so is every
 * other item with such a title that may have been made about then, whoever it names.
 */
export function ownItem(
  context: Reader,
  item: {
    kind: ItemKind
    id: string
    title: string
    /** When it was made, and when it was last changed, as far as its app says. */
    made?: string | null | undefined
    changed?: string | null | undefined
  }
): OwnItem | undefined {
  const all = itemsBy(context).filter((write) => write.item === item.kind)
  if (all.length === 0) return undefined
  const title = readTitle(item.title)
  const writes = [
    ...all.filter(
      ({ id }) => id !== undefined && sameItem(areaOf(item.kind), id, item.id)
    ),
    ...all.filter(
      ({ id, since, texts }) =>
        id === undefined &&
        !isBefore(item.made ?? item.changed, since) &&
        !isAfter(item.made, since) &&
        texts.some(
          (text) => text.key === "title" && isWritten(between(text), title)
        )
    ),
  ]
  const byStandIn = writes.filter(({ wording }) => wording !== null)
  if (byStandIn.length === 0) return undefined
  const made = byStandIn.some((write) => write.made)
  return (key, value) => {
    const holds = ({ texts }: ItemWrite) =>
      texts.some((text) => text.key === key)
    if (!made && !byStandIn.some(holds)) return undefined
    if (value === "") return value
    const last = writes.filter(holds).at(-1)
    // Nobody knows whether one that is not sure happened, so nothing may say that it seems to have.
    if (last?.sure !== true) return HIDDEN
    const index = last.texts.findIndex(
      (text) => text.key === key && same(realText(text), value)
    )
    const found = last.texts[index]
    if (found === undefined) return HIDDEN
    const written =
      last.wording === null ? undefined : context.people?.written(last.wording)
    return (
      (written?.length === last.texts.length ? written[index] : undefined) ??
      withGaps(between(found))
    )
  }
}

/** What is hidden where a party must not see who someone is: an address names them as well. */
const withoutPeople = (hide: readonly AccessHide[]): AccessHide[] =>
  ACCESS_HIDES.filter(
    (kind) => kind === "people" || kind === "contact" || hide.includes(kind)
  )

const words = (text: string): string[] =>
  foldText(text)
    .toLowerCase()
    .match(/[\p{L}\p{M}\p{N}]+/gu) ?? []
/** The words of three letters or more. */
const longWords = (text: string): number =>
  words(text).filter((word) => word.length >= 3).length
const run = (text: string): string => words(text).join(" ")

const hasGaps = ({ subject }: MailWrite): boolean => subject.length > 1

const titleOf = once(({ subject }: MailWrite) => readTitle(withGaps(subject)))
/** Whether one subject could be both of these, by what the party wrote of them alone. */
const couldBeOne = (a: MailWrite, b: MailWrite): boolean =>
  isSubject(a.subject, titleOf(b)) || isSubject(b.subject, titleOf(a))

type Alike = {
  mails: readonly MailWrite[]
  /** The words of their texts, in runs without a name between them. */
  words: readonly string[]
  /** Each line of their texts, with how many longer words it has. */
  lines: ReadonlyMap<string, number>
}
const groups = new WeakMap<MailWrite, Alike>()

/**
 * The emails of a party that cannot be told apart from each other by their subjects, one after the
 * other. What reads differently for one of them would say which of them a mail goes back to.
 */
function alike(all: readonly MailWrite[], mail: MailWrite): Alike {
  const known = groups.get(mail)
  if (known !== undefined) return known
  const mails = [mail]
  let rest = all.filter((one) => one !== mail)
  // The list grows while it is read, so each that is added is compared with the rest as well.
  for (const one of mails) {
    const near = new Set(rest.filter((other) => couldBeOne(one, other)))
    mails.push(...near)
    rest = rest.filter((other) => !near.has(other))
  }
  const bodies = mails.map(({ body }) => body)
  const found: Alike = {
    mails,
    words: [...new Set(bodies.flat().map(run))],
    lines: new Map(
      bodies
        .flatMap((body) => withGaps(body).split("\n"))
        .filter((line) => words(line.replaceAll(HIDDEN, "")).length > 0)
        .map((line) => [readTitle(line).folded, longWords(line)])
    ),
  }
  for (const one of mails) groups.set(one, found)
  return found
}

/** A text up to where it starts to repeat another mail. */
function upToQuote(raw: string): string {
  const { text, quotes } = beforeQuote(raw)
  return quotes ? `${text}${HIDDEN}` : text
}

/** So many of them as somebody else wrote them are not there by chance, and so many are a quote. */
const REPEATED = 3
const QUOTED = 6

/**
 * A text of somebody else, already masked, without what it repeats of the party's: a name the party
 * guessed may be in that. A line of its own is hidden, and with a long one all that follows. It goes
 * by the masked text and the party's own words alone, so it says nothing that those do not.
 */
function withoutOwn(masked: string, own: Alike): string {
  /** How many of the party's words a line repeats; undefined for a line that is not its own. */
  const repeats = (line: string): number | undefined => {
    const pieces = line.split(HIDDEN).filter((piece) => words(piece).length > 0)
    if (pieces.length === 0) return undefined
    const title = readTitle(line)
    const whole =
      own.lines.get(title.folded) ??
      (line.includes(HIDDEN)
        ? [...own.lines].find(([one]) => isWritten([one], title))?.[1]
        : undefined)
    if (whole !== undefined) return whole
    const size = longWords(pieces.join(" "))
    return size >= REPEATED &&
      pieces.every((piece) =>
        own.words.some((text) => text.includes(run(piece)))
      )
      ? size
      : undefined
  }
  const kept: string[] = []
  for (const line of masked.split("\n")) {
    const repeated = repeats(line)
    kept.push(repeated === undefined ? line : HIDDEN)
    if (repeated !== undefined && repeated >= QUOTED) break
  }
  return kept.join("\n").replace(/\[hidden\](?:\s*\[hidden\])+/gu, HIDDEN)
}

/** A mail that goes back to an email the party proposed, by its subject. */
export type OwnMail = {
  /** What is hidden of it for the party. */
  hide: readonly AccessHide[]
  /**
   * Whom it is from or with is only hidden, with no stand-in. The party either sees names in other
   * mail, or knows somebody on such an email by address: a stand-in would say who that is.
   */
  whoPlainly: boolean
  /** How its subject reads. */
  about: (terms: MaskOptions["terms"]) => string
  /** Its text as it stands, up to where it starts to repeat another mail. */
  upToQuote: (raw: string) => string
  /** That text once it is masked, without the lines that are the party's own. */
  withoutOwn: (masked: string) => string
}

/**
 * How a mail with this subject reads that would read by `hide` otherwise. Undefined for one the
 * party did not write about, and for one where it wrote every address itself and may see people.
 */
export function ownMail(
  context: Reader,
  titled: string | undefined,
  hide: readonly AccessHide[],
  at?: string
): OwnMail | undefined {
  const all = mailBy(context)
  if (titled === undefined || all.length === 0) return undefined
  const title = readTitle(titled)
  const found = all.filter(
    ({ since, subject, changed }) =>
      (isSubject(subject, title) ||
        (changed !== undefined && isSubject([changed], title))) &&
      !isBefore(at, since)
  )
  // One the owner changed goes first, and then one with a name put in: a subject that only guesses
  // at the name reads as that one does.
  const is =
    found.find(({ changed }) => changed !== undefined) ??
    found.find(hasGaps) ??
    found[0]
  if (is === undefined) return undefined
  const near = alike(all, is)
  // The mail may go back to any that it fits, and to any that reads as one of those.
  const could = [...found, ...near.mails]
  const hidden = hide.includes("people")
  if (!hidden && !could.some(({ byStandIn }) => byStandIn)) return undefined
  const gaps = is.changed === undefined ? near.mails.filter(hasGaps) : []
  const reads = new Set(
    (gaps.length === 0 ? [is] : gaps).map(({ subject, changed }) =>
      changed === undefined ? withGaps(subject) : HIDDEN
    )
  )
  const [subject = HIDDEN] = reads.size === 1 ? reads : []
  return {
    hide: withoutPeople(hide),
    whoPlainly: !hidden || could.some(({ byAddress }) => byAddress),
    about: (terms) => `${title.prefix}${ownWords(subject.trim(), terms)}`,
    upToQuote,
    withoutOwn: (masked) => withoutOwn(masked, near),
  }
}

/** The most that an ask job names of each. The gate looks at what an answer used as well. */
const MOST_APART = 5_000

/**
 * What the party's question may not draw on, and a search finds by its subject alone. Where people
 * show, the model would read who a stand-in is, and "yes" is an answer. Where they are hidden
 * (`hides`), it would read a guess the party wrote itself only if that is wrong, so no mail of its
 * own is left in then. It says where a name stands, and not whose. Undefined for nothing.
 */
export function ownApart(
  context: Reader,
  hides: boolean
): GateAssistantApart | undefined {
  const writes = itemsBy(context).filter(({ wording }) => wording !== null)
  const items = writes.flatMap(({ item, id }) =>
    id === undefined ? [] : [{ area: areaOf(item), id }]
  )
  const titled = [
    ...writes
      .filter(({ id }) => id === undefined)
      .flatMap(({ item, texts, since }) =>
        texts
          .filter(({ key }) => key === "title")
          .map((text) => ({
            area: areaOf(item),
            between: [...between(text)],
            since,
          }))
      ),
    ...mailBy(context)
      .filter(({ byStandIn }) => byStandIn || hides)
      .flatMap(({ subject, changed, since }) => [
        { area: "email" as const, between: [...subject], since },
        ...(changed === undefined
          ? []
          : [
              {
                area: "email" as const,
                between: [changed],
                since,
                changed: true as const,
              },
            ]),
      ]),
  ]
  return items.length === 0 && titled.length === 0
    ? undefined
    : { items: items.slice(-MOST_APART), titled: titled.slice(-MOST_APART) }
}
