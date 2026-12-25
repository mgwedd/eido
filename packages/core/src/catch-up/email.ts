import type { DatabaseSync } from "node:sqlite"
import { hasHidden, plainName } from "@eido/schemas"
import type { CheckCode, CoreApiCatchUp, Logger } from "@eido/schemas"
import type { ConnectorHealthReader } from "../connectors/health-aware-sync"
import { connectorProbeDue } from "../connectors/health"
import { InferenceError } from "../inference/errors"
import type { InferenceQueue } from "../inference/queue"
import type { MailOwner } from "../mail/list"
import { senderKey } from "../mail/marks"
import { counterpartyReader } from "../index/counterparty"
import { clearGroups, followBatches } from "./batches"
import type { BatchDeps } from "./batches"
import { changeProblem, isUsableName } from "./change"
import { isTheirs, readFacts } from "./facts"
import type { Facts } from "./facts"
import {
  describeGroup,
  groupInbox,
  groupPage,
  isLocked,
  ownMailboxes,
} from "./groups"
import type { Group } from "./groups"
import { GUESS_SUBJECTS, guessCategory, guessVersion } from "./guess"
import type { GuessSender } from "./guess"
import { sortInbox } from "./sort"
import {
  filedEntries,
  filedSenders,
  inboxReads,
  ownerEdits,
  ownLabelNames,
  saveGroupEdit,
  saveGuess,
  saveSenderEdit,
  storedGuesses,
  storeInbox,
  storeOwnMailboxes,
} from "./store"
import type { InboxRead } from "./store"
import { invalid, isCategory } from "./types"
import type { CatchUpAccount, CatchUpArea, Outcome } from "./types"
import { speaksLikeAPerson } from "./words"

// The mail part of the catch-up: reads the inboxes, keeps them sorted, and holds what the owner
// changed. Reading and asking the model run in the background, one of each at a time; the groups can
// be used while the model is still answering.

/** The inbox is read again when someone looks at it and the last read is older than this. */
const FRESH_MS = 60 * 60_000
/** A read that failed is not repeated on its own before this. */
const RETRY_MS = 5 * 60_000
/** How often looking at the catch-up asks the gate about ended batches, for an undo. */
const FOLLOW_MS = 10_000
/** How long a look waits for the gate's answer; it goes on after. */
const GATE_WAIT_MS = 200
const MAX_LABELS = 500
const MAX_BODY = 4000

export interface EmailCatchUpDeps {
  db: DatabaseSync
  owner: () => MailOwner
  /** The mail accounts that can be read now. */
  accounts: () => readonly CatchUpAccount[]
  gate: BatchDeps["gate"]
  lists: BatchDeps["lists"]
  health: ConnectorHealthReader
  /** The local model. Absent: what no rule can place stays unsure, and all else works. */
  model?: () => Promise<{ queue: InferenceQueue; modelId: string }>
  now?: () => Date
  log?: Logger
}

export interface EmailCatchUp extends CatchUpArea {
  /** How the last read went, for the doctor (ADR 0025); undefined without a mail account. */
  health: () => CheckCode<"inbox.read"> | undefined
  /** Asks the gate about the batches that have not ended yet. */
  tick: () => Promise<void>
  /** Resolves once nothing runs in the background. */
  idle: () => Promise<void>
  stop: () => Promise<void>
}

type Progress = { done: number; total: number }
type Problem = CoreApiCatchUp["accounts"][number]["problem"]

interface Snapshot {
  key: string
  facts: Facts
  groups: Group[]
  guessable: string[]
  reads: InboxRead[]
}

/** One piece of background work: never twice at a time, and once more when asked for meanwhile. */
class Job {
  progress: Progress | null = null
  #running: Promise<void> | undefined
  #again = false
  readonly #work: () => Promise<void>

  constructor(work: () => Promise<void>) {
    this.#work = work
  }

  get running(): boolean {
    return this.#running !== undefined
  }

  schedule(): void {
    if (this.#running !== undefined) {
      this.#again = true
      return
    }
    this.#running = (async () => {
      do {
        this.#again = false
        await this.#work()
      } while (this.#again)
      this.progress = null
      this.#running = undefined
    })()
  }

  async idle(): Promise<void> {
    await this.#running
  }
}

const accountKey = ({ source, id }: { source: string; id: string }): string =>
  `${source}\0${id}`

export function createEmailCatchUp(deps: EmailCatchUpDeps): EmailCatchUp {
  const { db } = deps
  const now = deps.now ?? (() => new Date())
  const log = deps.log ?? (() => undefined)
  const abort = new AbortController()
  const problems = new Map<string, Problem>()
  /** The accounts whose last read failed although the gate could reach them. */
  const broken = new Set<string>()
  let snapshot: Snapshot | undefined
  /** The owner asked for the read that is going on, or it is the first. */
  let asked = false
  let triedAt = Number.NEGATIVE_INFINITY
  let followedAt = Number.NEGATIVE_INFINITY
  let following: Promise<void> | undefined

  const batchDeps: BatchDeps = {
    db,
    gate: deps.gate,
    lists: deps.lists,
    onSetupNeeded: (source, id) =>
      problems.set(accountKey({ source, id }), "needs_setup"),
  }

  const changes = db.prepare("SELECT total_changes() AS total")
  const body = db.prepare(
    "SELECT substr(body, 1, ?) AS body FROM document_text WHERE sha256 = ?"
  )
  // An indexed mail never changes, so each body is looked at once.
  const personal = new Map<string, boolean>()
  const readsPersonal = (sha256: string): boolean => {
    const known = personal.get(sha256)
    if (known !== undefined) return known
    const found = speaksLikeAPerson(
      String(body.get(MAX_BODY, sha256)?.["body"] ?? "")
    )
    personal.set(sha256, found)
    return found
  }

  /** The inbox as it is sorted now. Kept until the database changes, or a minute goes by. */
  const current = (): Snapshot => {
    const at = now()
    const key = `${String(changes.get()?.["total"])}:${String(Math.floor(at.getTime() / 60_000))}`
    if (snapshot?.key === key) return snapshot
    const facts = readFacts(db, deps.owner(), at)
    const edits = ownerEdits(db)
    const { places, guessable } = sortInbox(
      facts,
      {
        senders: edits.senders,
        guesses: new Map(
          [...storedGuesses(db)].map(([address, { category }]) => [
            address,
            category,
          ])
        ),
        filed: filedEntries(db),
        mailboxes: ownMailboxes(db, edits),
        readsPersonal,
      },
      at
    )
    snapshot = {
      key,
      facts,
      groups: groupInbox(facts.messages, places, edits),
      guessable,
      reads: inboxReads(db),
    }
    return snapshot
  }

  /** Why the account cannot be read now, by the gate's word on its connector. */
  const problemOf = async ({ connector }: CatchUpAccount): Promise<Problem> => {
    const record = (await deps.health.getConnectorHealth()).find(
      ({ name }) => name === connector
    )
    if (record === undefined) return "needs_setup"
    const due = connectorProbeDue(
      {
        health: record.health,
        consecutiveFailures: record.consecutiveFailures,
        ...(record.nextAttemptAt === undefined
          ? {}
          : { nextAttemptAt: Date.parse(record.nextAttemptAt) }),
      },
      now().getTime()
    )
    return due ? null : "unreachable"
  }

  const failed = (event: string, account: CatchUpAccount, error: unknown) => {
    if (abort.signal.aborted) return
    log(event, {
      source: account.source,
      reason: error instanceof Error ? error.name : "unknown error",
    })
  }

  const readAccount = async (
    account: CatchUpAccount,
    onProgress: (read: number) => void
  ): Promise<void> => {
    const key = accountKey(account)
    const startedAt = now()
    try {
      const problem = await problemOf(account)
      problems.set(key, problem)
      if (problem !== null) return
      const listing = await account.readInbox(onProgress, abort.signal)
      await storeInbox(db, account, listing, startedAt)
      broken.delete(key)
    } catch (error) {
      problems.set(key, "unreachable")
      if (!abort.signal.aborted) broken.add(key)
      failed("catch_up_read_failed", account, error)
      return
    }
    try {
      // Without them the inbox is sorted all the same, by what was known of them before.
      const known = filedSenders(db, account)
      const own = await account.readOwnMailboxes(
        (id) => known.get(id),
        abort.signal
      )
      await storeOwnMailboxes(db, account, own)
    } catch (error) {
      failed("catch_up_labels_failed", account, error)
    }
  }

  const reading = new Job(async () => {
    triedAt = now().getTime()
    const before = db
      .prepare("SELECT count(*) AS total FROM catch_up_entries")
      .get()
    const known = Number(before?.["total"])
    let done = 0
    for (const account of deps.accounts()) {
      if (abort.signal.aborted) break
      const start = done
      await readAccount(account, (read) => {
        done = start + read
        reading.progress = { done, total: Math.max(done, known) }
      })
    }
    asked = false
    if (!abort.signal.aborted) sorting.schedule()
  })

  /** Indexes the inbox mail the ordinary sync left out, so that it can be sorted. */
  const indexRest = async (): Promise<void> => {
    for (const account of deps.accounts()) {
      if (account.index === undefined || abort.signal.aborted) continue
      const refs = current().facts.messages.flatMap((message) =>
        message.source === account.source &&
        message.mailbox === account.id &&
        message.mail === undefined
          ? [message.ref]
          : []
      )
      if (refs.length === 0) continue
      sorting.progress = { done: 0, total: refs.length }
      try {
        await account.index(
          refs,
          (done) => {
            sorting.progress = { done, total: refs.length }
          },
          abort.signal
        )
      } catch (error) {
        failed("catch_up_index_failed", account, error)
      }
    }
  }

  const sendersToAsk = (version: string): GuessSender[] => {
    const { facts, guessable } = current()
    const known = storedGuesses(db)
    const wanted = new Map(
      guessable
        .filter((address) => known.get(address)?.version !== version)
        .map((address): [string, GuessSender] => [
          address,
          { address, name: null, subjects: [] },
        ])
    )
    const nameOf = counterpartyReader(db)
    for (const message of facts.messages) {
      const { sender } = message
      const found = wanted.get(sender)
      // Anyone can write a sender's address into From, and must not steer the answer for them.
      if (found === undefined || !isTheirs(message)) continue
      const { mail } = message
      if (mail.unproven) continue
      if (
        found.subjects.length < GUESS_SUBJECTS &&
        !found.subjects.includes(mail.subject)
      )
        wanted.set(sender, {
          ...found,
          name: found.name ?? nameOf(mail.sha256, sender, "owed"),
          subjects: [...found.subjects, mail.subject],
        })
    }
    return [...wanted.values()]
  }

  const askModel = async (): Promise<void> => {
    if (deps.model === undefined || abort.signal.aborted) return
    const { queue, modelId } = await deps.model()
    const version = guessVersion(modelId)
    const senders = sendersToAsk(version)
    for (const [done, sender] of senders.entries()) {
      if (abort.signal.aborted) return
      sorting.progress = { done, total: senders.length }
      let category
      try {
        category = await guessCategory(queue, sender, abort.signal)
      } catch (error) {
        // The model being away says nothing about this sender: the next read asks again.
        if (!(error instanceof InferenceError) || error.kind === "unreachable")
          throw error
        category = null
      }
      await saveGuess(db, sender.address, { version, category })
    }
  }

  const sorting = new Job(async () => {
    try {
      await indexRest()
      await askModel()
    } catch (error) {
      if (!abort.signal.aborted)
        log("catch_up_sort_failed", {
          reason: error instanceof Error ? error.name : "unknown error",
        })
    }
  })

  /** Reads again when an account was never read or not for a while. */
  const refresh = (reads: readonly InboxRead[]): void => {
    const at = now().getTime()
    if (reading.running || at - triedAt < RETRY_MS) return
    const stale = deps.accounts().some((account) => {
      const read = reads.find(
        ({ source, mailbox }) =>
          source === account.source && mailbox === account.id
      )
      return read === undefined || at - Date.parse(read.readAt) > FRESH_MS
    })
    if (stale) reading.schedule()
  }

  const askGate = async (only: "open" | "all"): Promise<void> => {
    try {
      if (await followBatches(batchDeps, only, now())) reading.schedule()
    } catch {
      // The gate is away; the next look asks again.
    }
  }
  /** Asks the gate about the batches, or joins the question that is going on. */
  const follow = (only: "open" | "all"): Promise<void> => {
    following ??= askGate(only).finally(() => {
      following = undefined
    })
    return following
  }

  const accountsOf = ({
    facts,
    reads,
  }: Snapshot): CoreApiCatchUp["accounts"] => {
    const all = new Map<string, Pick<CatchUpAccount, "source" | "id">>()
    for (const account of deps.accounts()) all.set(accountKey(account), account)
    for (const { source, mailbox } of reads)
      all.set(accountKey({ source, id: mailbox }), { source, id: mailbox })
    return [...all]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, { source, id }]) => {
        const read = reads.some(
          (one) => one.source === source && one.mailbox === id
        )
        const own = facts.messages.filter(
          (message) => message.source === source && message.mailbox === id
        )
        return {
          id,
          source,
          inbox: own.length,
          unread: read ? own.filter(({ unread }) => unread).length : null,
          problem: problems.get(key) ?? null,
        }
      })
  }

  const stateOf = (
    reads: readonly InboxRead[]
  ): Pick<CoreApiCatchUp, "state" | "progress"> => {
    if (reading.running && (asked || reads.length === 0))
      return {
        state: "reading",
        progress: reading.progress ?? { done: 0, total: 0 },
      }
    if (reads.length === 0) return { state: "none", progress: null }
    return sorting.running
      ? { state: "sorting", progress: sorting.progress }
      : { state: "ready", progress: null }
  }

  const updateGroup = async (
    group: NonNullable<Parameters<CatchUpArea["update"]>[0]["group"]>
  ): Promise<Outcome<null>> => {
    const { id, on, change } = group
    if (isLocked(id)) return invalid("group.id", "cannot be changed")
    const { groups } = current()
    if (!groups.some((known) => known.id === id))
      return { ok: false, code: "not_found", message: "no such group" }
    const name = group.name?.trim()
    if (name !== undefined) {
      if (name === "" || hasHidden(name))
        return invalid("group.name", "cannot be used as a name")
      if (
        groups.some(
          (other) =>
            other.id !== id && plainName(other.name) === plainName(name)
        )
      )
        return invalid("group.name", "is the name of another group")
    }
    if (name === undefined && on === undefined && change === undefined)
      return invalid("group", "changes nothing")
    const problem = change === undefined ? null : changeProblem(change)
    if (problem !== null)
      return invalid(`group.change.${problem.field}`, problem.message)
    await saveGroupEdit(db, id, {
      ...(name === undefined ? {} : { name }),
      ...(on === undefined ? {} : { on }),
      ...(change === undefined ? {} : { change }),
    })
    return { ok: true, body: null }
  }

  const updateSender = async (
    sender: NonNullable<Parameters<CatchUpArea["update"]>[0]["sender"]>
  ): Promise<Outcome<null>> => {
    const { to } = sender
    const address = senderKey(sender.address)
    if (!address.includes("@"))
      return invalid("sender.address", "is not an address")
    if (current().facts.own.has(address))
      return invalid("sender.address", "is one of your own")
    if (
      to !== null &&
      !isCategory(to) &&
      !ownMailboxes(db, ownerEdits(db)).has(to)
    )
      return invalid("sender.to", "is no group for a sender")
    await saveSenderEdit(db, address, to, now())
    return { ok: true, body: null }
  }

  return {
    view: async () => {
      const at = now().getTime()
      if (at - followedAt >= FOLLOW_MS) {
        followedAt = at
        await waitAtMost(follow("all"), GATE_WAIT_MS)
      }
      refresh(inboxReads(db))
      const now_ = current()
      const { reads, groups } = now_
      return {
        ...stateOf(reads),
        readAt: reads.map(({ readAt }) => readAt).sort()[0] ?? null,
        accounts: accountsOf(now_),
        groups: groups.map((group) => describeGroup(db, group)),
        labels: ownLabelNames(db).filter(isUsableName).slice(0, MAX_LABELS),
      }
    },
    read: () => {
      asked = true
      reading.schedule()
    },
    members: (groupId, page) => {
      const group = current().groups.find(({ id }) => id === groupId)
      return group === undefined ? undefined : groupPage(db, group, page)
    },
    update: async (change) => {
      const { group, sender } = change
      if ((group === undefined) === (sender === undefined))
        return invalid("", "name a group or a sender, and only one")
      if (group !== undefined) return updateGroup(group)
      return sender === undefined
        ? invalid("sender", "is missing")
        : updateSender(sender)
    },
    clear: (request) => clearGroups(batchDeps, current().groups, request),
    health: () => {
      const known = new Set(deps.accounts().map(accountKey))
      if (known.size === 0) return undefined
      if ([...broken].some((key) => known.has(key))) return "failing"
      return inboxReads(db).some(({ source, mailbox }) =>
        known.has(accountKey({ source, id: mailbox }))
      )
        ? "read"
        : "never"
    },
    tick: () => follow("open"),
    idle: async () => {
      await following
      while (reading.running || sorting.running) {
        await reading.idle()
        await sorting.idle()
      }
    },
    stop: async () => {
      abort.abort()
      await following
      await reading.idle()
      await sorting.idle()
    },
  }
}

/** Resolves when `work` settles or after `waitMs`, whichever is first. */
async function waitAtMost(work: Promise<void>, waitMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([
    work,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, waitMs)
    }),
  ])
  clearTimeout(timer)
}
