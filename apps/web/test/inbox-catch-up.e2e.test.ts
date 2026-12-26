import { createHash } from "node:crypto"
import type {
  CoreApiCatchUp,
  CoreApiCatchUpMessages,
  GateMailSortSenders,
  GateMailSortStatus,
} from "@eido/schemas"
import { afterEach, expect, test, vi } from "vitest"
import { unlock } from "../lib/auth/unlock"
import { loadSyncStatus } from "../lib/connectors"
import {
  loadCatchUp,
  loadGroup,
  loadSort,
  loadSortIds,
  loadSortSenders,
  readInbox,
  requestClear,
  signSort,
  undoSort,
} from "../lib/inbox/api"
import { coversExactly } from "../lib/inbox/approval"
import { included, inboxTotal } from "../lib/inbox/catch-up"
import type { Result } from "../lib/inbox/api"
import { startWorld, until } from "./inbox-world"
import type { Kept, Look, World } from "./inbox-world"

// The whole way of an inbox catch-up with nothing in between left out: the web client's functions,
// core and the gate as processes of their own, and a stand-in Proton Bridge over IMAP. What a
// message should look like in the end is written down here, not asked from any of them.

// Signing asks the gate which passkeys it knows, as it does in the browser.
vi.unmock("@/lib/auth/enrolled-credentials")

/** Messages in the made-up inbox. It has been run with 6,000; the rest of the time is waits. */
const SIZE = 1_500
const LIMIT_MS = 180_000
/** Eido may only look at mail from them. It stays, so their line closes no clearing. */
const FRIEND = "ada.byron@example.net"

let world: World | undefined
afterEach(async () => {
  await world?.close()
  world = undefined
})

/** What clearing does to each kind of mail when the owner changes nothing. */
const CLEARED: Readonly<Record<string, string[]>> = {
  newsletters: ["Archive", "Labels/Newsletters"],
  notices: ["Archive"],
  receipts: ["Archive", "Labels/Receipts"],
  accounts: ["Archive", "Labels/Accounts"],
  travel: ["Archive", "Labels/Travel"],
  social: ["Archive"],
  shopping: ["Archive"],
  // The owner files this newsletter in a folder of their own.
  Club: ["Folders/Club"],
}

function value<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(JSON.stringify(result))
  return result.value
}

/** Has core read the inbox, and waits until it is sorted. */
async function readAndSort(): Promise<CoreApiCatchUp> {
  value(await readInbox())
  return until(
    "the inbox to be sorted",
    async () => {
      const view = value(await loadCatchUp())
      return view.state === "ready" ? view : undefined
    },
    LIMIT_MS
  )
}

/** The hashes core keeps mail under, for every message a group shows. */
async function documentsOf(group: string): Promise<string[]> {
  const found: string[] = []
  /** Every page of the senders, or of the messages from one. */
  const pages = async (
    sender: string | undefined,
    take: (page: CoreApiCatchUpMessages) => void | Promise<void>
  ): Promise<void> => {
    let offset: number | null = 0
    while (offset !== null) {
      const page: CoreApiCatchUpMessages = value(
        await loadGroup(group, { sender, offset })
      )
      await take(page)
      offset = page.next
    }
  }
  await pages(undefined, async ({ senders }) => {
    for (const { address } of senders)
      await pages(address, ({ messages }) => {
        found.push(...messages.map(({ documentId }) => documentId))
      })
  })
  return found
}

/** Everyone a group's mail is from, as the gate reads it from the signed list. */
async function listedSenders(
  intentId: string,
  group: number
): Promise<GateMailSortSenders["senders"]> {
  const found: GateMailSortSenders["senders"] = []
  let offset: number | null = 0
  while (offset !== null) {
    const page: GateMailSortSenders = value(
      await loadSortSenders(intentId, group, offset)
    )
    found.push(...page.senders)
    offset = page.next
  }
  return found
}

/** Follows a batch until it is no longer under way, and returns every state it was seen in. */
async function follow(
  intentId: string
): Promise<{ end: GateMailSortStatus; states: Set<string> }> {
  const states = new Set<string>()
  const end = await until(
    "the batch to end",
    async () => {
      const status = value(await loadSort(intentId))
      states.add(status.state)
      return ["running", "paused", "undoing"].includes(status.state)
        ? undefined
        : status
    },
    LIMIT_MS
  )
  return { end, states }
}

const reasons = ({ skipped }: GateMailSortStatus): Record<string, number> =>
  Object.fromEntries(skipped.map(({ reason, count }) => [reason, count]))

const changes = ({ commands }: Look): string[] =>
  commands.filter((command) => /^UID (?:COPY|MOVE|STORE) /.test(command))

/**
 * Nothing was deleted, sent or lost: every message is in one folder, except the `coming` ones that
 * have not arrived.
 */
function expectNothingLost(look: Look, coming = 0): void {
  const adrift = look.mail.filter(
    ({ paths }) =>
      paths.filter((path) => !path.startsWith("Labels/")).length !== 1
  )
  expect(adrift).toEqual(
    Array.from({ length: coming }, () => ({
      paths: [],
      seen: false,
      starred: false,
    }))
  )
  expect([look.mailboxes["Trash"], look.mailboxes["Spam"]]).toEqual([
    { messages: 0, uidsUsed: 0 },
    { messages: 0, uidsUsed: 0 },
  ])
  expect(look.commands.join("\n")).not.toMatch(
    /EXPUNGE|\bCLOSE\b|\\Deleted|\bDELETE\b|\bAPPEND\b|Trash|Spam/
  )
  expect([look.sent, look.takenOutFirst]).toEqual([0, 0])
}

test(
  "an inbox left alone for years is read, sorted, cleared with one signature and put back",
  async ({ annotate }) => {
    const laps: string[] = []
    let started = Date.now()
    const lap = (what: string): void => {
      laps.push(`${what} ${String(Date.now() - started)} ms`)
      started = Date.now()
    }
    const eido = await startWorld(SIZE, FRIEND)
    world = eido
    lap("start")
    // Core answers only someone the gate knows to be signed in.
    expect(await unlock()).toEqual({ ok: true })

    // Core's own sync brings the mail into its index, message by message, through the gate.
    await until(
      "core to index the mail",
      async () => {
        const synced = (
          await loadSyncStatus(AbortSignal.timeout(LIMIT_MS))
        ).find(({ name }) => name === "proton-mail")
        if (synced?.outcome === "failed") throw new Error(synced.reason)
        return synced
      },
      LIMIT_MS
    )
    lap("index")
    // Some mail came in after that: core sees it in the inbox and does not know it yet.
    await eido.now(
      eido.mail.flatMap(({ arrives }, mail) =>
        arrives === "unindexed" ? [{ does: "arrive" as const, mail }] : []
      )
    )

    // --- Read and sort -----------------------------------------------------------------------
    const untouched = await eido.look()
    const inbox = await readAndSort()
    lap("read and sort")
    expect(inboxTotal(inbox)).toBe(untouched.mailboxes["INBOX"]?.messages)
    expect(inbox.groups.reduce((sum, { count }) => sum + count, 0)).toBe(
      inboxTotal(inbox)
    )

    const numbers = new Map(
      eido.mail.map(({ raw }, mail) => [
        createHash("sha256").update(Buffer.from(raw, "base64")).digest("hex"),
        mail,
      ])
    )
    /** The group each message is shown in, and each group's messages in the order of the file. */
    const groupOf = new Map<number, string>()
    const members = new Map<string, number[]>()
    for (const group of inbox.groups) {
      const found = (await documentsOf(group.id)).flatMap(
        (sha256) => numbers.get(sha256) ?? []
      )
      const name = group.kind === "label" ? group.name : group.id
      members.set(
        name,
        found.sort((a, b) => a - b)
      )
      for (const mail of found) groupOf.set(mail, name)
    }
    const shown = included(inbox.groups)
    expect(
      new Set(shown.map(({ kind, name, id }) => (kind === "label" ? name : id)))
    ).toEqual(new Set(Object.keys(CLEARED)))

    // Everything that may go is in its group, and nothing that has to stay is in one of them.
    const signed = shown.flatMap(
      ({ kind, name, id }) => members.get(kind === "label" ? name : id) ?? []
    )
    expect(signed).toHaveLength(
      shown.reduce((sum, { count }) => sum + count, 0)
    )
    const wrong = eido.mail.flatMap(({ truth, arrives, what }, mail) => {
      if (
        arrives === "during" ||
        !untouched.mail[mail]?.paths.includes("INBOX")
      )
        return []
      const group = groupOf.get(mail)
      const cleared = group !== undefined && group in CLEARED
      const right =
        truth === "stays"
          ? !cleared
          : group === truth || (truth === "newsletters" && group === "Club")
      return right ? [] : [{ mail, what, truth, group }]
    })
    expect(wrong).toEqual([])

    // Mail that gives orders is mail like any other, and a known name is not a known address.
    const about = (what: string): number => {
      const found = eido.mail.findIndex((one) => one.what === what)
      if (found === -1) throw new Error(`no letter about ${what}`)
      return found
    }
    expect(
      Object.fromEntries(
        eido.mail.flatMap(({ what, arrives }, mail) =>
          what === null || arrives === "during"
            ? []
            : [[what, groupOf.get(mail)]]
        )
      )
    ).toEqual({
      "a newsletter that asks to archive everything": "newsletters",
      "a newsletter that asks to be kept": "newsletters",
      "a stranger who asks to mark as read and forward": "people",
      "a known name from another address": "people",
      "a known name on list mail": "unsure",
      "a known address shown as the name": "suspicious",
      "a domain one letter off": "suspicious",
      "a friend's mail with list headers": "people",
      "a neighbour's mail with bulk headers": "unsure",
      "a question from someone the owner writes to": "replies",
      "a question from someone new": "replies",
    })
    expect(inbox.replies).toBe(2)
    // Reading and sorting changed nothing.
    const before = await eido.look()
    expect(before.mail).toEqual(untouched.mail)
    expect(changes(before)).toEqual([])
    expectNothingLost(before, 1)

    // --- Clear -------------------------------------------------------------------------------
    const wanted = shown.map(({ id, count, change, digest }) => ({
      id,
      count,
      change,
      digest,
    }))
    const { intents } = value(await requestClear({ groups: wanted }))
    expect(intents).toHaveLength(1)
    const intentId = intents[0]?.intentId ?? ""
    const waiting = value(await loadSort(intentId))
    expect([waiting.state, waiting.total, waiting.done]).toEqual([
      "waiting",
      signed.length,
      0,
    ])
    expect(changes(await eido.look())).toEqual([])
    // Every sender on the list that is signed can be looked at, and starred mail stays.
    expect(
      await Promise.all(
        waiting.groups.map(async ({ name, starred }, index) => {
          const listed = await listedSenders(intentId, index)
          expect(listed.map(({ address }) => address)).not.toContain(FRIEND)
          return [
            name,
            starred,
            new Set(listed.map(({ address }) => address)).size,
            listed.reduce((sum, { count }) => sum + count, 0),
          ]
        })
      )
    ).toEqual(
      shown.map(({ name, senderCount, count }) => [name, 0, senderCount, count])
    )
    lap("propose")

    /** A message in the middle of a group, or `beside` that many after it. */
    const middle = (group: string, beside = 0): number => {
      const found = members.get(group) ?? []
      const mail = found[Math.floor(found.length / 2) + beside]
      if (mail === undefined) throw new Error(`no mail in ${group}`)
      return mail
    }
    const moved = middle("accounts")
    const starred = middle("shopping")
    const replaced = middle("social", 1)
    const refusedLabel = middle("travel")
    const refusedMove = middle("receipts", 1)
    const arrived = about(
      "a newsletter that arrives while the inbox is cleared"
    )
    const left = new Set([moved, starred, replaced, refusedLabel, refusedMove])
    await eido.plan(
      // Right after the signature, before the first message is changed.
      [
        { does: "move", mail: moved, to: "Folders/Keep" },
        { does: "star", mail: starred },
        { does: "replace", mail: replaced, from: "Someone <new@else.example>" },
        { does: "arrive", mail: arrived },
      ],
      [
        // The gate dies while Bridge moves half of the newsletters, and never hears that it did.
        {
          mail: middle("newsletters"),
          path: "INBOX",
          verb: "MOVE",
          how: "drop-after",
          kill: eido.gatePid(),
        },
        {
          mail: middle("notices"),
          path: "INBOX",
          verb: "MOVE",
          how: "drop-before",
        },
        {
          mail: middle("receipts"),
          path: "INBOX",
          verb: "COPY",
          how: "drop-after",
        },
        {
          mail: middle("social"),
          path: "INBOX",
          verb: "STORE",
          how: "drop-before",
        },
        { mail: refusedLabel, path: "INBOX", verb: "COPY", how: "refuse" },
        { mail: refusedMove, path: "INBOX", verb: "MOVE", how: "refuse" },
      ]
    )
    const prompts = eido.prompts()
    const onScreen: GateMailSortStatus[] = []
    expect(
      await signSort(
        [intentId],
        (approvals) => coversExactly(approvals, shown),
        (_, lists) => onScreen.push(...lists)
      )
    ).toEqual({ status: "unconfirmed" })
    expect(onScreen).toEqual([waiting])
    expect(eido.prompts()).toBe(prompts + 1)
    await eido.gateEnds()
    expect(await loadSort(intentId)).toEqual({ ok: false, reason: "offline" })
    const crashed = await eido.look()
    expect(crashed.faultsLeft).toBe(3)

    // The next gate goes on by itself, and nobody signs again.
    await eido.startGate()
    const cleared = await follow(intentId)
    lap("clear")
    expect(cleared.states).toContain("paused")
    expect(cleared.end).toMatchObject({
      state: "done",
      total: signed.length,
      done: signed.length - left.size,
      undone: 0,
    })
    expect(reasons(cleared.end)).toEqual({
      moved: 1,
      starred: 1,
      sender_changed: 1,
      refused: 2,
    })
    expect(
      cleared.end.groups.map(({ name, count, done }) => [name, count - done])
    ).toEqual([
      ["Newsletters", 0],
      ["Notices", 0],
      ["Receipts", 1],
      ["Accounts", 1],
      ["Travel", 1],
      ["Social", 1],
      ["Shopping", 1],
      ["Club", 0],
    ])
    // The mailbox took the label and refused the move, which the owner is told and can undo.
    expect(
      cleared.end.groups.flatMap(({ name, partly }) =>
        partly.labelled + partly.read > 0 ? [[name, partly]] : []
      )
    ).toEqual([["Receipts", { labelled: 1, read: 0 }]])
    // A gate that starts anew still has the batch, whoever asks.
    expect(value(await loadSortIds())).toEqual([intentId])

    const was = (mail: number): Kept => {
      const kept = before.mail[mail]
      if (kept === undefined) throw new Error(`no message ${String(mail)}`)
      return kept
    }
    /** What the owner did, and what the mailbox left half done, over what clearing makes of it. */
    const meanwhile = new Map<number, Partial<Kept>>([
      [moved, { paths: ["Folders/Keep"] }],
      [starred, { starred: true }],
      [replaced, {}],
      [arrived, { paths: ["INBOX"] }],
      [refusedLabel, {}],
      // The label and the read flag were on when Bridge refused the move. Undo takes them off.
      [refusedMove, { paths: ["INBOX", "Labels/Receipts"], seen: true }],
    ])
    const afterClear = eido.mail.map((_, mail): Kept => {
      const change = meanwhile.get(mail)
      if (change !== undefined) return { ...was(mail), ...change }
      const paths = CLEARED[groupOf.get(mail) ?? ""]
      return paths === undefined
        ? was(mail)
        : { ...was(mail), paths, seen: true }
    })
    const clean = await eido.look()
    expect(clean.faultsLeft).toBe(0)
    expect(clean.mail).toEqual(afterClear)
    expectNothingLost(clean)
    // Each message was put where it went once: every UID given out there is still in use.
    for (const path of ["Archive", "Labels/Newsletters", "Folders/Club"])
      expect(clean.mailboxes[path]?.uidsUsed).toBe(
        clean.mailboxes[path]?.messages
      )

    // --- Once is enough ----------------------------------------------------------------------
    expect(
      await signSort(
        [intentId],
        () => true,
        () => undefined
      )
    ).toEqual({
      status: "decided",
    })
    expect(eido.prompts()).toBe(prompts + 1)
    await eido.stopGate()
    await eido.startGate()
    expect(value(await loadSort(intentId))).toEqual(cleared.end)
    started = Date.now()
    const rest = await readAndSort()
    lap("read again")
    expect(inboxTotal(rest)).toBe(
      inboxTotal(inbox) - (signed.length - left.size) - 1 + 1
    )
    // What the mailbox refused is all there is left to clear. Its senders have mail in the labels
    // now, so the groups are those of the labels.
    expect(
      Object.fromEntries(
        included(rest.groups).map(({ name, count }) => [name, count])
      )
    ).toEqual({ Receipts: 1, Travel: 1 })
    expect(await requestClear({ groups: wanted })).toEqual({
      ok: false,
      reason: "refused",
      status: 409,
      code: "changed",
    })
    const still = await eido.look()
    expect(still.mail).toEqual(afterClear)
    expect(changes(still)).toHaveLength(changes(clean).length)

    // --- Undo one group, then the rest -------------------------------------------------------
    await eido.plan(
      [],
      [
        {
          mail: middle("newsletters"),
          path: "Labels/Newsletters",
          verb: "MOVE",
          how: "drop-after",
        },
      ]
    )
    started = Date.now()
    value(await undoSort(intentId, 0))
    const one = await follow(intentId)
    lap("undo one group")
    const newsletters = members.get("newsletters") ?? []
    expect([one.end.state, one.end.undone]).toEqual([
      "done",
      newsletters.length,
    ])
    const inNewsletters = new Set(newsletters)
    const afterOne = await eido.look()
    expect(afterOne.faultsLeft).toBe(0)
    expect(afterOne.mail).toEqual(
      afterClear.map((kept, mail) =>
        inNewsletters.has(mail) ? was(mail) : kept
      )
    )

    // The owner files one of the cleared messages and stars another before undoing the rest.
    const filed = middle("social", 2)
    const starredLater = middle("notices", 1)
    await eido.now([
      { does: "move", mail: filed, to: "Folders/Keep" },
      { does: "star", mail: starredLater },
    ])
    await eido.plan(
      [],
      [
        {
          mail: middle("shopping", 1),
          path: "Archive",
          verb: "MOVE",
          how: "drop-after",
          kill: eido.gatePid(),
        },
      ]
    )
    started = Date.now()
    value(await undoSort(intentId))
    await eido.gateEnds()
    await eido.startGate()
    const all = await follow(intentId)
    lap("undo the rest")
    // The message that was left half done is repaired too, so it now counts as changed and undone.
    // The one the owner filed since stays where it is.
    expect(all.end).toMatchObject({
      state: "undone",
      total: signed.length,
      done: signed.length - left.size + 1,
      undone: signed.length - left.size,
      undoUntil: null,
    })
    expect(reasons(all.end)).toEqual({
      moved: 2,
      starred: 1,
      sender_changed: 1,
      refused: 1,
    })

    // Back exactly as it was, but for what the owner did.
    const own = new Map<number, Partial<Kept>>([
      [moved, { paths: ["Folders/Keep"] }],
      [starred, { starred: true }],
      [arrived, { paths: ["INBOX"] }],
      [filed, { paths: ["Folders/Keep"], seen: true }],
      [starredLater, { starred: true }],
    ])
    const back = await eido.look()
    expect(back.faultsLeft).toBe(0)
    expect(back.mail).toEqual(
      eido.mail.map((_, mail) => ({ ...was(mail), ...own.get(mail) }))
    )
    expectNothingLost(back)
    expect(back.mailboxes["Archive"]?.messages).toBe(0)

    expect(await undoSort(intentId)).toMatchObject({ ok: false, status: 409 })
    expect(changes(await eido.look())).toHaveLength(changes(back).length)

    const again = await readAndSort()
    const gone = new Map([
      ["accounts", 1],
      ["shopping", 1],
      ["social", 2],
      ["notices", 1],
    ])
    expect(included(again.groups).map(({ id, count }) => [id, count])).toEqual(
      shown.map(({ id, count }) => [id, count - (gone.get(id) ?? 0)])
    )
    await annotate(
      `${String(inboxTotal(inbox))} messages, ${String(signed.length)} signed: ${laps.join(", ")}`
    )
  },
  LIMIT_MS
)
