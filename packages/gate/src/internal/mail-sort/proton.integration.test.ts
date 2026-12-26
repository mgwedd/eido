import { afterEach, describe, expect, it } from "vitest"
import { REVIEWED_MANIFESTS, validateConnectorManifest } from "@eido/schemas"
import type { MailSortChange } from "@eido/schemas"
import { BRIDGE_PASSWORD_KEY } from "../bridge/bridge"
import { rawMessage, startFakeBridge } from "../bridge/fake-bridge"
import type { FakeBridge, FakeMailbox, Mishap } from "../bridge/fake-bridge"
import { createProtonSorter } from "../bridge/sorter"
import { propose } from "../intents"
import { passkeyApprover, setup } from "../test-fixtures"
import type { Setup } from "../test-fixtures"
import { InMemoryVault } from "../vault/vault"
import { saveList } from "./lists"
import { createMailSorts } from "./run"

// The runner and the Proton sorter together, against a Bridge that keeps breaking off.

let s: Setup | undefined
let fake: FakeBridge | undefined
afterEach(async () => {
  s?.cleanup()
  await fake?.close()
  s = undefined
  fake = undefined
})

const box = (uidValidity: number, listFlags?: string[]): FakeMailbox => ({
  uidValidity,
  uidNext: 1,
  messages: [],
  ...(listFlags === undefined ? {} : { listFlags }),
})

const GROUPS: { name: string; change: MailSortChange }[] = [
  {
    name: "Receipts",
    change: { to: "archive", label: "Receipts", read: true },
  },
  { name: "Trips", change: { to: "folder", folder: "Trips", read: false } },
  { name: "Later", change: { to: "stay", label: "Later", read: true } },
]

describe("an approved batch in Proton Mail", () => {
  it("is cleared and put back exactly, whatever breaks on the way", async () => {
    const size = 900
    const from = "news@shop.example.com"
    const inbox = box(1)
    const raws = Array.from({ length: size }, (_, n) =>
      rawMessage({
        protonId: `Id-${n}==`,
        messageId: `<${n}@shop.example.com>`,
        from: `Shop <${from}>`,
        subject: "Lorem",
        body: "Ipsum",
      })
    )
    raws.forEach((raw, n) =>
      inbox.messages.push({
        uid: n + 1,
        raw,
        flags: n % 3 === 0 ? ["\\Seen"] : [],
      })
    )
    inbox.uidNext = size + 1
    let commands = 0
    let breaking = true
    const mishap = (): Mishap | undefined => {
      commands += 1
      if (!breaking) return undefined
      if (commands % 41 === 0) return "drop-after"
      return commands % 67 === 0 ? "drop-before" : undefined
    }
    fake = await startFakeBridge({
      username: "owner@example.com",
      password: "synthetic",
      mishap,
      mailboxes: {
        INBOX: inbox,
        Archive: box(2, ["\\Archive"]),
        Labels: box(3, ["\\Noselect"]),
        Folders: box(4, ["\\Noselect"]),
      },
    })
    const bridge = fake
    const vault = new InMemoryVault()
    await vault.set(BRIDGE_PASSWORD_KEY, "synthetic")
    const pinned = validateConnectorManifest(
      structuredClone(REVIEWED_MANIFESTS["proton-mail"])
    )
    if (!pinned.ok) throw new Error(pinned.errors.join("; "))
    s = setup([pinned.value])
    const { db, policy } = s
    let waits = 0
    const gate = () =>
      createMailSorts({
        db,
        sorters: [
          createProtonSorter({
            config: {
              host: "127.0.0.1",
              imapPort: bridge.imapPort,
              smtpPort: bridge.smtpPort,
              username: "owner@example.com",
              tls: "none",
              certificatePem: undefined,
              certificateSha256: undefined,
              searchFolders: ["INBOX"],
            },
            vault,
          }),
        ],
        wait: () => {
          waits += 1
          // Bridge hears from Proton while the runner waits.
          bridge.news()
          return Promise.resolve()
        },
      })
    const each = size / GROUPS.length
    const saved = saveList(
      db,
      {
        connector: "proton-mail",
        uidValidity: "1",
        groups: GROUPS.map((_, g) => ({
          messages: Array.from({ length: each }, (__, n) => ({
            id: `Id-${g * each + n}==`,
            from,
            uid: g * each + n + 1,
          })),
        })),
      },
      new Date()
    )
    const result = propose(db, policy, {
      intent: {
        kind: "email.sort",
        connector: "proton-mail",
        args: {
          listSha256: saved.listSha256,
          count: size,
          groups: GROUPS.map((group) => ({ ...group, count: each })),
        },
      },
      origin: "reactive",
    })
    if (!result.ok) throw new Error(result.errors.join("; "))
    passkeyApprover(db)(result.intentId)

    const places = () => {
      const seen = new Map(
        [...bridge.mailboxes.values()].flatMap(({ messages }) =>
          messages.map(({ raw, flags }) => [raw, flags.includes("\\Seen")])
        )
      )
      return raws.map((raw) =>
        [...(bridge.proton.get(raw) ?? ["INBOX"])]
          .sort()
          .concat(seen.get(raw) === true ? "read" : "unread")
          .join(" ")
      )
    }
    const before = places()
    const first = gate()
    expect(await first.execute(result.intentId)).toMatchObject({
      ok: true,
      result: { done: size },
    })
    await first.close()
    expect(waits).toBeGreaterThan(5)
    expect(new Set(places().slice(0, each))).toEqual(
      new Set(["Archive Labels/Receipts read"])
    )
    expect(new Set(places().slice(each, 2 * each))).toEqual(
      new Set(["Folders/Trips read", "Folders/Trips unread"])
    )
    expect(new Set(places().slice(2 * each))).toEqual(
      new Set(["INBOX Labels/Later read"])
    )

    const second = gate()
    const undo = second.undo(result.intentId)
    if (!undo.ok) throw new Error(undo.code)
    expect(await undo.done).toMatchObject({
      ok: true,
      result: { undone: size },
    })
    await second.close()
    breaking = false
    expect(places()).toEqual(before)
    expect(bridge.takenOutFirst).toEqual([])
    expect(bridge.imapCommands.join("\n")).not.toMatch(
      /EXPUNGE|\bCLOSE\b|\\Deleted|\bDELETE\b/
    )
  }, 120_000)
})
