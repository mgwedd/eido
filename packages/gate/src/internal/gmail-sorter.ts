import addressparser from "nodemailer/lib/addressparser"
import type { MailSortChange } from "@eido/schemas"
import {
  dailyRequestLimit,
  nextLocalMidnight,
  requestsToday,
} from "./connector-quota"
import { senderOf } from "./bridge/headers"
import {
  GMAIL_MESSAGE_PATH,
  GmailCallError,
  gmailCall,
  pinnedGmailUrl,
} from "./gmail-transport"
import type { GmailCallOptions, GmailRoute } from "./gmail-transport"
import { GMAIL_BATCH_MODIFY_PATH, GMAIL_CONNECTOR } from "./gmail-writers"
import { MailSortNoLabel } from "./mail-sort/no-label"
import { MailSortRefused, MailSortUnreachable } from "./mail-sort/types"
import type {
  MailSorter,
  SortBefore,
  SortOutcome,
  SortSkip,
} from "./mail-sort/types"

// Sorts and unsorts Gmail. Everything is a label there: archiving takes INBOX off, marking read
// takes UNREAD off, a folder is a label on a message that left the inbox. So one batchModify makes
// the whole change of a message at once, and nothing is ever half done.
//
// Each message is read first, its From and its labels: a message under an approved id from
// another sender, starred since, or no longer in the inbox is left alone. That is one request a
// message, and each counts against the connector's daily budget (ADR 0014).
//
// Only labels the owner made are used, found by name. Gmail's own (TRASH and SPAM among them) are
// not, so nothing here can move a message to either, and nothing deletes.

export const GMAIL_SORT_CHUNK = 200
/** Reads under way at once, well inside Gmail's own limit per second. */
const READS_AT_ONCE = 8
/** The share of the day's requests that clearing mail may use, so that sync keeps the rest. */
const BUDGET_SHARE = 0.8
/** Each call to Gmail ends by itself after this. */
const REQUEST_LIMIT_MS = 60_000

const LABELS_PATH = "/gmail/v1/users/me/labels"
const KIND = "email.sort"
const INBOX = "INBOX"
const UNREAD = "UNREAD"
const STARRED = "STARRED"
const GONE_FROM_SIGHT = ["TRASH", "SPAM"]

export type GmailSorterOptions = GmailCallOptions

type Label = { id: string; name: string }
type Ids = { label: string | undefined; folder: string | undefined }
type State = { from: string; labels: ReadonlySet<string> }
type Edit = { add: string[]; remove: string[] }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
const isStrings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string")

const plain = (name: string) => name.normalize("NFC").toLowerCase()

const skip = (id: string, reason: SortSkip): SortOutcome => ({
  id,
  done: false,
  reason,
})

/** The labels the owner made, from Gmail's list; its own have type "system". */
function ownLabels(body: unknown): Label[] {
  const listed = isRecord(body) ? (body["labels"] ?? []) : undefined
  if (!Array.isArray(listed))
    throw new MailSortUnreachable("Gmail's label list is not readable")
  return listed.flatMap((entry: unknown) =>
    isRecord(entry) &&
    entry["type"] === "user" &&
    typeof entry["id"] === "string" &&
    typeof entry["name"] === "string"
      ? [{ id: entry["id"], name: entry["name"] }]
      : []
  )
}

function stateOf(id: string, body: unknown): State {
  const labels = isRecord(body) ? (body["labelIds"] ?? []) : undefined
  const payload = isRecord(body) ? body["payload"] : undefined
  const headers = isRecord(payload) ? (payload["headers"] ?? []) : []
  // A message with no labels has no labelIds, and one with no From no headers.
  if (
    !isRecord(body) ||
    body["id"] !== id ||
    !isStrings(labels) ||
    !Array.isArray(headers)
  )
    throw new MailSortUnreachable(
      "Gmail's answer about a message is not readable"
    )
  const from: unknown = headers.find(
    (header: unknown) =>
      isRecord(header) &&
      typeof header["name"] === "string" &&
      header["name"].toLowerCase() === "from"
  )
  const value = isRecord(from) ? from["value"] : undefined
  return {
    from: senderOf(
      typeof value === "string" ? addressparser(value, { flatten: true }) : []
    ),
    labels: new Set(labels),
  }
}

/** Runs `work` for each item, a few at once, and stops at the first failure. */
async function each<T, R>(
  items: readonly T[],
  work: (item: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = []
  const [first, ...rest] = items.entries()
  if (first === undefined) return results
  // One alone, so that an expired token is renewed once and not by every read at once.
  results[first[0]] = await work(first[1])
  let failed = false
  await Promise.all(
    Array.from({ length: READS_AT_ONCE }, async () => {
      for (;;) {
        const next = rest.shift()
        if (next === undefined || failed) return
        try {
          results[next[0]] = await work(next[1])
        } catch (error) {
          failed = true
          throw error
        }
      }
    })
  )
  return results
}

export function createGmailSorter(options: GmailSorterOptions): MailSorter {
  const now = options.now ?? Date.now
  let ending = new AbortController()
  let known: Label[] | undefined

  /** The options of the calls of one run, which `close` can cut short. */
  function callOptions(): GmailCallOptions {
    const send = options.fetch ?? fetch
    const { signal } = ending
    return {
      ...options,
      fetch: (url, init) =>
        send(url, {
          ...init,
          signal: AbortSignal.any([
            signal,
            AbortSignal.timeout(REQUEST_LIMIT_MS),
          ]),
        }),
      sleep: (ms) =>
        new Promise((resolve, reject) => {
          const stop = () => {
            clearTimeout(timer)
            reject(new MailSortUnreachable("the gate is stopping"))
          }
          const timer = setTimeout(() => {
            signal.removeEventListener("abort", stop)
            resolve()
          }, ms)
          if (signal.aborted) stop()
          else signal.addEventListener("abort", stop, { once: true })
        }),
    }
  }

  function url(route: GmailRoute, id?: string): string {
    const pinned = pinnedGmailUrl(options.db, GMAIL_CONNECTOR, route, id)
    if (pinned === undefined)
      throw new MailSortRefused(
        "the approved Gmail setup does not cover sorting mail"
      )
    return pinned
  }

  /** One call, with its failure as the runner knows them. Undefined when Gmail has no such thing. */
  async function ask(
    call: GmailCallOptions,
    to: string,
    init: { method: string; body?: string }
  ): Promise<Response | undefined> {
    try {
      return await gmailCall(call, to, GMAIL_CONNECTOR, init)
    } catch (error) {
      if (!(error instanceof GmailCallError))
        throw error instanceof MailSortUnreachable
          ? error
          : new MailSortUnreachable("Gmail could not be reached")
      const { status, rateLimited } = error
      if (rateLimited)
        throw new MailSortUnreachable(error.message, error.retryAfterMs)
      if (init.method === "GET" && status === 404) return undefined
      if (
        status === undefined ||
        status >= 500 ||
        status === 401 ||
        status === 408
      )
        throw new MailSortUnreachable(error.message)
      throw new MailSortRefused(error.message)
    }
  }

  /**
   * Waits for the next day when this chunk would eat into the requests kept for sync. A budget too
   * small for even one chunk is left to the hard limit, or nothing would ever run.
   */
  function withinBudget(requests: number): void {
    const limit = dailyRequestLimit(options.db, GMAIL_CONNECTOR)
    if (limit === undefined) return
    const row = options.db
      .prepare(
        "SELECT quota_day, quota_requests FROM connectors WHERE name = ?"
      )
      .get(GMAIL_CONNECTOR)
    const used = requestsToday(
      {
        quota_day: row?.["quota_day"],
        quota_requests: row?.["quota_requests"],
      },
      now()
    )
    const share = Math.floor(limit * BUDGET_SHARE)
    if (requests <= share && used + requests > share)
      throw new MailSortUnreachable(
        "the rest of today's Gmail requests are kept for sync",
        nextLocalMidnight(now()) - now()
      )
  }

  async function labels(call: GmailCallOptions, again: boolean) {
    if (known !== undefined && !again) return known
    const response = await ask(
      call,
      url({ method: "GET", pathPattern: LABELS_PATH }),
      { method: "GET" }
    )
    known = ownLabels(await body(response))
    return known
  }

  /** The label of this name, or the one that differs only in capitals: Gmail takes them as one. */
  const named = (own: readonly Label[], name: string) =>
    (
      own.find((label) => label.name === name) ??
      own.find((label) => plain(label.name) === plain(name))
    )?.id

  /** The ids of a change's label and folder; asks Gmail again before it calls one missing. */
  async function idsOf(
    call: GmailCallOptions,
    change: MailSortChange
  ): Promise<Ids> {
    const names = [change.label, change.folder].filter(
      (name) => name !== undefined
    )
    if (names.length === 0) return { label: undefined, folder: undefined }
    let own = await labels(call, false)
    if (names.some((name) => named(own, name) === undefined))
      own = await labels(call, true)
    return {
      label: change.label === undefined ? undefined : named(own, change.label),
      folder:
        change.folder === undefined ? undefined : named(own, change.folder),
    }
  }

  /** From and labels of each message now; undefined for one that is gone. */
  const states = (call: GmailCallOptions, ids: readonly string[]) =>
    each(ids, async (id) => {
      const read = url({ method: "GET", pathPattern: GMAIL_MESSAGE_PATH }, id)
      const response = await ask(
        call,
        `${read}?format=metadata&metadataHeaders=From&fields=id,labelIds,payload/headers`,
        { method: "GET" }
      )
      return response === undefined
        ? undefined
        : stateOf(id, await body(response))
    })

  /** Makes each edit, the messages with the same one in one call. */
  async function modify(
    call: GmailCallOptions,
    to: string,
    edits: ReadonlyMap<string, Edit>
  ): Promise<void> {
    const same = new Map<string, { ids: string[] } & Edit>()
    for (const [id, { add, remove }] of edits) {
      const key = JSON.stringify([add, remove])
      const group = same.get(key) ?? { ids: [], add, remove }
      group.ids.push(id)
      same.set(key, group)
    }
    for (const { ids, add, remove } of same.values()) {
      const response = await ask(call, to, {
        method: "POST",
        body: JSON.stringify({
          ids,
          ...(add.length === 0 ? {} : { addLabelIds: add }),
          ...(remove.length === 0 ? {} : { removeLabelIds: remove }),
        }),
      })
      void response?.body?.cancel().catch(() => undefined)
    }
  }

  /** Where edits go. Asked for before anything is read, so an old setup stops a run at once. */
  const modifyUrl = () =>
    url({
      method: "POST",
      pathPattern: GMAIL_BATCH_MODIFY_PATH,
      intentKind: KIND,
    })

  const checked = (items: readonly unknown[]) => {
    if (items.length > GMAIL_SORT_CHUNK)
      throw new RangeError(`at most ${GMAIL_SORT_CHUNK} messages at a time`)
  }

  /** A refusal can mean that a label Gmail knew by this id is gone, so the names are read again. */
  async function run<T>(
    work: (call: GmailCallOptions) => Promise<T>
  ): Promise<T> {
    try {
      return await work(callOptions())
    } catch (error) {
      if (error instanceof MailSortRefused) known = undefined
      throw error
    }
  }

  return {
    connector: GMAIL_CONNECTOR,
    chunk: GMAIL_SORT_CHUNK,

    prepare: (change) =>
      run(async (call) => {
        const ids = await idsOf(call, change)
        for (const what of ["label", "folder"] as const) {
          const name = change[what]
          if (name === undefined || ids[what] !== undefined) continue
          // Both may be the same new label.
          if (named(await labels(call, false), name) !== undefined) continue
          const to = url({
            method: "POST",
            pathPattern: LABELS_PATH,
            intentKind: KIND,
          })
          try {
            await ask(call, to, {
              method: "POST",
              body: JSON.stringify({
                name,
                labelListVisibility: "labelShow",
                messageListVisibility: "show",
              }),
            })
          } catch (error) {
            if (!(error instanceof MailSortRefused)) throw error
          }
          // The list says whether it is there, whoever made it.
          if (named(await labels(call, true), name) === undefined)
            throw new MailSortNoLabel(what, name)
        }
      }),

    apply: async (items, change, journal) => {
      checked(items)
      return run(async (call) => {
        const to = modifyUrl()
        withinBudget(items.length + 2)
        const ids = await idsOf(call, change)
        for (const what of ["label", "folder"] as const)
          if (change[what] !== undefined && ids[what] === undefined)
            throw new MailSortNoLabel(what, change[what])
        const read = await states(
          call,
          items.map(({ id }) => id)
        )
        const outcomes = new Map<string, SortOutcome>()
        const work = new Map<string, { before: SortBefore; edit: Edit }>()
        const leaves = change.to !== "stay"
        items.forEach((item, index) => {
          const { id, claimed } = item
          const state = read[index]
          const has = (label: string | undefined) =>
            label !== undefined && state?.labels.has(label) === true
          const inbox = has(INBOX) && !GONE_FROM_SIGHT.some(has)
          if (state === undefined) outcomes.set(id, skip(id, "gone"))
          else if (state.from !== item.from)
            outcomes.set(id, skip(id, "sender_changed"))
          else if (!inbox) {
            // Gmail makes the whole change at once, so all of it is there or the owner moved it.
            const ours =
              claimed !== undefined &&
              leaves &&
              !GONE_FROM_SIGHT.some(has) &&
              (!claimed.unread || !has(UNREAD)) &&
              (!claimed.labelled || has(ids.label)) &&
              (change.to !== "folder" || has(ids.folder))
            outcomes.set(
              id,
              ours ? { id, done: true, before: claimed } : skip(id, "moved")
            )
          } else {
            const begun =
              claimed !== undefined &&
              ((claimed.labelled && has(ids.label)) ||
                (claimed.unread && !has(UNREAD)))
            if (has(STARRED) && item.starred !== true && !begun) {
              outcomes.set(id, skip(id, "starred"))
              return
            }
            const before: SortBefore = claimed ?? {
              unread: change.read && has(UNREAD),
              labelled: ids.label !== undefined && !has(ids.label),
              left: leaves,
              ...(change.to === "folder" ? { filed: !has(ids.folder) } : {}),
            }
            const edit: Edit = {
              add: [
                ...new Set([
                  ...(before.labelled && ids.label !== undefined
                    ? [ids.label]
                    : []),
                  ...(ids.folder === undefined ? [] : [ids.folder]),
                ]),
              ].filter((label) => !has(label)),
              remove: [
                ...(leaves ? [INBOX] : []),
                ...(before.unread && has(UNREAD) ? [UNREAD] : []),
              ],
            }
            outcomes.set(id, { id, done: true, before })
            if (edit.add.length > 0 || edit.remove.length > 0)
              work.set(id, { before, edit })
          }
        })
        if (work.size > 0) {
          journal(new Map([...work].map(([id, { before }]) => [id, before])))
          await modify(
            call,
            to,
            new Map([...work].map(([id, w]) => [id, w.edit]))
          )
        }
        return items.map(({ id }) => outcomes.get(id) ?? skip(id, "refused"))
      })
    },

    undo: async (items, change) => {
      checked(items)
      return run(async (call) => {
        const to = modifyUrl()
        const ids = await idsOf(call, change)
        const read = await states(
          call,
          items.map(({ id }) => id)
        )
        const edits = new Map<string, Edit>()
        const outcomes = items.map(({ id, from, before }, index) => {
          const state = read[index]
          if (state === undefined) return skip(id, "gone")
          if (state.from !== from) return skip(id, "sender_changed")
          const has = (label: string | undefined) =>
            label !== undefined && state.labels.has(label)
          const inbox = has(INBOX)
          // Where the change left it: in the inbox when it stayed, else out of it, in its folder.
          const there =
            !GONE_FROM_SIGHT.some(has) &&
            (inbox ||
              (before.left && (ids.folder === undefined || has(ids.folder))))
          if (!there) return skip(id, "moved")
          const edit: Edit = {
            add: [
              ...(inbox ? [] : [INBOX]),
              ...(before.unread && !has(UNREAD) ? [UNREAD] : []),
            ],
            remove: [
              ...new Set([
                ...(before.labelled && ids.label !== undefined
                  ? [ids.label]
                  : []),
                ...(before.filed === true && ids.folder !== undefined
                  ? [ids.folder]
                  : []),
              ]),
            ].filter(has),
          }
          if (edit.add.length > 0 || edit.remove.length > 0) edits.set(id, edit)
          return { id, done: true, before } satisfies SortOutcome
        })
        await modify(call, to, edits)
        return outcomes
      })
    },

    close: () => {
      ending.abort()
      ending = new AbortController()
      known = undefined
      return Promise.resolve()
    },
  }

  async function body(response: Response | undefined): Promise<unknown> {
    try {
      const parsed: unknown = await response?.json()
      return parsed
    } catch {
      throw new MailSortUnreachable("Gmail's answer broke off")
    }
  }
}
