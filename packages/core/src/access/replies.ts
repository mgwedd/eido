import type {
  GateAssistantLookReplies,
  GateAssistantLookTexts,
} from "@eido/schemas"
import { secretAsked, secretsOf } from "@eido/schemas"
import type { AssistantWorkJob } from "@eido/gate"
import { findReplies } from "../assistant/find-replies"
import type {
  FoundReplies,
  LookRepliesJob,
  ReplySenders,
} from "../assistant/find-replies"
import { replyText } from "../assistant/reply-text"
import { queuedModelClient } from "../extraction/ingest"
import { fence, toMaterial } from "../inference/fence"
import { automated } from "../obligations/replies"
import type { WantedUnit } from "./ahead"
import { REPLY_ID, readTopics } from "./cache"
import { createLook } from "./look"
import type { LookDeps } from "./look"
import { judgeUnit, summarizeUnit } from "./model"
import { topicsIn } from "./rules"
import { speaksToAssistant } from "./steering"
import type { SummaryWanted } from "./summary"
import { LEAVES_NAMES, namesOn, withoutSecrets } from "./text"
import type { SeenPeople } from "./text"
import { SENSITIVE_TOPIC } from "./topics"
import type { AccessTopic } from "./topics"
import type { AccessUnit, StoredUnit } from "./units"

// Core's answers about the replies a remote assistant hears (ADR 0026). A reply is given as `look`
// gives a mail: facts first, then only the parts the gate lets through. Two things differ. The item
// is the new part of the reply, without the mail it quotes, which can hold anything from elsewhere
// in the mailbox. And what opens it is the email the owner approved, not the rules core was sent, so
// core judges and sums up each one the gate asks about. The gate decides on all of it.

type LookTextsJob = Extract<AssistantWorkJob["job"], { kind: "look_texts" }>
type Conversation = GateAssistantLookReplies["conversations"][number]
type Marks = Conversation["marks"][number]

/** The newest replies listed of a conversation. */
export const LISTED = 5
/** How long the model may take over one reply once nobody waits for it any more. */
const LATER_MS = 120_000
/** Replies it works on like that at once. */
const MOST_LATER = 10
/** How many mails before a reply are read for what they ask, the newest of them. */
const MOST_BEFORE = 50
/** The mails for which what they ask, and what they tell, is remembered. */
const MOST_REMEMBERED = 1_000
/** Changes when a reply is cut out of its mail in another way. */
const PART = "part-1"

export interface RepliesDeps extends Pick<
  LookDeps,
  "db" | "reader" | "model" | "words" | "listed" | "now" | "deadlineMs"
> {
  own: () => ReadonlySet<string>
  /** When a connector's mail was last read to the end, or null when it was not since the start. */
  checkedAt: (connector: string) => string | null
  log: (event: string, fields: Record<string, string>) => void
}

export interface Replies {
  look: (
    job: LookRepliesJob,
    signal: AbortSignal
  ) => Promise<GateAssistantLookReplies>
  /** Whether a job is about replies this reported. */
  mine: (job: LookTextsJob) => boolean
  texts: (
    job: LookTextsJob,
    signal: AbortSignal
  ) => Promise<GateAssistantLookTexts>
  stop: () => Promise<void>
}

/** Forgets the oldest entries once there are too many. */
function remember<Value>(
  known: Map<string, Value>,
  key: string,
  value: Value
): Value {
  known.delete(key)
  known.set(key, value)
  for (const old of known.keys()) {
    if (known.size <= MOST_REMEMBERED) break
    known.delete(old)
  }
  return value
}

const text = (value: unknown): string | null =>
  typeof value === "string" ? value : null

export function createReplies(deps: RepliesDeps): Replies {
  const { db, reader } = deps
  const abort = new AbortController()
  const making = new Map<string, Promise<void>>()
  let modelId: string | undefined
  const theModel: LookDeps["model"] = async () => {
    const model = await deps.model()
    modelId = model.modelId
    return model
  }

  // The mail a reply names, wherever that is stored, and what came before the reply in its thread.
  const before = db.prepare(
    `SELECT p.sha256, p.occurred_at FROM document_text t
       JOIN document_text p ON p.message_id = t.in_reply_to
       WHERE t.sha256 = ?1
     UNION
     SELECT p.sha256, p.occurred_at FROM documents d
       JOIN document_text t ON t.sha256 = d.sha256
       JOIN document_text p ON p.thread_id = t.thread_id
       JOIN documents o ON o.sha256 = p.sha256
       WHERE d.sha256 = ?1 AND o.source = d.source AND p.sha256 <> t.sha256
         AND p.attachment_of IS NULL AND p.occurred_at <= t.occurred_at
     ORDER BY 2 DESC LIMIT ${String(MOST_BEFORE)}`
  )
  const stored = db.prepare(
    "SELECT title, body FROM document_text WHERE sha256 = ?"
  )

  const asks = new Map<string, string>()
  /** What one mail asks for, when that is a password or a code. */
  function askedBy(sha256: string): string {
    const known = asks.get(sha256)
    if (known !== undefined) return known
    const row = stored.get(sha256)
    return remember(
      asks,
      sha256,
      secretAsked(`${text(row?.["title"]) ?? ""}\n${text(row?.["body"]) ?? ""}`)
    )
  }

  /** The same of every mail before this one: the answer may come after others wrote in between. */
  const asked = (sha256: string): string =>
    before
      .all(sha256)
      .map((row) => askedBy(String(row["sha256"])))
      .filter((sentence) => sentence !== "")
      .join("\n")

  const tells = new Map<string, { under: string; found: readonly string[] }>()
  /** The passwords an answer gives away only because of what it was asked. */
  function told({ version }: StoredUnit): readonly string[] {
    const under = asked(version)
    if (under === "") return []
    const known = tells.get(version)
    if (known?.under === under) return known.found
    const written = text(stored.get(version)?.["body"]) ?? ""
    const found = secretsOf([{ text: replyText(written).text, under }])
    return remember(tells, version, { under, found }).found
  }

  /** As the reader says, and what any answer in the thread tells. */
  const passwordsOf: LookDeps["reader"]["passwordsOf"] = (unit) => [
    ...new Set([
      ...reader.passwordsOf(unit),
      ...unit.sources.flatMap(reader.threadOf).flatMap(told),
    ]),
  ]

  /** The new part of a reply as an item of its own; `cut` when the sender may have written more. */
  function newPart(mail: AccessUnit): { unit: AccessUnit; cut: boolean } {
    const part = replyText(mail.text)
    // What its thread gives away is hidden already. This finds what only a question in it tells.
    const given = passwordsOf(mail)
    const under = `${mail.about ?? ""}\n${asked(mail.version)}`
    const names = namesOn(mail)
    /** With the names on it left where the reader has them hidden, as in the mail itself. */
    const readBy = (from: SeenPeople) => {
      const { about, text: whole } = mail.readBy?.(from) ?? mail
      const more = { given, names, ...from }
      return {
        ...(about === undefined ? {} : { about: withoutSecrets(about, more) }),
        text: withoutSecrets(replyText(whole).text, { ...more, under }),
      }
    }
    const left = readBy(LEAVES_NAMES)
    return {
      unit: {
        ...mail,
        ...left,
        ...(given.length === 0 ? {} : { passwords: given, readBy }),
        id: `${REPLY_ID}${mail.id}`,
        version: `${mail.version}:${PART}`,
        length: left.text.length,
        cut: false,
      },
      cut: part.cut || mail.cut,
    }
  }

  const partReader: LookDeps["reader"] = {
    ...reader,
    passwordsOf,
    read: (ref) => {
      const mail = reader.read(ref)
      return mail === undefined ? undefined : newPart(mail).unit
    },
  }

  /** Has the model finish what was not ready in time, for when the assistant asks again. */
  function later(
    { id, ref }: WantedUnit,
    topics: readonly AccessTopic[],
    summary?: SummaryWanted
  ): void {
    const key = JSON.stringify([id, topics.map((topic) => topic.id), summary])
    if (making.has(key) || making.size >= MOST_LATER || abort.signal.aborted)
      return
    const signal = AbortSignal.any([
      abort.signal,
      AbortSignal.timeout(LATER_MS),
    ])
    const work = async (): Promise<void> => {
      const unit = partReader.read(ref)
      if (unit === undefined) return
      const model = await theModel()
      const client = queuedModelClient(model.queue, "assistant")
      const asking = { db, client, model, signal }
      if (topics.length > 0) await judgeUnit(asking, unit, topics)
      if (summary === undefined) return
      const { length, ...from } = summary
      await summarizeUnit(asking, unit, length, {
        ...from,
        ...deps.words(),
        listed: deps.listed(unit),
      })
    }
    making.set(
      key,
      work()
        .catch((error: unknown) => {
          if (!abort.signal.aborted)
            deps.log("reply_not_prepared", {
              reason: error instanceof Error ? error.message : "unknown error",
            })
        })
        .finally(() => {
          making.delete(key)
        })
    )
  }

  const look = createLook({
    db,
    reader: partReader,
    model: theModel,
    // The gate asks only about replies the owner's approval opens.
    opensArea: () => true,
    // It is asked for email alone.
    textsCurrent: () => false,
    wanted: later,
    words: deps.words,
    listed: deps.listed,
    ...(deps.now === undefined ? {} : { now: deps.now }),
    ...(deps.deadlineMs === undefined ? {} : { deadlineMs: deps.deadlineMs }),
  })

  const headers = db.prepare(
    "SELECT list_unsubscribe, auto_submitted, precedence, hidden_text FROM mail_message_facts WHERE sha256 = ?"
  )
  const files = db.prepare(
    `SELECT count(DISTINCT a.source_ref) AS n FROM document_text t
     JOIN documents a ON a.sha256 = t.sha256
     JOIN documents d ON d.sha256 = ? AND d.source = a.source
     WHERE t.attachment_of = ?`
  )

  function marksOf(
    { sha256, sourceRef }: FoundReplies["replies"][number],
    { unit, cut }: ReturnType<typeof newPart>
  ): Marks {
    const row = headers.get(sha256)
    const said = `${unit.about ?? ""}\n${unit.text}`
    return {
      id: unit.id,
      automatic: automated(
        {
          listUnsubscribe: row?.["list_unsubscribe"] === 1,
          autoSubmitted: text(row?.["auto_submitted"]),
          precedence: text(row?.["precedence"]),
        },
        unit.addresses[0] ?? ""
      ),
      attachments: Math.min(
        1_000,
        Number(files.get(sha256, sourceRef)?.["n"] ?? 0)
      ),
      cut,
      judged:
        modelId !== undefined &&
        readTopics(db, unit, [SENSITIVE_TOPIC], modelId).size > 0,
      orders:
        // The stored text no longer holds what was hidden in the mail, so its facts say that it did.
        row?.["hidden_text"] === 1 ||
        fence(toMaterial(said, { source: "mail" })).injectionSuspected ||
        speaksToAssistant(said),
    }
  }

  return {
    async look(job, signal) {
      const senders: ReplySenders = {
        own: deps.own(),
        authorOf: reader.senders.authorOf,
      }
      const found = findReplies(db, job.conversations, senders)
      const conversations = job.conversations.map(({ id, connector }, at) => {
        const { replies = [], maybe = false, thread } = found[at] ?? {}
        const listed = replies.slice(0, LISTED).flatMap((reply) => {
          const mail = reader.read({ kind: "document", sha256: reply.sha256 })
          // One that names more people than eido can check is a reply nobody is given.
          if (mail === undefined) return []
          return [{ mail: mail.id, reply, part: newPart(mail) }]
        })
        return {
          id,
          checkedAt: deps.checkedAt(connector),
          maybe: maybe || listed.length < Math.min(replies.length, LISTED),
          ...(thread === undefined ? {} : { thread }),
          more: replies.length > LISTED,
          listed,
        }
      })
      const facts = await look.facts(
        conversations.flatMap(({ listed }) =>
          listed.map(({ part }) => part.unit)
        ),
        {
          topics: topicsIn(job.layers, "email"),
          ...(job.apart === undefined ? {} : { apart: job.apart }),
        },
        signal
      )
      const byId = new Map(facts.items.map((fact) => [fact.id, fact]))
      return {
        conversations: conversations.map(
          ({ listed, more, ...rest }): Conversation => {
            const known = listed.filter(({ part }) => byId.has(part.unit.id))
            return {
              ...rest,
              facts: {
                items: known.flatMap(({ mail, part }) => {
                  const fact = byId.get(part.unit.id)
                  // It gets no more than its mail: a line for that one mail holds here as well.
                  return fact === undefined ? [] : [{ ...fact, partOf: mail }]
                }),
                more: more || known.length < listed.length,
              },
              marks: known.map(({ reply, part }) => marksOf(reply, part)),
            }
          }
        ),
      }
    },
    mine: (job) => job.items.every(({ id }) => id.startsWith(REPLY_ID)),
    texts: look.texts,
    async stop() {
      abort.abort()
      await Promise.all(making.values())
    },
  }
}
