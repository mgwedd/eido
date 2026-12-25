import type { DatabaseSync } from "node:sqlite"
import { mentionsSecret, secretsOf } from "@eido/schemas"
import { MAX_TEXT, partsOf } from "../access/text"
import { UNREAD_MIME } from "../connectors/mail/parse"
import { CONNECTOR as PROTON } from "../connectors/proton/sync"
import type { MaterialOrigin } from "../inference/index"
import type { DigestSubject } from "./types"

// Which threads may be named as Proton mail in a model call (ADR 0012, Lumo amendment). A thread
// qualifies only when Proton's servers have already carried every message of it in the clear: the
// Proton connector stored it, and each message went to or came from someone outside Proton. Mail
// between two Proton addresses is end-to-end encrypted, so a summary by Proton's own model would
// be the first time Proton could read it. Anything this file cannot establish stays on the Mac.

/** The domains Proton gives its own users. Mail to one of these is encrypted end to end. */
const PROTON_DOMAINS: ReadonlySet<string> = new Set([
  "proton.me",
  "protonmail.com",
  "protonmail.ch",
  "pm.me",
])

/** The most names one request may carry; a thread with more people stays local. */
const MAX_NAMES = 256
const NAMED_ROLES = ["from", "to", "cc"] as const

const domainOf = (address: string) =>
  address.slice(address.lastIndexOf("@") + 1).toLowerCase()

/** The stored thread of a digest subject id: `[source, entity, thread]` as `threadSubjectId` wrote it. */
function threadOf(
  subject: DigestSubject
): { source: string; entityId: string | null; threadId: string } | undefined {
  if (subject.kind !== "thread") return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(subject.threadId)
  } catch {
    return undefined
  }
  if (!Array.isArray(parsed)) return undefined
  const parts: unknown[] = parsed
  const [source, entityId, threadId] = parts
  if (
    typeof source !== "string" ||
    typeof threadId !== "string" ||
    (entityId !== null && typeof entityId !== "string")
  )
    return undefined
  return { source, entityId, threadId }
}

/** The names in an address's local part: "dana.reyes@…" names "dana" and "reyes". */
const localPartNames = (address: string) =>
  (address.slice(0, address.lastIndexOf("@")).match(/\p{L}{3,}/gu) ?? []).map(
    String
  )

/**
 * Whether a mail gives a password or a code away, or speaks of one at all. The thread goes out in
 * parts, and the answer to "what is the wifi password?" is a bare word in another mail, which no
 * finder can tell from the rest. The same goes for a word that a file attached to one of them gives
 * away. A sign-in link is hidden wherever it stands. A text too long to read whole is taken to hold
 * one.
 */
function aboutPassword(row: Record<string, unknown>): boolean {
  const title = typeof row["title"] === "string" ? row["title"] : ""
  const body = typeof row["body"] === "string" ? row["body"] : ""
  if (body.length > MAX_TEXT || mentionsSecret(title) || mentionsSecret(body))
    return true
  return secretsOf(partsOf({ title, text: body })).some(
    (value) => !/^https?:/iu.test(value)
  )
}

/**
 * The origin of a thread's text, or undefined when the thread must be summarized on the Mac: it
 * is not Proton mail, a title or a text in it or in a file attached to it speaks of a password or a
 * code, a message has no stored addresses, has nobody outside Proton on it, or has a Proton user
 * other than the owner, or its names cannot all be read back for masking.
 * `ownAddresses` are the owner's configured mail accounts.
 */
export function protonMailOrigin(
  db: DatabaseSync,
  subject: DigestSubject,
  ownAddresses: readonly string[]
): MaterialOrigin | undefined {
  const thread = threadOf(subject)
  if (thread?.source !== PROTON) return undefined
  const own = new Set(ownAddresses.map((address) => address.toLowerCase()))
  // One known only by its headers counts too: its title can give the password that another speaks of.
  // The + keeps SQLite off the entity index, which holds nearly every document (#1425).
  const messages = db
    .prepare(
      `SELECT d.sha256, d.source_ref, t.title, t.body FROM documents d JOIN document_text t ON t.sha256 = d.sha256
       WHERE d.source = ? AND +d.entity_id IS ? AND t.thread_id = ? AND d.mime IN ('message/rfc822', ?)`
    )
    .all(thread.source, thread.entityId, thread.threadId, UNREAD_MIME)
  if (messages.length === 0 || messages.some(aboutPassword)) return undefined
  // CROSS keeps SQLite on the index of attachments: a source holds nearly every document.
  const attachedTo = db.prepare(
    `SELECT t.title, t.body FROM document_text t CROSS JOIN documents d ON d.sha256 = t.sha256
     WHERE t.attachment_of = ? AND d.source = ?`
  )
  if (
    messages.some((row) =>
      attachedTo
        .all(String(row["source_ref"]), thread.source)
        .some(aboutPassword)
    )
  )
    return undefined
  const addressesOf = db.prepare(
    "SELECT role, address FROM mail_addresses WHERE sha256 = ? ORDER BY role, position"
  )
  const namesOf = db.prepare(
    "SELECT role, name FROM name_keys WHERE sha256 = ? ORDER BY rowid"
  )
  const names = new Set<string>()
  for (const { sha256 } of messages) {
    if (typeof sha256 !== "string") return undefined
    const addresses = addressesOf.all(sha256).map((row) => ({
      role: String(row["role"]),
      address: String(row["address"]),
    }))
    const proton = addresses.filter(({ address }) =>
      PROTON_DOMAINS.has(domainOf(address))
    )
    if (
      proton.length === addresses.length ||
      proton.some(({ address }) => !own.has(address.toLowerCase()))
    )
      return undefined
    const stored = namesOf.all(sha256).map((row) => ({
      role: String(row["role"]),
      name: String(row["name"]),
    }))
    for (const role of NAMED_ROLES) {
      // The index keeps one row per word of a name and none for a name in a script it has no
      // sound key for. Fewer names than addresses means one is missing, so it could not be masked.
      const runs = stored.filter(
        (row, index) =>
          row.role === role &&
          (index === 0 ||
            stored[index - 1]?.role !== role ||
            stored[index - 1]?.name !== row.name)
      )
      if (runs.length !== addresses.filter((a) => a.role === role).length)
        return undefined
      for (const { name } of runs) if (!name.includes("@")) names.add(name)
    }
    for (const { address } of addresses)
      for (const name of localPartNames(address)) names.add(name)
  }
  const list = [...names].filter((name) => name.trim() !== "")
  return list.length > MAX_NAMES || list.some((name) => name.length > 320)
    ? undefined
    : { source: "proton-mail", names: list }
}
