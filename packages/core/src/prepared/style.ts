import type { DatabaseSync } from "node:sqlite"
import { ownerAddresses } from "../connectors/mail/sent"
import { compactMessage } from "../context/compact"
import { tokenize } from "../index/text"
import { senderKey } from "../mail/marks"
import type { ReplyTarget, ThreadMail } from "./thread"

// How the owner writes: a few of their own short mails, to the person they are answering first. They
// go into the prompt as examples of tone and nothing else. What they say belongs to other
// conversations, so mail to someone else is an example only when it holds no number, link or
// address, and never when the thread or its related mail looks like it gives the model orders
// (prompt.ts). check.ts then refuses a draft with any of these that the material does not have:
// - a number, a day or month by its English name, a link or an address, outside a gap;
// - from mail to someone else, five words in a row, unless an example to this same person has them
//   too, or they are nothing but the words of a greeting or a close;
// - a name of who that mail went to, or another word it has with a capital. A word that only opens
//   its sentences is refused only inside a sentence, since any word has a capital at the start.
// It does not catch a fact of such a mail told in other words, or in fewer than five of the same.

export const MAX_SAMPLES = 4
/** Sent mails looked at, newest first, for each of the two groups. */
const LOOKED_AT = 60
const MIN_WORDS = 4
const MAX_CHARS = 500
const MIN_NAME = 3

/** "Am 3. Mai schrieb Ada:" and the same in other languages; compactMessage knows the English one. */
const ATTRIBUTION =
  /^[^\n]*(?:schrieb[^\n]{0,80}|a écrit|escribió|ha scritto|escreveu|schreef[^\n]{0,80})\s*:\s*$/imu
const SENT_WITH =
  /^\s*(?:sent with|envoyé avec|gesendet mit|enviado con)\s.*$/gimu
const TELLS_A_FACT = /\d|@|\bhttps?:|\bwww\./iu

export interface StyleSample {
  sha256: string
  text: string
  /** It went to someone other than the person who is answered. */
  foreign: boolean
  /** Names of its recipients, by word, when it is foreign. */
  names: readonly string[]
}

/** The owner's own words of a sent mail, or null when there are none, or too many for an example. */
export function ownWords(body: string, signature: string): string | null {
  const cut = ATTRIBUTION.exec(body)?.index ?? body.length
  const written = body.slice(0, cut)
  const { text, removed } = compactMessage({
    from: "",
    to: [],
    date: "",
    subject: "",
    body: written,
  })
  // With nothing but a quote left, compactMessage gives the mail back as it was.
  if (removed.quotes === 0 && /^\s*>/m.test(written)) return null
  let own = text
    .slice(text.indexOf("\n") + 1)
    .replace(SENT_WITH, "")
    .trim()
  const end = signature.trim()
  if (end !== "" && own.endsWith(end)) own = own.slice(0, -end.length).trim()
  return own.length > MAX_CHARS || tokenize(own).length < MIN_WORDS ? null : own
}

/** Up to four of the owner's own mails, newest first, those to `target` before the rest. */
export function styleSamples(
  db: DatabaseSync,
  target: Pick<ReplyTarget, "to">,
  thread: readonly Pick<ThreadMail, "sha256">[],
  signature: string
): StyleSample[] {
  const own = JSON.stringify([...ownerAddresses(db, [])])
  const shown = new Set(thread.map(({ sha256 }) => sha256))
  const namesOn = db.prepare(
    "SELECT name FROM name_keys WHERE sha256 = ? AND role = ?"
  )
  const words = (sha256: string, role: string): string[] =>
    namesOn
      .all(sha256, role)
      .flatMap((row) => tokenize(String(row["name"])))
      .filter((word) => word.length >= MIN_NAME)
  // The person's own name may be used, however it is known.
  const theirs = new Set([
    ...tokenize(target.to),
    ...[...shown].flatMap((sha256) => [
      ...words(sha256, "from"),
      ...words(sha256, "to"),
    ]),
  ])
  // Anyone can write the owner's address into From, so only what is in their sent folder counts as
  // theirs, without a phishing signal and sent to someone else.
  const isSent = `EXISTS (SELECT 1 FROM mail_sent m WHERE m.sha256 = t.sha256)
    AND EXISTS (SELECT 1 FROM mail_addresses f
    WHERE f.sha256 = t.sha256 AND f.role = 'from'
      AND lower(trim(f.address)) IN (SELECT value FROM json_each(?)))
    AND EXISTS (SELECT 1 FROM mail_addresses r
    WHERE r.sha256 = t.sha256 AND r.role = 'to'
      AND lower(trim(r.address)) NOT IN (SELECT value FROM json_each(?)))
    AND NOT EXISTS (SELECT 1 FROM mail_message_signals s WHERE s.sha256 = t.sha256)
    AND NOT EXISTS (SELECT 1 FROM mail_message_facts a
      WHERE a.sha256 = t.sha256 AND a.auto_submitted IS NOT NULL)`
  const toThem = db
    .prepare(
      `SELECT t.sha256, t.title, t.body FROM mail_addresses a
       CROSS JOIN document_text t ON t.sha256 = a.sha256
       WHERE lower(trim(a.address)) = ? AND a.role = 'to' AND ${isSent}
       ORDER BY t.occurred_at DESC, t.sha256 LIMIT ?`
    )
    .all(senderKey(target.to), own, own, LOOKED_AT)
  // Read by date, so that it stops at the newest instead of sorting every sent mail.
  const toAnyone = db
    .prepare(
      `SELECT t.sha256, t.title, t.body FROM document_text t INDEXED BY document_text_by_date
       WHERE t.occurred_at IS NOT NULL AND ${isSent}
       ORDER BY t.occurred_at DESC, t.sha256 DESC LIMIT ?`
    )
    .all(own, own, LOOKED_AT)

  const samples = new Map<string, StyleSample>()
  const take = (rows: typeof toThem, same: boolean): void => {
    for (const row of rows) {
      if (samples.size === MAX_SAMPLES) return
      const sha256 = String(row["sha256"])
      // The thread's own mails are in the prompt already, and a forward is mostly someone else's.
      if (shown.has(sha256) || samples.has(sha256)) continue
      if (/^\s*(?:fwd?|wg|tr|rv|i)\s*:/i.test(String(row["title"] ?? "")))
        continue
      const text = ownWords(String(row["body"]), signature)
      if (text === null || (!same && TELLS_A_FACT.test(text))) continue
      samples.set(sha256, {
        sha256,
        text,
        foreign: !same,
        names: same
          ? []
          : words(sha256, "to").filter((word) => !theirs.has(word)),
      })
    }
  }
  take(toThem, true)
  take(toAnyone, false)
  return [...samples.values()]
}
