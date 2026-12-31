import type { CopyResponseObject, ImapFlow, ListResponse } from "imapflow"
import type { MailSortChange } from "@eido/schemas"
import type { Vault } from "../vault/vault"
import { MailSortNoLabel } from "../mail-sort/no-label"
import { MailSortRefused, MailSortUnreachable } from "../mail-sort/types"
import type {
  MailSorter,
  SortBefore,
  SortItem,
  SortOutcome,
  SortSkip,
  SortUndoItem,
} from "../mail-sort/types"
import { PROTON_CONNECTOR } from "./config"
import type { BridgeConfig } from "./config"
import { imapAnswer, imapError } from "./errors"
import { imapSet, readRows } from "./rows"
import type { Row } from "./rows"
import { createBridgeSessions } from "./session"
import { createSortIndex, inside } from "./sort-index"

// Sorts and unsorts Proton Mail through Bridge, by what Bridge's own source does with each command:
//
//   archive, folder   UID MOVE INBOX -> the \Archive mailbox, or Folders/<name>
//   label             UID COPY INBOX -> Labels/<name>, only for messages without it
//   read              UID STORE +FLAGS \Seen, only on the unread
//   undo of a move    UID MOVE back to INBOX
//   undo of a label   UID MOVE Labels/<name> -> INBOX, which takes the label off as it goes
//
// - Label, read, then move: a message still in the inbox is one not finished.
// - Bridge takes a message out of a mailbox it is already in before it puts it there, and a failure
//   between the two leaves the message in no folder. So nothing is moved or copied to where it
//   already is, and a labelled message still in the inbox goes to Archive first.
// - Bridge acts on its last view of the selected mailbox until a NOOP. A message the owner moved in
//   the meantime would end in no folder, so a NOOP and a look at what is left come right before
//   every change.
// - A NO, or an OK that names fewer messages than were asked, proves nothing: what happened is read
//   back by Proton's own id. That id also is what decides which message is which; a UID is a hint.
// - Nothing here deletes. The label of an undone batch stays in the owner's list.
//
// Each call opens its own session. It is not one of the mail reads the gate counts (bridge.ts): it
// holds no message content, and Bridge serves sync's session between two commands of this one.

/** One page of Proton's label API. Past it Bridge can fail with the first page done. */
export const PROTON_SORT_CHUNK = 150

const INBOX = "INBOX"
/** The longest one call may take. What it learned is kept, so the next try starts further on. */
const CALL_LIMIT_MS = 5 * 60_000
/**
 * How long Bridge may show a message in two mailboxes after a move. It asks Proton for news every
 * 20 to 40 seconds, and until then a message taken from a label still shows where it was.
 */
const SETTLE_MS = 2 * 60_000
const SETTLE_RETRY_MS = 15_000
/**
 * How long the index outlives `close`. The runner closes before every pause, and a try after it
 * would otherwise read a large mailbox again from the start.
 */
const KEEP_MS = 70 * 60_000

export type ProtonSorterOptions = {
  config: BridgeConfig
  vault: Vault
  now?: () => number
  /** Tests shorten it. */
  callLimitMs?: number
}

type Places = {
  archive: string | undefined
  /** Where the change moves a message; undefined when it stays. */
  to: string | undefined
  label: string | undefined
}

const plain = (name: string) => name.normalize("NFC").toLowerCase()

/** The mailbox of this name, or the one that differs only in capitals: Proton takes them as one. */
function named(
  listed: readonly ListResponse[],
  parent: "Labels" | "Folders",
  name: string
): string | undefined {
  const path = `${parent}/${name}`
  const paths = listed.map((entry) => entry.path)
  return paths.includes(path)
    ? path
    : paths.find((other) => plain(other) === plain(path))
}

async function selectable(client: ImapFlow): Promise<ListResponse[]> {
  return (await client.list()).filter((entry) => !entry.flags.has("\\Noselect"))
}

/** By its attribute alone: imapflow also guesses by name, and would take a label called Archive. */
function archiveOf(listed: readonly ListResponse[]): string | undefined {
  return listed.find((entry) =>
    [...entry.flags].some((flag) => flag.toLowerCase() === "\\archive")
  )?.path
}

function placesOf(
  listed: readonly ListResponse[],
  change: MailSortChange
): Places {
  const archive = archiveOf(listed)
  return {
    archive,
    to:
      change.to === "archive"
        ? archive
        : change.to === "folder"
          ? named(listed, "Folders", change.folder ?? "")
          : undefined,
    label:
      change.label === undefined
        ? undefined
        : named(listed, "Labels", change.label),
  }
}

const noArchive = () =>
  new MailSortRefused("Bridge shows no Archive folder to move mail to")

/** The change's label and folder that the account does not have. */
function missing(
  places: Places,
  change: MailSortChange
): { what: "label" | "folder"; name: string; path: string }[] {
  return [
    ...(change.label !== undefined && places.label === undefined
      ? [
          {
            what: "label" as const,
            name: change.label,
            path: `Labels/${change.label}`,
          },
        ]
      : []),
    ...(change.to === "folder" && places.to === undefined
      ? [
          {
            what: "folder" as const,
            name: change.folder ?? "",
            path: `Folders/${change.folder ?? ""}`,
          },
        ]
      : []),
  ]
}

/** The runner's two kinds of failure, for whatever went wrong while talking to Bridge. */
function sortError(error: unknown): Error {
  if (
    error instanceof MailSortRefused ||
    error instanceof MailSortUnreachable ||
    error instanceof RangeError
  )
    return error
  return imapAnswer(error) === "refused"
    ? new MailSortRefused("Bridge refused the request")
    : new MailSortUnreachable(imapError(error).message)
}

class JournalError extends Error {
  readonly reason: unknown
  constructor(reason: unknown) {
    super("the journal could not be written")
    this.reason = reason
  }
}

const skip = (id: string, reason: SortSkip): SortOutcome => ({
  id,
  done: false,
  reason,
})

export function createProtonSorter({
  config,
  vault,
  now = Date.now,
  callLimitMs = CALL_LIMIT_MS,
}: ProtonSorterOptions): MailSorter {
  const { withImap } = createBridgeSessions({ config, vault })
  const index = createSortIndex()
  const open = new Set<ImapFlow>()
  /** Why the last command of a session failed. */
  const failures = new WeakMap<ImapFlow, unknown>()
  /** Messages Bridge showed in two mailboxes, and since when. */
  const twice = new Map<string, number>()

  let idle: NodeJS.Timeout | undefined

  async function session<T>(
    work: (client: ImapFlow) => Promise<T>
  ): Promise<T> {
    clearTimeout(idle)
    let failure: { error: unknown } | undefined
    let current: ImapFlow | undefined
    const limit = setTimeout(() => current?.close(), callLimitMs)
    try {
      return await withImap(
        async (client) => {
          try {
            // imapflow would emulate MOVE with a COPY, a flag and an EXPUNGE, and without UIDPLUS
            // nothing says what was moved.
            for (const needed of ["MOVE", "UIDPLUS"])
              if (!client.capabilities.has(needed))
                throw new MailSortRefused(`Bridge does not support ${needed}`)
            return await work(client)
          } catch (error) {
            failure = { error }
            throw error
          }
        },
        {
          opened: (client) => {
            current = client
            open.add(client)
          },
          failed: (client, error) => failures.set(client, error),
        }
      )
    } catch (error) {
      const cause = failure === undefined ? error : failure.error
      throw cause instanceof JournalError ? cause.reason : sortError(cause)
    } finally {
      clearTimeout(limit)
      if (current !== undefined) open.delete(current)
    }
  }

  /** Runs a command for which imapflow answers `false` to a NO and to a lost connection alike. */
  async function answered<T>(
    client: ImapFlow,
    command: () => Promise<T | false>
  ): Promise<T> {
    failures.delete(client)
    const result = await command()
    if (result !== false) return result
    throw client.usable
      ? sortError(failures.get(client))
      : new MailSortUnreachable("Bridge went away during a change")
  }

  /** The messages of the selected mailbox that are still there, after Bridge caught up. */
  async function left(
    client: ImapFlow,
    rows: readonly Row[]
  ): Promise<Map<number, { starred: boolean }>> {
    await client.noop()
    if (rows.length === 0) return new Map()
    const uidValidity =
      client.mailbox === false ? "" : String(client.mailbox.uidValidity)
    if (rows.some((row) => row.uidValidity !== uidValidity))
      throw new MailSortUnreachable("Bridge numbered the mailbox anew")
    const fetched = await client.fetchAll(
      imapSet(rows.map((row) => row.uid)),
      { uid: true, flags: true },
      { uid: true }
    )
    return new Map(
      fetched.map((message) => [
        message.uid,
        { starred: message.flags?.has("\\Flagged") === true },
      ])
    )
  }

  /** The rows whose message a COPY or MOVE did not name in its answer. */
  const unnamed = (result: CopyResponseObject, rows: readonly Row[]) =>
    rows.filter((row) => result.uidMap?.has(row.uid) !== true)

  /**
   * Moves the messages that are still in `from`, and returns the ids of those that are in `to` now.
   * None of them may be in `to` before. A message that is in neither was moved by the owner.
   */
  async function move(
    client: ImapFlow,
    from: string,
    to: string,
    rows: readonly Row[]
  ): Promise<Set<string>> {
    const { asked, unclear } = await inside(client, from, false, async () => {
      const there = await left(client, rows)
      const asked = rows.filter((row) => there.has(row.uid))
      if (asked.length === 0) return { asked, unclear: asked }
      const result = await answered(client, () =>
        client.messageMove(imapSet(asked.map((row) => row.uid)), to, {
          uid: true,
        })
      )
      return { asked, unclear: unnamed(result, asked) }
    })
    const moved = new Set(asked.flatMap((row) => row.id ?? []))
    if (unclear.length === 0) return moved
    const ids = unclear.flatMap((row) => row.id ?? [])
    const [before, after] = [
      await index.find(client, from, ids),
      await index.find(client, to, ids),
    ]
    if (before.size > 0)
      throw new MailSortUnreachable("Bridge left some messages where they were")
    for (const id of ids) if (!after.has(id)) moved.delete(id)
    return moved
  }

  /**
   * Checks messages against the mailbox they are about to go to. One that is in both waits: that
   * passes when Bridge has asked Proton for news. The answer names those that stay in both.
   */
  function stuckIn(
    rows: ReadonlyMap<string, Row>,
    there: ReadonlyMap<string, Row>
  ): Set<string> {
    const at = now()
    const stuck = new Set<string>()
    let waiting = false
    for (const id of rows.keys()) {
      if (!there.has(id)) {
        twice.delete(id)
        continue
      }
      const since = twice.get(id) ?? at
      twice.set(id, since)
      if (at - since < SETTLE_MS) waiting = true
      else stuck.add(id)
    }
    if (waiting)
      throw new MailSortUnreachable(
        "Bridge has not caught up with an earlier move",
        SETTLE_RETRY_MS
      )
    return stuck
  }

  /** The messages in the inbox: first where the list says they are, then by their id. */
  async function inInbox(
    client: ImapFlow,
    items: readonly SortItem[]
  ): Promise<{ rows: Map<string, Row>; unreadable: Set<string> }> {
    const hinted = new Map(
      items.flatMap((item) =>
        item.uid === undefined ? [] : [[item.uid, item.id] as const]
      )
    )
    const wanted = new Set(items.map((item) => item.id))
    const rows = new Map<string, Row>()
    const unreadable = new Set<string>()
    const read = await inside(client, INBOX, true, () =>
      readRows(
        client,
        [...hinted.keys()].sort((a, b) => a - b)
      )
    )
    index.learn(read)
    for (const row of read) {
      const id = hinted.get(row.uid)
      if (row.unreadable && id !== undefined) unreadable.add(id)
      else if (row.id !== undefined && wanted.has(row.id)) rows.set(row.id, row)
    }
    const others = [...wanted].filter(
      (id) => !rows.has(id) && !unreadable.has(id)
    )
    for (const [id, row] of await index.find(client, INBOX, others))
      rows.set(id, row)
    return { rows, unreadable }
  }

  const checked = (items: readonly unknown[]) => {
    if (items.length > PROTON_SORT_CHUNK)
      throw new RangeError(`at most ${PROTON_SORT_CHUNK} messages at a time`)
  }

  return {
    connector: PROTON_CONNECTOR,
    chunk: PROTON_SORT_CHUNK,

    prepare: (change) =>
      session(async (client) => {
        const places = placesOf(await selectable(client), change)
        if (change.to === "archive" && places.to === undefined)
          throw noArchive()
        for (const { what, name, path } of missing(places, change)) {
          // A slash would make a folder in a folder.
          if (name.includes("/")) throw new MailSortNoLabel(what, name)
          try {
            await client.mailboxCreate(path)
          } catch (error) {
            if (imapAnswer(error) !== "refused") throw error
            // Bridge answers a plain NO, also for a name made a moment ago.
            const parent = what === "label" ? "Labels" : "Folders"
            if (named(await selectable(client), parent, name) === undefined)
              throw new MailSortNoLabel(what, name)
          }
        }
      }),

    apply: (items, change, journal) =>
      session(async (client) => {
        checked(items)
        const places = placesOf(await selectable(client), change)
        const [gone] = missing(places, change)
        if (gone !== undefined) throw new MailSortNoLabel(gone.what, gone.name)
        if (change.to === "archive" && places.to === undefined)
          throw noArchive()

        const { rows, unreadable } = await inInbox(client, items)
        const tagged =
          places.label === undefined
            ? new Map<string, Row>()
            : await index.find(client, places.label, [...rows.keys()])
        const there =
          places.to === undefined
            ? new Map<string, Row>()
            : await index.find(client, places.to, [
                ...rows.keys(),
                ...items.flatMap((item) =>
                  item.claimed !== undefined && !rows.has(item.id)
                    ? [item.id]
                    : []
                ),
              ])
        const stuck = stuckIn(rows, there)

        const outcomes = new Map<string, SortOutcome>()
        const work = new Map<string, { row: Row; before: SortBefore }>()
        for (const item of items) {
          const { id, claimed } = item
          const row = rows.get(id)
          const moved = claimed === undefined ? undefined : there.get(id)
          const found = row ?? moved
          if (found === undefined)
            outcomes.set(id, skip(id, unreadable.has(id) ? "refused" : "moved"))
          else if (found.from !== item.from)
            outcomes.set(id, skip(id, "sender_changed"))
          else if (row === undefined && claimed !== undefined)
            outcomes.set(id, { id, done: true, before: claimed })
          else if (stuck.has(id)) outcomes.set(id, skip(id, "refused"))
          else {
            // Something of the change is there already, so the star came after it began.
            const begun =
              claimed !== undefined &&
              ((claimed.labelled && tagged.has(id)) ||
                (claimed.unread && found.seen))
            if (found.starred && item.starred !== true && !begun)
              outcomes.set(id, skip(id, "starred"))
            else
              work.set(id, {
                row: found,
                before: claimed ?? {
                  unread: change.read && !found.seen,
                  labelled: places.label !== undefined && !tagged.has(id),
                  left: places.to !== undefined,
                },
              })
          }
        }

        const rowsOf = (pick: (id: string, before: SortBefore) => boolean) =>
          [...work].flatMap(([id, { row, before }]) =>
            pick(id, before) ? [row] : []
          )
        const toLabel = () =>
          rowsOf((id, before) => before.labelled && !tagged.has(id))
        /** A last look at the inbox; what the owner took out or starred since is left alone. */
        const look = async (stars: boolean) => {
          const here = await left(
            client,
            rowsOf(() => true)
          )
          for (const [id, { row }] of work) {
            const flags = here.get(row.uid)
            if (flags === undefined) outcomes.set(id, skip(id, "moved"))
            else if (stars && flags.starred && !row.starred)
              outcomes.set(id, skip(id, "starred"))
            else continue
            work.delete(id)
          }
        }

        await inside(client, INBOX, false, async () => {
          await look(true)
          const changing = [...work].filter(
            ([id, { row, before }]) =>
              places.to !== undefined ||
              (before.labelled && !tagged.has(id)) ||
              (before.unread && !row.seen)
          )
          if (changing.length === 0) return
          try {
            journal(new Map(changing.map(([id, { before }]) => [id, before])))
          } catch (error) {
            throw new JournalError(error)
          }
        })

        // What went through before a refusal, for the messages it leaves in the inbox.
        const copied = new Set<string>()
        const read = new Set<string>()
        const partly = () =>
          new Map(
            [...work].flatMap(([id, { row, before }]) => {
              const part: SortBefore = {
                unread: before.unread && (row.seen || read.has(id)),
                labelled: before.labelled && (tagged.has(id) || copied.has(id)),
                left: false,
              }
              return part.unread || part.labelled ? [[id, part] as const] : []
            })
          )
        const whole = async (step: () => Promise<void>) => {
          try {
            await step()
          } catch (error) {
            const failure = sortError(error)
            throw failure instanceof MailSortRefused
              ? new MailSortRefused(failure.message, partly())
              : error
          }
        }

        await whole(async () => {
          if (places.label !== undefined && toLabel().length > 0) {
            const to = places.label
            const asked = toLabel()
            const result = await inside(client, INBOX, false, () =>
              answered(client, () =>
                client.messageCopy(imapSet(asked.map((row) => row.uid)), to, {
                  uid: true,
                })
              )
            )
            const unclear = unnamed(result, asked)
            if (unclear.length > 0) {
              const ids = unclear.flatMap((row) => row.id ?? [])
              const labelled = await index.find(client, to, ids)
              const here = await index.find(client, INBOX, ids)
              if (ids.some((id) => here.has(id) && !labelled.has(id)))
                throw new MailSortUnreachable("Bridge left some messages out")
            }
            for (const { id } of asked) if (id !== undefined) copied.add(id)
          }

          await inside(client, INBOX, false, async () => {
            await look(false)
            const unread = rowsOf((id, before) => before.unread).filter(
              (row) => !row.seen
            )
            if (unread.length > 0)
              await answered(client, () =>
                client.messageFlagsAdd(
                  imapSet(unread.map((row) => row.uid)),
                  ["\\Seen"],
                  { uid: true, silent: true }
                )
              )
            for (const { id } of unread) if (id !== undefined) read.add(id)
          })

          if (places.to !== undefined && work.size > 0) {
            const moved = await move(
              client,
              INBOX,
              places.to,
              rowsOf(() => true)
            )
            for (const id of [...work.keys()])
              if (!moved.has(id)) {
                outcomes.set(id, skip(id, "moved"))
                work.delete(id)
              }
          }
        })
        for (const [id, { before }] of work)
          outcomes.set(id, { id, done: true, before })
        return items.map(({ id }) => outcomes.get(id) ?? skip(id, "refused"))
      }),

    undo: (items, change, journal) =>
      session((client) => putBack(client, items, change, journal)),

    close: () => {
      for (const client of open) client.close()
      clearTimeout(idle)
      idle = setTimeout(() => {
        index.clear()
        twice.clear()
      }, KEEP_MS)
      idle.unref()
      return Promise.resolve()
    },
  }

  async function putBack(
    client: ImapFlow,
    items: readonly SortUndoItem[],
    change: MailSortChange,
    journal: (aside: readonly string[]) => void
  ): Promise<SortOutcome[]> {
    checked(items)
    const places = placesOf(await selectable(client), change)
    const ids = (pick: (item: SortUndoItem) => boolean) =>
      items.filter(pick).map((item) => item.id)
    const none = new Map<string, Row>()

    const filed =
      places.to === undefined
        ? none
        : await index.find(
            client,
            places.to,
            ids((item) => item.before.left)
          )
    const here = await index.find(
      client,
      INBOX,
      ids(() => true)
    )
    // Only what the change labelled: a label that was there before stays.
    const tagged =
      places.label === undefined
        ? none
        : await index.find(
            client,
            places.label,
            ids(
              ({ id, before, aside }) =>
                before.labelled &&
                (here.has(id) || filed.has(id) || aside === true)
            )
          )
    // An undo that was cut off between its two steps: out of the inbox, the label still on. Without
    // the journal's word for it, that is a message the owner archived. Without the label, the
    // second step was made and the owner archived it since.
    const halfway =
      places.archive === undefined
        ? none
        : await index.find(
            client,
            places.archive,
            ids(
              ({ id, aside }) =>
                aside === true && !here.has(id) && tagged.has(id)
            )
          )

    const outcomes = new Map<string, SortOutcome>()
    const work = new Map<string, SortUndoItem>()
    for (const item of items) {
      const found =
        here.get(item.id) ?? filed.get(item.id) ?? halfway.get(item.id)
      if (found === undefined) outcomes.set(item.id, skip(item.id, "moved"))
      else if (found.from !== item.from)
        outcomes.set(item.id, skip(item.id, "sender_changed"))
      else work.set(item.id, item)
    }
    const drop = (id: string, reason: SortSkip) => {
      outcomes.set(id, skip(id, reason))
      work.delete(id)
    }
    const pick = (
      from: ReadonlyMap<string, Row>,
      want: (id: string) => boolean
    ) =>
      [...work.keys()].flatMap((id) => {
        const row = from.get(id)
        return row !== undefined && want(id) ? [row] : []
      })

    // Still in the inbox with the label on: Bridge would take it out of the inbox to put it there,
    // so it goes by way of Archive.
    const { archive, label } = places
    const labelledHere = () => pick(here, (id) => tagged.has(id))
    /** Out of the inbox to take the label off, now or in the try before this one. */
    const aside = new Set(
      ids(({ id, aside }) => aside === true && !here.has(id) && work.has(id))
    )
    if (labelledHere().length > 0 && archive !== undefined) {
      const around = new Map(
        labelledHere().flatMap((row) =>
          row.id === undefined ? [] : [[row.id, row] as const]
        )
      )
      const both = await index.find(client, archive, [...around.keys()])
      for (const id of stuckIn(around, both)) drop(id, "refused")
      const asked = labelledHere()
      for (const row of asked) if (row.id !== undefined) aside.add(row.id)
      if (asked.length > 0)
        try {
          journal(asked.flatMap((row) => row.id ?? []))
        } catch (error) {
          throw new JournalError(error)
        }
      const moved = await move(client, INBOX, archive, asked)
      for (const row of asked)
        if (row.id !== undefined && !moved.has(row.id)) {
          aside.delete(row.id)
          drop(row.id, "moved")
        }
    } else for (const row of labelledHere()) drop(row.id ?? "", "refused")
    const back = async (from: string, rows: readonly Row[]) => {
      if (rows.length === 0) return
      const moved = await move(client, from, INBOX, rows)
      for (const { id } of rows) {
        if (id === undefined) continue
        aside.delete(id)
        if (!moved.has(id)) drop(id, "moved")
      }
    }
    if (label !== undefined)
      try {
        await back(
          label,
          pick(tagged, (id) => !here.has(id) || aside.has(id))
        )
      } catch (error) {
        // The label could not come off. A message must not be left out of the inbox for that.
        if (error instanceof MailSortRefused && archive !== undefined) {
          const waiting = await index.find(
            client,
            archive,
            items.map((item) => item.id).filter((id) => aside.has(id))
          )
          await back(archive, [...waiting.values()])
        }
        throw error
      }
    if (places.to !== undefined)
      await back(
        places.to,
        pick(filed, (id) => !here.has(id) && !tagged.has(id))
      )

    const unread = [
      ...(
        await index.find(
          client,
          INBOX,
          [...work.values()]
            .filter((item) => item.before.unread)
            .map((item) => item.id)
        )
      ).values(),
    ].filter((row) => row.seen)
    if (unread.length > 0)
      await inside(client, INBOX, false, () =>
        answered(client, () =>
          client.messageFlagsRemove(
            imapSet(unread.map((row) => row.uid)),
            ["\\Seen"],
            { uid: true, silent: true }
          )
        )
      )
    for (const [id, { before }] of work)
      outcomes.set(id, { id, done: true, before })
    return items.map(({ id }) => outcomes.get(id) ?? skip(id, "refused"))
  }
}
