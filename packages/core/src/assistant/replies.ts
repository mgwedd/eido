import type { DatabaseSync } from "node:sqlite"
import { containsAddress, datedFirst } from "@eido/gate"
import { datesShown, joinReading, onlyNames, seeZone } from "@eido/schemas"
import type { AccessHide, GateAssistantReplyTracking } from "@eido/schemas"
import { listedOn } from "../access/listed"
import type { ThreadMail } from "../access/look"
import { accessTo } from "../access/rules"
import type { AccessRules } from "../access/rules"
import { cutFor, forReader, withoutPasswords } from "../access/summary"
import type { HiddenFrom } from "../access/summary"
import { namesOn } from "../access/text"
import type { AccessUnit } from "../access/units"
import { counterpartyReader } from "../index/counterparty"
import type { ReplyDirection } from "../index/counterparty"
import { parseAddress } from "../propose/draft-recipients"

// Core's answer to the gate's reply_tracking job (#1337, ADR 0018 amendment): counts and ages of
// the open reply obligations (obligations/replies.ts), and the oldest threads with the other
// party's display name and the subject. A thread counts as far as the owner's access rules give the
// asker every mail in it (ADR 0023): one with a closed mail in it is left out of all of this. Never
// a body or an attachment, and an address only of the mail to answer, for the gate to decide by: a
// name or subject that holds one (by the gate's detector, which the gate applies again) is dropped.
// A text conversation is not counted or listed (ADR 0017). Who the other party is, the names in the
// subject and the whole subject line go along for the gate alone, to tell who a stand-in stands for
// and what the asker wrote by one (ADR 0025).

export const MAX_THREADS = 25
const MAX_SUBJECT = 200
const DAY_MS = 86_400_000

type Tally = GateAssistantReplyTracking["owed"]
type Thread = GateAssistantReplyTracking["threads"][number]
type Row = Record<string, unknown>

const text = (row: Row, key: string): string | null =>
  typeof row[key] === "string" ? row[key] : null

/** Whole days from `occurredAt` to `now`, or null when it is missing or unreadable. */
function ageDays(occurredAt: string | null, now: Date): number | null {
  if (occurredAt === null) return null
  const at = Date.parse(occurredAt)
  if (!Number.isFinite(at)) return null
  return Math.max(0, Math.floor((now.getTime() - at) / DAY_MS))
}

/** A mail's subject without a password in it, for the gate to hide the rest that is hidden. */
const subjectOf = (unit: AccessUnit, hidden: HiddenFrom): string | null => {
  const { about, passwords = [], ...mail } = forReader(unit, hidden)
  return about === undefined || containsAddress(about)
    ? null
    : cutFor(
        "about",
        { ...mail, about: withoutPasswords(about, mail, passwords, hidden) },
        hidden,
        MAX_SUBJECT
      )
}

/** The names of one thread that the gate can be told of. */
const MAX_NAMES = 60

const wordsOf = (name: string): string[] =>
  name.split(/[^\p{L}\p{M}\p{N}'\u2019-]+/u).filter((word) => word !== "")

/** Whether a subject holds a word of a name. */
const holdsPart = (subject: string | null, name: string): boolean =>
  onlyNames(subject ?? "", wordsOf(name)).some((segment) => "text" in segment)

/** Whom the reply is owed to or waited on from, where eido is sure of them. */
function personOf(
  mail: AccessUnit | undefined,
  party: string | null
): Thread["person"] {
  const address = parseAddress(party ?? "")
  return mail?.people.find((one) => one.address === address)
}

/** Who asks, by the id the owner's rules know them by, and those rules. */
export interface Asker extends AccessRules {
  party: string
}

/** The owner's mail, as `access/` reads it. */
export interface Mails {
  /** The mails of the thread a mail is in, with what was judged of each (`access/look.ts`). */
  threadOf: (mail: string) => readonly ThreadMail[]
  read: (mail: string) => AccessUnit | undefined
}

/** One open reply the asker may know of. */
interface Open {
  row: Row
  direction: ReplyDirection
  days: number | null
  /** The least any mail of its thread gives. */
  level: Pick<Thread, "see" | "hide">
  mail: ThreadMail
  sensitive: boolean
}

const dated = ({ level }: Open): boolean => datesShown(level)

/** The mail to answer, for the gate to decide on again. */
const factOf = ({
  id,
  addresses,
  others,
  senderKinds,
  matches,
}: ThreadMail): Thread["mail"] => ({
  id,
  addresses: [...addresses],
  ...(others.length === 0 ? {} : { others: [...others] }),
  ...(senderKinds === undefined ? {} : { senderKinds: [...senderKinds] }),
  matches,
})

/**
 * The open replies owed and waited on, read from core's obligation index, as far as the rules open
 * them to whoever asks.
 */
export function replyTracking(
  db: DatabaseSync,
  now: Date,
  { party, layers, terms, flags }: Asker,
  { threadOf, read }: Mails
): GateAssistantReplyTracking {
  const rows = db
    .prepare(
      `SELECT o.direction, o.party, o.doc_id, dt.occurred_at
       FROM obligations o
       JOIN documents d ON d.sha256 = o.doc_id
       LEFT JOIN document_text dt ON dt.sha256 = d.sha256
       WHERE o.status = 'open' AND o.direction IN ('owed', 'waiting')
         AND d.source <> 'messages'
       ORDER BY dt.occurred_at ASC NULLS LAST, o.id ASC`
    )
    .all()
  const tallies: Record<ReplyDirection, Tally> = {
    owed: { count: 0, oldestDays: null },
    waiting: { count: 0, oldestDays: null },
  }
  const told: Open[] = []
  for (const row of rows) {
    const id = String(row["doc_id"])
    const mails = threadOf(id)
    const mail = mails.find(({ version }) => version === id)
    if (mail === undefined) continue
    const { see, hide } = mails
      .map((one) => accessTo(layers, one, one.matches, party))
      .reduce<{ see: number; hide: readonly AccessHide[] }>(joinReading, {
        see: 100,
        hide: [],
      })
    const zone = seeZone(see)
    if (zone === "nothing") continue
    const open: Open = {
      row,
      direction: row["direction"] === "owed" ? "owed" : "waiting",
      days: ageDays(text(row, "occurred_at"), now),
      level: { see, hide: [...hide] },
      mail,
      sensitive: mails.some(({ sensitive }) => sensitive),
    }
    const tally = tallies[open.direction]
    tally.count++
    if (dated(open) && open.days !== null)
      tally.oldestDays = Math.max(tally.oldestDays ?? 0, open.days)
    if (zone !== "count") told.push(open)
  }
  const nameOf = counterpartyReader(db)
  // That one without a date is among the oldest would tell its age.
  const threads = datedFirst(told, dated, ({ mail }) => mail.id)
    .slice(0, MAX_THREADS)
    .map((open): Thread => {
      const { row, direction, level, mail, sensitive } = open
      const id = text(row, "doc_id")
      const whole = read(mail.version)
      const person = personOf(whole, text(row, "party"))
      const hidden: HiddenFrom = {
        hide: level.hide,
        terms,
        flags,
        listed: whole === undefined ? { shown: [] } : listedOn(layers, whole),
      }
      const subject =
        seeZone(level.see) === "who" || whole === undefined
          ? null
          : subjectOf(whole, hidden)
      const name = level.hide.includes("people")
        ? null
        : nameOf(id, text(row, "party"), direction)
      const names =
        whole === undefined
          ? []
          : [
              ...new Set(
                // The gate gives nothing of a thread that names an address, so the words of one do.
                namesOn(whole).flatMap((name) =>
                  name.includes("@") ? wordsOf(name) : [name]
                )
              ),
            ].filter((name) => holdsPart(subject, name))
      // A subject with more in it than the gate can be told of is not given.
      const tooMany = names.length > MAX_NAMES
      return {
        direction,
        counterparty:
          name === null || whole?.passwords === undefined
            ? name
            : withoutPasswords(name, whole, whole.passwords, hidden),
        subject: tooMany ? null : subject,
        days: dated(open) ? open.days : null,
        sensitive,
        ...level,
        mail: factOf(mail),
        ...(person === undefined ? {} : { person }),
        ...(tooMany || names.length === 0 ? {} : { names }),
        ...(whole?.titled === undefined ? {} : { titled: whole.titled }),
      }
    })
  return { ...tallies, threads }
}
