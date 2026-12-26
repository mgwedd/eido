import type { DatabaseSync } from "node:sqlite"
import { FEATURES, wordsOf } from "@eido/schemas"
import { afterEach, describe, expect, it } from "vitest"
import { PROTON_CONNECTOR } from "../bridge/config"
import { GMAIL_CONNECTOR } from "../gmail-writers"
import { MAIL_OPS, manifest, setup } from "../test-fixtures"
import type { Setup } from "../test-fixtures"
import { inboxFacts } from "./inbox"

let open: Setup | undefined
afterEach(() => {
  open?.cleanup()
  open = undefined
})

/** What a mailbox could do before eido cleared inboxes. */
const BEFORE = MAIL_OPS.filter(({ intentKind }) => intentKind !== "email.sort")

function gate(connectors: Parameters<typeof setup>[0]): DatabaseSync {
  open = setup(connectors)
  return open.db
}

const read = (db: DatabaseSync, gmailWrites = true) =>
  inboxFacts(db, gmailWrites).map((fact) => {
    expect(wordsOf(FEATURES, fact)).toBeDefined()
    const { check, code, detail } = fact
    return `${check} ${code}${detail === undefined ? "" : `: ${detail}`}`
  })

describe("whether eido may clear the inbox", () => {
  it.each([
    ["no mailbox", [], "off"],
    ["a mailbox that may be cleared", [[GMAIL_CONNECTOR, MAIL_OPS]], "on"],
    [
      "an older setup of one of two mailboxes",
      [
        [GMAIL_CONNECTOR, MAIL_OPS],
        [PROTON_CONNECTOR, BEFORE],
      ],
      "needs-setup: Proton Mail",
    ],
    [
      "two older setups",
      [
        [GMAIL_CONNECTOR, BEFORE],
        [PROTON_CONNECTOR, BEFORE],
      ],
      "needs-setup: Proton Mail and Gmail",
    ],
  ] as const)("answers for %s", (_what, connectors, answer) => {
    const db = gate(connectors.map(([name, ops]) => manifest(name, ops)))
    expect(read(db)[0]).toBe(`inbox.mailbox ${answer}`)
  })

  it("leaves out a mailbox that is off, and a Gmail nobody signed in to for writing", () => {
    const db = gate([
      manifest(GMAIL_CONNECTOR, MAIL_OPS),
      manifest(PROTON_CONNECTOR, BEFORE),
    ])
    expect(read(db, false)[0]).toBe("inbox.mailbox needs-setup: Proton Mail")
    db.prepare("UPDATE connectors SET enabled = 0 WHERE name = ?").run(
      PROTON_CONNECTOR
    )
    expect(read(db, false)[0]).toBe("inbox.mailbox off")
    expect(read(db)[0]).toBe("inbox.mailbox on")
  })
})

describe("a clearing that is under way", () => {
  const batch = (
    db: DatabaseSync,
    id: string,
    connector: string,
    phase: string,
    paused: 0 | 1
  ) => {
    db.prepare(
      `INSERT INTO intents (id, kind, payload_json, payload_hash, tier, state, origin, created_at)
       VALUES (?, 'email.sort', ?, 'h', 'approval', 'approved', 'reactive', '2026-12-24T09:00:00.000Z')`
    ).run(id, connector === "" ? "altered" : JSON.stringify({ connector }))
    db.prepare(
      "INSERT INTO mail_sort_runs (intent_id, phase, runner, paused, started_at) VALUES (?, ?, 'r', ?, '2026-12-24T09:00:00.000Z')"
    ).run(id, phase, paused)
  }

  it("is told from one that ended, and names the mailbox it waits for", () => {
    const db = gate([])
    batch(db, "a", GMAIL_CONNECTOR, "ended", 1)
    expect(read(db)[1]).toBe("inbox.batch none")
    batch(db, "b", GMAIL_CONNECTOR, "run", 0)
    expect(read(db)[1]).toBe("inbox.batch running")
    batch(db, "c", PROTON_CONNECTOR, "undo", 1)
    expect(read(db)[1]).toBe("inbox.batch paused: Proton Mail")
    batch(db, "d", GMAIL_CONNECTOR, "run", 1)
    expect(read(db)[1]).toBe("inbox.batch paused: Proton Mail and Gmail")
  })

  it("says nothing it cannot read of a batch whose record was altered", () => {
    const db = gate([])
    batch(db, "a", "", "run", 1)
    expect(read(db)[1]).toBe("inbox.batch paused: your mail")
  })
})
