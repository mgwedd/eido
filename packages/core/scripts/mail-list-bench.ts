import { createHash } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { markSentComplete } from "../src/connectors/mail/sent"
import { syncMessages } from "../src/connectors/messages/sync"
import { ingestBatch } from "../src/index/ingest"
import type { IndexedDocument } from "../src/index/ingest"
import { openDataDb } from "../src/ledger/db"
import { insertObligation } from "../src/ledger/store"
import { parseMailFilter } from "../src/mail/filter"
import { mailList } from "../src/mail/list"
import { mailThread } from "../src/mail/view"
import { owedThreads } from "../src/prepared/thread"
import { createProfileStore } from "../src/profile/store"

// How long GET /mail takes on 30,000 synthetic messages (#1425). node:sqlite is synchronous, so a
// slow list blocks all of core. Everything is invented and lives in a temporary directory that is
// removed at the end. It prints the median of the runs, as processor time and as elapsed time, and
// fails when a list takes 300 ms of processor time or more: that leaves other work on the machine out.
//
//   pnpm --filter @eido/core mail-list-bench

const MAILS = 25_000
const TEXTS = 5_000
const SENDERS = 3_000
const LIMIT_MS = 300
const RUNS = 5
const OWNER = "owner@example.invalid"
const MAILBOXES = [OWNER, "second@example.invalid"]
const NOW = new Date("2030-03-01T12:00:00.000Z")
const HOUR = 3_600_000

const sha = (id: string): string =>
  createHash("sha256").update(id).digest("hex")
/** A fixed sequence, so every run measures the same mail. */
let seed = 7
const pick = (max: number): number => {
  seed = (seed * 48_271) % 2_147_483_647
  return seed % max
}
const WORDS = Array.from({ length: 6_000 }, (_, i) => `word${String(i)}`)
const words = (count: number): string =>
  Array.from(
    { length: count },
    // Squared, so that some words are common and most are rare, as in real text.
    () => WORDS[Math.floor(pick(WORDS.length) ** 2 / WORDS.length)]
  ).join(" ")
const at = (index: number, total: number): string =>
  // Three years, newest last, with a tenth of it all in the last 30 days.
  new Date(
    NOW.getTime() -
      HOUR *
        (index > total * 0.9
          ? ((total - index) / (total * 0.1)) * 700
          : 720 + ((total * 0.9 - index) / total) * 26_000)
  ).toISOString()

const dir = mkdtempSync(join(tmpdir(), "eido-mail-bench-"))
try {
  const db = openDataDb(join(dir, "eido-data.db"))
  const profile = createProfileStore(db, { audit: () => Promise.resolve() })
  const { id: entityId } = await profile.createEntity({
    kind: "company",
    name: "Bench",
    tag: "BE",
  })

  const documents: IndexedDocument[] = []
  for (let i = 0; i < MAILS; i++) {
    const id = `mail-${String(i)}`
    const sender = Math.floor(pick(SENDERS) ** 2 / SENDERS)
    const sent = i % 12 === 0
    const mailboxId = MAILBOXES[i % 5 === 0 ? 1 : 0] ?? OWNER
    const person = `person${String(sender)}@example.invalid`
    documents.push({
      sha256: sha(id),
      source: i % 5 === 0 ? "proton" : "gmail",
      sourceRef: id,
      mime: "message/rfc822",
      entityId,
      title: words(6),
      body: `${words(350)}\n`.repeat(2),
      occurredAt: at(i, MAILS),
      headers: {
        messageId: `<${id}@example.invalid>`,
        threadId: `thread-${String(i - (i % 3 === 0 ? 0 : (i % 3) * 7))}`,
      },
      names: [
        {
          role: "from",
          name: sent ? "Bram Oster" : `Person ${String(sender)}`,
        },
      ],
      addresses: [
        { role: "from", address: sent ? mailboxId : person },
        { role: "to", address: sent ? person : mailboxId },
      ],
      mailFacts: { listUnsubscribe: sender % 3 !== 0 },
      mailboxId,
    })
    if (i % 8 === 0)
      documents.push({
        sha256: sha(`${id}#0`),
        source: i % 5 === 0 ? "proton" : "gmail",
        sourceRef: `${id}#0`,
        mime: "text/plain",
        entityId,
        title: `${words(1)}.txt`,
        body: words(200),
        headers: { attachmentOf: id },
      })
  }
  db.exec("PRAGMA synchronous = OFF; PRAGMA journal_mode = OFF")
  for (let i = 0; i < documents.length; i += 1_000)
    ingestBatch(db, {
      connector: "gmail",
      stream: "bench",
      documents: documents.slice(i, i + 1_000),
      nextCursor: String(i),
    })
  const chats = Array.from(
    { length: 60 },
    (_, i) => `iMessage;-;+1555555${String(1000 + i)}`
  )
  for (let from = 0; from < TEXTS; from += 500)
    await syncMessages({
      db,
      client: {
        sync: () =>
          Promise.resolve({
            conversations: chats,
            messages: Array.from({ length: 500 }, (_, i) => {
              const chat = chats[pick(chats.length)] ?? ""
              return {
                rowid: from + i + 1,
                guid: `text-${String(from + i)}`,
                chat,
                service: "iMessage" as const,
                fromMe: false,
                sender: chat.split(";-;")[1] ?? "",
                sentAt: at(from + i, TEXTS).replace(".000", ""),
                content: { kind: "text" as const, text: words(12) },
                attachments: [],
              }
            }),
            nextCursor: { rowid: from + 500, changedAt: "0" },
            more: false,
          }),
        present: ({ guids }) => Promise.resolve({ present: guids }),
      },
      entities: { getDefaultEntityId: () => Promise.resolve(entityId) },
    })
  markSentComplete(db, "gmail")

  const inbox = db.prepare(
    "INSERT INTO mail_inbox_state (source, mailbox_id, source_ref, unread) VALUES (?, ?, ?, ?)"
  )
  db.exec("BEGIN")
  const mails = documents.filter(({ mime }) => mime === "message/rfc822")
  for (const [i, { source, mailboxId = "", sourceRef }] of mails.entries())
    if (i % 4 !== 0)
      inbox.run(source, mailboxId, sourceRef, i % 7 === 0 ? 1 : 0)
  for (const [source, mailbox] of [
    ["gmail", MAILBOXES[0]],
    ["proton", MAILBOXES[1]],
  ])
    db.prepare(
      "INSERT INTO mail_inbox_reads (source, mailbox_id, since, read_at) VALUES (?, ?, ?, ?)"
    ).run(source ?? "", mailbox ?? "", "2028-01-01", NOW.toISOString())
  db.exec("COMMIT")
  for (const [i, { sha256 }] of mails.slice(-2_000).entries())
    if (i % 20 === 1)
      await insertObligation(db, {
        entityId,
        action: "Do it",
        status: "open",
        docId: sha256,
        span: { start: 0, end: 5 },
        ...(i % 40 === 1
          ? {
              direction: "owed" as const,
              threadId: `key-${String(i)}`,
              anchorMessageId: `<${String(i)}@example.invalid>`,
            }
          : { dueAt: "2030-03-10" }),
      })

  const owner = { addresses: MAILBOXES, excludeSenders: [] }
  const middle = (times: number[]): number =>
    [...times].sort((a, b) => a - b)[Math.floor(times.length / 2)] ?? 0
  const measure = (name: string, run: () => unknown): number => {
    const runs = Array.from({ length: RUNS }, () => {
      const [start, cpu] = [performance.now(), process.cpuUsage()]
      run()
      const { user, system } = process.cpuUsage(cpu)
      return { cpu: (user + system) / 1_000, wall: performance.now() - start }
    })
    const cpu = middle(runs.map((time) => time.cpu))
    const wall = middle(runs.map((time) => time.wall))
    console.log(
      `${cpu.toFixed(0).padStart(5)} ms cpu ${wall.toFixed(0).padStart(5)} ms elapsed  ${name}`
    )
    return cpu
  }
  const list = (query: string) => () => {
    const parsed = parseMailFilter(
      new URLSearchParams(query),
      NOW,
      "Europe/Zurich"
    )
    if (!parsed.ok) throw new Error(`bad query ${query}`)
    return mailList(db, parsed.filter, owner, NOW, "Europe/Zurich").list
  }
  let slow = false
  for (const query of [
    "",
    "unread=1",
    "texts=1",
    "attachment=1",
    `account=${encodeURIComponent(MAILBOXES[1] ?? "")}`,
    "q=word0",
    "q=word0+word1+word2",
    "q=word5900",
    "q=person",
    "q=person12",
    "person=person12",
    "person=person",
    "person=%2B15555551007",
    "from=2027-06-01&to=2028-06-01",
    "from=2027-06-01",
    `q=word0&person=person&from=2027-06-01&to=2030-02-01&unread=1&attachment=1&account=${encodeURIComponent(OWNER)}`,
  ]) {
    slow = measure(`GET /mail?${query}`, list(query)) >= LIMIT_MS || slow
  }
  measure("GET /mail/count", () => owedThreads(db, NOW))
  measure("GET /mail/thread", () =>
    mailThread(db, sha(`mail-${String(MAILS - 1)}`), MAILBOXES)
  )
  db.close()
  if (slow) {
    console.error(
      `a list took ${String(LIMIT_MS)} ms or more of processor time`
    )
    process.exitCode = 1
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
}
