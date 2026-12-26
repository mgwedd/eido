// Synthetic fixtures for clearing an inbox. Imported by tests only.
import { createHash } from "node:crypto"
import type {
  CoreApiCatchUp,
  CoreApiCatchUpExample,
  CoreApiCatchUpGroup,
  CoreApiCatchUpSender,
  EmailSortIntent,
  GateMailSortStatus,
  MailSortChange,
} from "@eido/schemas"

export const sender = (
  address: string,
  count: number,
  more: Partial<CoreApiCatchUpSender> = {}
): CoreApiCatchUpSender => ({
  address,
  name: null,
  count,
  group: "newsletters",
  why: "list",
  ...more,
})

/** Made-up senders `from` up to `to`, for a page of a long list. */
export const senders = (from: number, to: number): CoreApiCatchUpSender[] =>
  Array.from({ length: to - from }, (_, index) =>
    sender(`s${String(from + index)}@list.example.org`, 1)
  )

export const example = (
  documentId: string,
  from: string,
  subject: string | null,
  date: string | null = "2026-10-12T08:00:00.000Z"
): CoreApiCatchUpExample => ({ documentId, from, subject, date })

/** Stands for which messages a group holds: another `state`, other messages. */
export const digestOf = (group: string, state = 0): string =>
  createHash("sha256")
    .update(`${group} ${String(state)}`)
    .digest("hex")

export const group = (
  id: string,
  more: Partial<CoreApiCatchUpGroup> = {}
): CoreApiCatchUpGroup => ({
  id,
  name: id.charAt(0).toUpperCase() + id.slice(1),
  kind: "newsletters",
  count: 10,
  unread: null,
  on: true,
  change: { to: "archive", read: true },
  guessed: 0,
  senders: [],
  senderCount: 0,
  examples: [],
  digest: digestOf(id),
  ...more,
})

export const newsletters = group("newsletters", {
  count: 2_900,
  change: { to: "archive", label: "Newsletters", read: true },
  guessed: 41,
  senderCount: 312,
  senders: [
    sender("weekly@trailnews.example.com", 480, { name: "Trail News" }),
    sender("digest@bakery.example.org", 212, {
      name: "The Bakery Digest",
      why: "model",
    }),
    sender("list@orchard.example.org", 96),
  ],
  examples: [
    example("n1", "weekly@trailnews.example.com", "Snow on the north side"),
    example("n2", "digest@bakery.example.org", "Rye, again"),
    example("n3", "list@orchard.example.org", null, null),
  ],
})

export const receipts = group("receipts", {
  kind: "receipts",
  count: 1_912,
  change: { to: "archive", label: "Receipts", read: true },
  senderCount: 1,
  senders: [
    sender("orders@hardware.example.com", 1_912, {
      name: "Hardware Store",
      group: "receipts",
      why: "service",
    }),
  ],
})

export const people = group("people", {
  kind: "people",
  count: 402,
  on: false,
  change: { to: "stay", read: false },
  senderCount: 1,
  senders: [
    sender("robin@orchard.example.org", 402, {
      name: "Robin Example",
      group: "people",
      why: "wrote_to",
    }),
  ],
})

export const suspicious = group("suspicious", {
  kind: "suspicious",
  count: 210,
  on: false,
  change: { to: "stay", read: false },
  senderCount: 1,
  senders: [
    sender("prize@win.example.invalid", 210, {
      group: "suspicious",
      why: "suspicious",
    }),
  ],
})

/** 5,424 emails: 4,812 that Clear covers and 612 that stay. */
export const sortedInbox: CoreApiCatchUp = {
  state: "ready",
  progress: null,
  readAt: "2026-10-18T10:12:00.000Z",
  accounts: [
    {
      id: "owner@proton.example.invalid",
      source: "proton",
      inbox: 5_424,
      unread: 1_020,
      problem: null,
    },
  ],
  replies: 7,
  groups: [newsletters, receipts, people, suspicious],
  labels: ["Newsletters", "Receipts", "Travel"],
}

export const inbox = (more: Partial<CoreApiCatchUp> = {}): CoreApiCatchUp => ({
  ...sortedInbox,
  ...more,
})

export const twoAccounts: CoreApiCatchUp["accounts"] = [
  {
    id: "owner@proton.example.invalid",
    source: "proton",
    inbox: 3_424,
    unread: null,
    problem: null,
  },
  {
    id: "owner@gmail.example.invalid",
    source: "gmail",
    inbox: 2_000,
    unread: null,
    problem: null,
  },
]

type Part = { name: string; count: number; change: MailSortChange }

export const bothGroups: Part[] = [newsletters, receipts].map(
  ({ name, count, change }) => ({ name, count, change })
)

export const sortPayload = (
  groups: readonly Part[],
  connector = "proton-mail",
  count = groups.reduce((sum, part) => sum + part.count, 0)
): string =>
  JSON.stringify({
    kind: "email.sort",
    connector,
    args: { listSha256: "c".repeat(64), count, groups: [...groups] },
  } satisfies EmailSortIntent)

export function sortStatus(
  intentId: string,
  more: Partial<GateMailSortStatus> = {},
  groups: readonly Part[] = bothGroups
): GateMailSortStatus {
  const total = groups.reduce((sum, part) => sum + part.count, 0)
  const finished = more.state === "done" || more.state === "undone"
  return {
    intentId,
    connector: "proton-mail",
    state: "waiting",
    total,
    done: finished ? total : 0,
    undone: 0,
    skipped: [],
    endedBy: null,
    groups: groups.map((part, index) => ({
      ...part,
      done: finished ? part.count : 0,
      undone: 0,
      partly: { labelled: 0, read: 0 },
      senders:
        index === 0
          ? [
              { address: "weekly@trailnews.example.com", count: 480 },
              { address: "", count: 3 },
            ]
          : [{ address: "orders@hardware.example.com", count: 1_912 }],
      senderCount: index === 0 ? 312 : 1,
      starred: index === 0 ? 2 : 0,
    })),
    undoUntil: finished ? "2026-11-17T12:00:00.000Z" : null,
    ...more,
  }
}

/** The mailbox took label and read mark and refused every move: 6 of 9 got a part of the change. */
export const noneMoved = (intentId: string): GateMailSortStatus => {
  const parts: Part[] = [
    {
      name: "Receipts",
      count: 9,
      change: { to: "archive", label: "Receipts", read: true },
    },
  ]
  const status = sortStatus(intentId, { state: "done", done: 0 }, parts)
  return {
    ...status,
    groups: status.groups.map((part) => ({
      ...part,
      done: 0,
      partly: { labelled: 6, read: 0 },
    })),
    skipped: [{ reason: "refused", count: 9 }],
  }
}

/** A finished batch: 4,800 cleared, 12 left alone. */
export const finished = (intentId: string): GateMailSortStatus => ({
  ...sortStatus(intentId, { state: "done" }),
  done: 4_800,
  groups: sortStatus(intentId, { state: "done" }).groups.map((part, index) =>
    index === 0 ? { ...part, done: 2_888 } : part
  ),
  skipped: [
    { reason: "gone", count: 8 },
    { reason: "starred", count: 4 },
  ],
})
