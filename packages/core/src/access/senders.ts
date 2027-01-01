import type { DatabaseSync } from "node:sqlite"
import { isDeepStrictEqual } from "node:util"
import { isPersonalDomain, matchEntry } from "@eido/schemas"
import type { AssistantWorkAccess } from "@eido/gate"
import { asciiAddress } from "../connectors/mail/address"
import { UNREAD_MIME } from "../connectors/mail/parse"
import { sentMailUnknown } from "../connectors/mail/sent"
import { senderKey } from "../mail/marks"
import { automated } from "../obligations/replies"
import { parseAddress } from "../propose/draft-recipients"

// Which kinds of sender a mail or a conversation is from (ADR 0023), as facts from the index. Only
// what the owner did counts towards a kind that opens something: a mail read from their own sent
// folder, or a text they wrote. What a mail says about itself, such as a From that names someone
// the owner knows, a claim to be a business or a copy to more people, can put its sender only in a
// kind that closes. `undefined` means that the index cannot tell. The rules then let every kind
// close and none open, which is more careful than any guess here.
//
// eido itself can send a mail an agent proposed, where the owner's rules let it, and that mail is in
// the sent folder too. The gate says which those are. None of them counts, and neither does a mail
// that could be one of them: otherwise an agent could open to itself the mail of whoever it writes to.

/** Ids from SENDER_KINDS in @eido/schemas. */
const WRITTEN = "written"
const BUSINESS = "written-business"
const NEW = "new"
const BULK = "bulk"

export type SenderKinds = readonly string[] | undefined

/** The mails eido sent without the owner's passkey, as the gate last said; undefined before it did. */
export type UnaskedMail = NonNullable<AssistantWorkAccess["unasked"]>

/** How far the date on a mail can be from when eido began to send it. */
const NEAR_MS = 86_400_000

/** Who a mail is from: `own` when the owner sent it. */
export interface MailAuthor {
  address: string
  own: boolean
}

export interface SenderReader {
  /**
   * Who a mail is really from, by its document id, as far as eido can say: exactly one sender, whose
   * domain the provider's own check showed it to be from, and the owner only for mail read from
   * their sent folder. Undefined for any other: then nobody on it may open anything.
   */
  authorOf: (sha256: string) => MailAuthor | undefined
  /** Of a mail, by its document id. */
  ofMail: (sha256: string) => SenderKinds
  /** Of a text conversation with these people. */
  ofChat: (chat: string, people: readonly string[]) => SenderKinds
  /** Of someone the owner typed into the test bench, who has no mail or conversation there. */
  ofTyped: (
    area: "email" | "texts",
    addresses: readonly string[]
  ) => SenderKinds
  /** Changes when a sender may have moved to another kind. */
  stamp: () => string
}

/** The other person of a chat its id says is direct, or undefined for a group. */
export const directHandle = (chat: string): string | undefined => {
  const handle = chat.split(";-;")[1]
  return handle === "" ? undefined : handle
}

const text = (value: unknown): string | null =>
  typeof value === "string" ? value : null

/** The message a mail answers: what In-Reply-To names, or else the last of its references. */
function answered(inReplyTo: unknown, references: unknown): string | undefined {
  const named = text(inReplyTo)?.trim() ?? ""
  if (named !== "") return named
  const list: unknown = JSON.parse(text(references) ?? "[]")
  const last: unknown = Array.isArray(list) ? list.at(-1) : undefined
  return typeof last === "string" ? last : undefined
}

/** A Message-ID without its angle brackets, which not everyone keeps. */
export const bareId = (id: string): string =>
  id.trim().replace(/^<(.*)>$/u, "$1")

const IN_SENT = "SELECT 1 FROM mail_sent WHERE sha256 = ?"
/**
 * The mails whose provider showed them to be from their From address. A pass is needed, and with
 * one a failed check still tells against the mail.
 */
const SHOWN = `SELECT 1 FROM mail_checks c WHERE c.sha256 = ? AND c.vouched = 1
  AND NOT EXISTS (SELECT 1 FROM mail_message_signals s WHERE s.sha256 = c.sha256
    AND s.kind IN ('spf_fail', 'dkim_fail', 'dmarc_fail'))`

/**
 * Who wrote each stored mail, in lower case and with their domain in ASCII form, where its provider
 * showed that it is from them.
 */
export function vouchedReader(
  db: DatabaseSync
): (sha256: string) => string | undefined {
  const shown = db.prepare(SHOWN)
  const authors = db.prepare(
    "SELECT address FROM mail_addresses WHERE sha256 = ? AND role = 'from'"
  )
  return (sha256) => {
    if (shown.get(sha256) === undefined) return undefined
    const [author, ...more] = authors.all(sha256)
    // Before it is put in lower case, which makes a plain letter of some that only look like one.
    const address = asciiAddress(String(author?.["address"]).trim())
    return address === undefined || more.length > 0
      ? undefined
      : (parseAddress(address) ?? undefined)
  }
}

/**
 * Whose mail each stored mail is, for what a mail may start by itself (ADR 0028). A mail of the
 * owner's has no author here: they start their routines themselves.
 */
export function authorReader(
  db: DatabaseSync,
  own: () => ReadonlySet<string>
): (sha256: string) => string | undefined {
  const vouched = vouchedReader(db)
  const sent = db.prepare(IN_SENT)
  return (sha256) => {
    const author = vouched(sha256)
    return author === undefined ||
      own().has(author) ||
      sent.get(sha256) !== undefined
      ? undefined
      : author
  }
}

export function createSenderReader(
  db: DatabaseSync,
  /** The owner's own addresses, in lower case. */
  own: () => ReadonlySet<string>,
  unasked: () => UnaskedMail | undefined
): SenderReader {
  const addressed = db.prepare(
    "SELECT role, address FROM mail_addresses WHERE sha256 = ? ORDER BY role, position"
  )
  const people = (sha256: string) =>
    addressed.all(sha256).map((row) => ({
      role: String(row["role"]),
      address: senderKey(String(row["address"])),
    }))
  const headers = db.prepare(
    "SELECT list_unsubscribe, auto_submitted, precedence FROM mail_message_facts WHERE sha256 = ?"
  )
  /** Whether a machine sent a mail, or undefined for one stored before that was kept. */
  function byMachine(sha256: string, sender: string): boolean | undefined {
    const row = headers.get(sha256)
    return row === undefined
      ? undefined
      : automated(
          {
            listUnsubscribe: row["list_unsubscribe"] === 1,
            autoSubmitted: text(row["auto_submitted"]),
            precedence: text(row["precedence"]),
          },
          sender
        )
  }
  const mark = db.prepare("SELECT 1 FROM mail_sender_marks WHERE address = ?")
  const marked = (address: string): boolean =>
    mark.get(senderKey(address)) !== undefined

  const lettersTo = db.prepare(
    `SELECT a.sha256, t.in_reply_to, t.references_json
     FROM mail_addresses a JOIN mail_sent s ON s.sha256 = a.sha256
     JOIN document_text t ON t.sha256 = a.sha256
     WHERE lower(trim(a.address)) = ? AND a.role = 'to'`
  )
  const messages = db.prepare(
    "SELECT sha256 FROM document_text WHERE message_id = ?"
  )

  /**
   * Whether the owner chose to write to an address on a mail they sent. "Reply all" copies in
   * whoever the other person had named, so in an answer to several people only the one it answers
   * counts, and whoever was not on that mail before. When that mail is not in the index, nobody can
   * say which of them the owner chose.
   */
  function chosen(
    sha256: string,
    address: string,
    parent: string | undefined
  ): boolean {
    const mine = own()
    const to = new Set(
      people(sha256)
        .filter((one) => one.role === "to" && !mine.has(one.address))
        .map((one) => one.address)
    )
    if (parent === undefined || to.size === 1) return true
    // One Message-ID can be on several mails, and one of them may be made to mislead: all must agree.
    const parents = messages.all(parent)
    return (
      parents.length > 0 &&
      parents.every((row) => {
        const roles = people(String(row["sha256"]))
        const replyTo = roles.filter((one) => one.role === "reply_to")
        const answers = replyTo.length === 1 ? "reply_to" : "from"
        const on = roles.filter((one) => one.address === address)
        // One that names several people is answered to all of them, whoever put them there.
        const alone = roles.filter((one) => one.role === answers).length === 1
        return (
          on.length === 0 || (alone && on.some((one) => one.role === answers))
        )
      })
    )
  }

  const kept = db.prepare(
    `SELECT d.source_ref, d.ingested_at, t.occurred_at, t.message_id
     FROM documents d JOIN document_text t ON t.sha256 = d.sha256 WHERE d.sha256 = ?`
  )
  const sentAs = db.prepare(
    `SELECT 1 FROM mail_sent s JOIN documents d ON d.sha256 = s.sha256
       WHERE d.source_ref IN (?1, ?2)
     UNION ALL
     SELECT 1 FROM mail_sent s JOIN document_text t ON t.sha256 = s.sha256
       WHERE t.message_id IN (?1, ?2) LIMIT 1`
  )

  /** Whether the owner had a say in a mail in their sent folder; undefined when nobody can tell. */
  function theirs(sha256: string): boolean | undefined {
    const list = unasked()
    const row = kept.get(sha256)
    // Stored after the gate last said: it may have gone since.
    if (
      list === undefined ||
      row === undefined ||
      String(row["ingested_at"]) >= list.asOf
    )
      return undefined
    const names = [row["source_ref"], row["message_id"]].map((name) =>
      bareId(text(name) ?? "")
    )
    if (
      list.mails.some(
        ({ ref }) => ref !== undefined && names.includes(bareId(ref))
      )
    )
      return false
    // One that eido sent and that is not found by its name could be any mail of about that time.
    const date = Date.parse(text(row["occurred_at"]) ?? "")
    const lost = list.mails.some(
      ({ at, ref }) =>
        !(Math.abs(Date.parse(at) - date) > NEAR_MS) &&
        (ref === undefined ||
          sentAs.get(bareId(ref), `<${bareId(ref)}>`) === undefined)
    )
    return lost ? undefined : true
  }

  /** Whether the owner wrote to an address; undefined when only mail nobody can vouch for says so. */
  function wroteTo(address: string): boolean | undefined {
    const said = lettersTo
      .all(address)
      .filter((row) => {
        const sha256 = String(row["sha256"])
        return (
          // An automatic answer, such as an away note, is not something the owner wrote.
          byMachine(sha256, "") === false &&
          chosen(
            sha256,
            address,
            answered(row["in_reply_to"], row["references_json"])
          )
        )
      })
      .map((row) => theirs(String(row["sha256"])))
    return said.includes(true) || (said.includes(undefined) ? undefined : false)
  }

  /** What the owner's own mail says about an address; undefined when it cannot tell yet. */
  function knownBy(address: string): string[] | undefined {
    const wrote = wroteTo(address)
    if (wrote !== true)
      return wrote === undefined || sentMailUnknown(db) ? undefined : [NEW]
    const domain = address.slice(address.lastIndexOf("@") + 1)
    return isPersonalDomain(domain) ? [WRITTEN] : [WRITTEN, BUSINESS]
  }

  const sent = db.prepare(IN_SENT)
  const shown = db.prepare(SHOWN)
  // A message of the owner's with nothing to index, such as a photo, counts as well.
  const wrote = db.prepare(
    `SELECT 1 FROM message_facts WHERE chat = ?1 AND from_me = 1
     UNION ALL SELECT 1 FROM message_answers WHERE chat = ?1 LIMIT 1`
  )
  const chats = db.prepare(
    "SELECT chat FROM message_facts UNION SELECT chat FROM message_answers"
  )

  function ofChat(chat: string, others: readonly string[]): string[] {
    return [
      wrote.get(chat) === undefined ? NEW : WRITTEN,
      ...(others.some(marked) ? [BULK] : []),
    ]
  }

  const unchecked = db.prepare(
    `SELECT count(*) AS n FROM documents d WHERE d.mime = 'message/rfc822'
       AND NOT EXISTS (SELECT 1 FROM mail_checks c WHERE c.sha256 = d.sha256)`
  )
  // One of these that is read after all says more about its sender than its headers alone did.
  const unread = db.prepare(
    "SELECT count(*) AS n FROM documents WHERE mime = ?"
  )
  const listed = db.prepare(
    `SELECT count(*) AS n FROM mail_sent s JOIN documents d ON d.sha256 = s.sha256
     WHERE d.ingested_at < ?`
  )

  function authorOf(sha256: string): MailAuthor | undefined {
    const from = people(sha256).filter((one) => one.role === "from")
    const address = parseAddress(from[0]?.address ?? "")
    if (address === null || from.length > 1) return undefined
    // A mail that only says it is the owner's could be from anyone.
    if (own().has(address))
      return sent.get(sha256) === undefined ? undefined : { address, own: true }
    return shown.get(sha256) === undefined ? undefined : { address, own: false }
  }

  return {
    authorOf,
    ofChat,
    ofMail(sha256) {
      const author = authorOf(sha256)
      if (author === undefined) return undefined
      // The owner is no kind of sender.
      if (author.own) return []
      const kinds = knownBy(author.address)
      const machine =
        marked(author.address) || byMachine(sha256, author.address)
      return kinds === undefined || machine === undefined
        ? undefined
        : [...kinds, ...(machine ? [BULK] : [])]
    },
    ofTyped(area, addresses) {
      const [typed] = addresses
      if (typed === undefined || addresses.length > 1) return undefined
      if (area === "texts") {
        const entry = matchEntry(typed)
        if (entry === undefined) return undefined
        // A number is written in many ways, and one person can have a chat per service.
        const same = chats
          .all()
          .map((row) => String(row["chat"]))
          .filter((chat) =>
            isDeepStrictEqual(matchEntry(directHandle(chat) ?? ""), entry)
          )
        return ofChat(
          same.find((chat) => wrote.get(chat) !== undefined) ?? "",
          [typed]
        )
      }
      const sender = parseAddress(typed)
      if (sender === null) return undefined
      if (own().has(sender)) return []
      const kinds = knownBy(sender)
      return kinds === undefined || !marked(sender) ? kinds : [...kinds, BULK]
    },
    stamp: () =>
      JSON.stringify([
        sentMailUnknown(db),
        unasked()?.mails,
        listed.get(unasked()?.asOf ?? "")?.["n"],
        unchecked.get()?.["n"],
        unread.get(UNREAD_MIME)?.["n"],
        ...["mail_sent", "mail_sender_marks"].map((table) => {
          const row = db
            .prepare(`SELECT count(*) AS n, max(rowid) AS last FROM ${table}`)
            .get()
          return [row?.["n"], row?.["last"]]
        }),
      ]),
  }
}
