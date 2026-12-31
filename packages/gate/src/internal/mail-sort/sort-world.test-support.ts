import type { DatabaseSync } from "node:sqlite"
import type { MailSortChange } from "@eido/schemas"
import type {
  GateAccessRules,
  GateMailSortList,
  GateMailSortStatus,
} from "@eido/schemas"
import { propose } from "../intents"
import {
  MAIL_OPS,
  manifest,
  passkeyApprover,
  setup,
  signedAccess,
} from "../test-fixtures"
import type { Setup } from "../test-fixtures"
import { fakeMailbox } from "./fake-mailbox.test-support"
import type { FakeMailbox, FakeMessage } from "./fake-mailbox.test-support"
import { saveList } from "./lists"
import { createMailSorts } from "./run"
import type { MailSortOptions, MailSorts } from "./run"

// A gate with one or two made-up mailboxes and batches that a real passkey signed.

export const RECEIPTS: MailSortChange = {
  to: "archive",
  label: "Receipts",
  read: true,
}
export const NEWS: MailSortChange = {
  to: "folder",
  folder: "News",
  read: false,
}
export const LABEL_ONLY: MailSortChange = {
  to: "stay",
  label: "Later",
  read: false,
}

/** `size` messages: every third read, every fifth with the label already on, from seven senders. */
export function messages(size: number): Map<string, FakeMessage> {
  return new Map(
    Array.from({ length: size }, (_, index) => [
      `m${String(index)}`,
      {
        from: `sender${String(index % 7)}@example.com`,
        unread: index % 3 !== 0,
        starred: false,
        labels: new Set(index % 5 === 0 ? ["Receipts"] : []),
        place: "inbox",
      },
    ])
  )
}

/** One of those senders, as the owner's rules name them. */
export const SENDER: GateAccessRules["groups"][number] = {
  id: "sender3",
  kind: "person",
  name: "Sender 3",
  match: ["sender3@example.com"],
  about: "",
  areas: [],
}

/** The owner lets eido only look at this from now on. */
export const onlyLook = (w: World, thing: string): void =>
  signedAccess(w.db, {
    groups: [SENDER],
    lines: [{ party: "eido", thing, act: 0 }],
  })

export type World = {
  s: Setup
  db: DatabaseSync
  box: FakeMailbox
  approve: (id: string) => void
  /** The waits asked for, in ms; each one ends at once unless `waits` says otherwise. */
  waited: number[]
  now: { at: Date }
  /** A gate process: its runner over the same database and mailbox. */
  gate: (options?: Partial<MailSortOptions>) => MailSorts
}

export function world(size: number, chunk = 150): World {
  const s = setup([manifest("mail", MAIL_OPS), manifest("other", MAIL_OPS)])
  const box = fakeMailbox("mail", chunk, messages(size))
  const waited: number[] = []
  const now = { at: new Date("2026-12-01T09:00:00.000Z") }
  return {
    s,
    db: s.db,
    box,
    approve: passkeyApprover(s.db),
    waited,
    now,
    gate: (options = {}) =>
      createMailSorts({
        db: s.db,
        sorters: [box.sorter],
        now: () => now.at,
        wait: (ms) => {
          waited.push(ms)
          return new Promise((resolve) => setImmediate(resolve))
        },
        ...options,
      }),
  }
}

export type Wanted = { name: string; ids: string[]; change: MailSortChange }

export function listOf(
  box: FakeMailbox,
  groups: readonly Wanted[],
  connector = "mail"
): GateMailSortList {
  return {
    connector,
    uidValidity: null,
    groups: groups.map(({ ids }) => ({
      messages: ids.map((id) => {
        const message = box.messages.get(id)
        if (message === undefined) throw new Error(`no message ${id}`)
        return {
          id,
          from: message.from,
          ...(message.starred ? { starred: true } : {}),
        }
      }),
    })),
  }
}

/** Stores the list and proposes the batch; the owner has not signed it. */
export function proposed(
  w: World,
  groups: readonly Wanted[],
  box = w.box
): string {
  const connector = box.sorter.connector
  const saved = saveList(w.db, listOf(box, groups, connector), new Date())
  const result = propose(w.db, w.s.policy, {
    intent: {
      kind: "email.sort",
      connector,
      args: {
        listSha256: saved.listSha256,
        count: saved.count,
        groups: groups.map(({ name, ids, change }) => ({
          name,
          count: ids.length,
          change,
        })),
      },
    },
    origin: "reactive",
  })
  if (!result.ok) throw new Error(result.errors.join("; "))
  return result.intentId
}

export function approved(
  w: World,
  groups: readonly Wanted[],
  box = w.box
): string {
  const id = proposed(w, groups, box)
  w.approve(id)
  return id
}

/** The ids `m<from>` up to `m<to>`, the last left out. */
export const ids = (from: number, to: number): string[] =>
  Array.from({ length: to - from }, (_, index) => `m${String(from + index)}`)

/** Two groups over the whole mailbox but the last `keep` messages. */
export const twoGroups = (size: number, keep = 0): Wanted[] => {
  const half = Math.floor((size - keep) / 2)
  return [
    { name: "Receipts", ids: ids(0, half), change: RECEIPTS },
    { name: "News", ids: ids(half, size - keep), change: NEWS },
  ]
}

export function statusOf(sorts: MailSorts, id: string): GateMailSortStatus {
  const result = sorts.status(id)
  if (!result.ok) throw new Error(result.code)
  return result.status
}

export const intentState = (w: World, id: string): string =>
  String(
    w.db.prepare("SELECT state FROM intents WHERE id = ?").get(id)?.["state"]
  )

/** Lets everything that is not waiting for a test go as far as it can. */
export const settled = async (): Promise<void> => {
  for (let turn = 0; turn < 200; turn++)
    await new Promise((resolve) => setImmediate(resolve))
}
