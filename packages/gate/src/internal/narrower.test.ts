import type {
  GateFileRoots,
  GateMessagesAllowlist,
  GatePassSettings,
  GateSettingsTools,
} from "@eido/schemas"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { guardedGate } from "./access/guarded.test-support"
import type { GuardedGate } from "./access/guarded.test-support"
import { ControlStateError, controlTransaction } from "./control-checkpoint"
import { approvedFileRoots, fileRoots } from "./files/file-roots"
import { messagesAllowlist } from "./messages/allowlist"
import { storeNarrowing } from "./narrowing"
import { auditRows, WEBAUTHN } from "./test-fixtures"
import { OpensAccess, OwnerTableUnverified } from "./owner-table"
import type { OwnerTable } from "./owner-table"
import { passSettings } from "./pass/settings"
import { driveSettings } from "./proton-drive/settings"
import { settingsTools } from "./settings-tools"

// Taking something away from a signed setting needs no passkey, and adding or changing anything
// does. Each setting says itself what "less" is, so each is tried on both sides of the line.

let gate: GuardedGate
beforeEach(() => {
  gate = guardedGate()
})
afterEach(() => {
  gate.cleanup()
})

/** Signs `before`, then closes it to `after` without a signature. */
function closes<T>(table: OwnerTable<T>, before: T, after: T): void {
  gate.set(table, before)
  // Another screen waits for the passkey meanwhile, to sign what is being closed.
  const waiting = gate.sign(table.prepare(gate.db, before))
  table.narrow(gate.db, after)
  expect(table.approved(gate.db)).toEqual(after)
  expect(() =>
    table.set(gate.db, before, { config: WEBAUTHN, request: waiting })
  ).toThrow("control approval refused")
  expect(table.approved(gate.db)).toEqual(after)
  gate.stop()
  gate.start()
  expect(table.approved(gate.db)).toEqual(after)
  // What was given up needs the passkey again.
  expect(() => table.narrow(gate.db, before)).toThrow(OpensAccess)
}

function refuses<T>(table: OwnerTable<T>, before: T, after: T): void {
  gate.set(table, before)
  const logged = auditRows(gate.db).length
  expect(() => table.narrow(gate.db, after)).toThrow(OpensAccess)
  expect(table.approved(gate.db)).toEqual(before)
  // The attempt is on record, once, and nothing else is.
  expect(
    auditRows(gate.db)
      .slice(logged)
      .map(({ action }) => action)
  ).toEqual(["access.open_refused"])
}

const root = (
  id: string,
  ino = id.length.toString(16),
  path = `/srv/${id}`
) => ({
  id,
  root: { path, dev: "1", ino, trashDir: ".trash" },
})
const roots = (...list: ReturnType<typeof root>[]): GateFileRoots => ({
  roots: list,
})

describe("allowed folders", () => {
  const both = roots(root("notes"), root("scans", "a"))

  it("lose one without a passkey", () => {
    closes<GateFileRoots | undefined>(fileRoots, both, roots(root("notes")))
    expect(approvedFileRoots(gate.db)?.roots.map(({ id }) => id)).toEqual([
      "notes",
    ])
  })

  it.each([
    ["a new folder", roots(root("notes"), root("taxes", "b"))],
    ["another path under a known id", roots(root("notes", "5", "/srv"))],
    ["another directory at a known path", roots(root("notes", "ff"))],
  ])("refuse %s", (_, after) => {
    refuses<GateFileRoots | undefined>(fileRoots, both, after)
  })
})

describe("Messages conversations", () => {
  const both = { conversations: ["chat-a", "chat-b"] }

  it("lose one without a passkey", () => {
    closes(messagesAllowlist, both, { conversations: ["chat-b"] })
  })

  it("refuse a new one, even in place of another", () => {
    refuses(messagesAllowlist, both, { conversations: ["chat-c"] })
  })
})

describe("Proton Drive folders", () => {
  const folder = (id: string, token = `TOKEN${id}`) => ({ id, name: id, token })
  const both = { folders: [folder("one"), folder("two")] }

  it("lose one without a passkey", () => {
    closes(driveSettings, both, { folders: [folder("two")] })
  })

  it("refuse another link under a known folder", () => {
    refuses(driveSettings, both, { folders: [folder("two", "TOKENother")] })
  })
})

describe("Proton Pass", () => {
  const key = (vendor: "openai" | "gemini", itemId = "item") => ({
    vendor,
    shareId: "share",
    itemId,
    field: "api key",
    title: "A key",
  })
  const before: GatePassSettings = {
    token: "set",
    tokenExpiresOn: "2027-01-31",
    keys: [key("openai"), key("gemini")],
  }

  it.each<[string, GatePassSettings]>([
    ["a key", { ...before, token: "keep", keys: [key("gemini")] }],
    ["the token and every key", { token: "remove", keys: [] }],
  ])("loses %s without a passkey", (_, after) => {
    closes(passSettings, before, after)
  })

  it.each<[string, GatePassSettings]>([
    [
      "another item for a known vendor",
      { ...before, token: "keep", keys: [key("openai", "other")] },
    ],
    ["a new token", { ...before, keys: [] }],
    [
      "a later expiry",
      { token: "keep", tokenExpiresOn: "2028-01-31", keys: [] },
    ],
  ])("refuses %s", (_, after) => {
    refuses(passSettings, before, after)
  })
})

describe("the limits on what Ask may do in Settings", () => {
  const limit = (
    name: string,
    enabled: boolean,
    approval: "none" | "step-up" | "signed"
  ) => ({ name, enabled, approval })
  const table = (...tools: ReturnType<typeof limit>[]): GateSettingsTools => ({
    tools,
  })
  const before = table(
    limit("docs", true, "step-up"),
    limit("mail", false, "none")
  )

  it.each([
    ["off", limit("docs", false, "none")],
    ["to a stricter approval", limit("docs", true, "signed")],
  ])("turn a tool %s without a passkey", (_, docs) => {
    closes(settingsTools, before, table(docs, limit("mail", false, "none")))
  })

  it("turn off a tool that had its default", () => {
    closes(
      settingsTools,
      before,
      table(...before.tools, limit("calendar", false, "none"))
    )
  })

  it.each([
    [
      "a looser approval",
      table(limit("docs", true, "none"), limit("mail", false, "none")),
    ],
    [
      "a tool turned on",
      table(limit("docs", true, "step-up"), limit("mail", true, "signed")),
    ],
    [
      "a tool left out, whose default may allow more",
      table(limit("docs", true, "step-up")),
    ],
    [
      "a new limit on a tool that stays on, whose default may be stricter",
      table(...before.tools, limit("calendar", true, "signed")),
    ],
  ])("refuse %s", (_, after) => {
    refuses(settingsTools, before, after)
  })
})

describe("invariant: what the owner closed on a setting stays closed", () => {
  it("cannot be opened again by a signature that was prepared before", () => {
    const both: GateMessagesAllowlist = { conversations: ["chat-a", "chat-b"] }
    gate.set(messagesAllowlist, both)
    const prepared = messagesAllowlist.prepare(gate.db, both)
    messagesAllowlist.narrow(gate.db, { conversations: ["chat-a"] })
    expect(() =>
      messagesAllowlist.set(gate.db, both, {
        config: WEBAUTHN,
        request: gate.sign(prepared),
      })
    ).toThrow("control approval refused")
    expect(messagesAllowlist.approved(gate.db)).toEqual({
      conversations: ["chat-a"],
    })
    expect(gate.denied()).toBeUndefined()
  })

  it("is not used once the row is not the one the gate wrote", () => {
    gate.set(messagesAllowlist, { conversations: ["chat-a", "chat-b"] })
    messagesAllowlist.narrow(gate.db, { conversations: [] })
    gate.db.exec("DELETE FROM control_narrowed")
    expect(() => messagesAllowlist.approved(gate.db)).toThrow(ControlStateError)
    gate.stop()
    gate.start()
    expect(gate.denied()).toBe("control_state_mismatch")
  })

  it("ends with the owner's next signature on that setting, and only that one", () => {
    gate.set(messagesAllowlist, { conversations: ["chat-a", "chat-b"] })
    gate.set(driveSettings, {
      folders: [{ id: "one", name: "One", token: "TOKENone" }],
    })
    messagesAllowlist.narrow(gate.db, { conversations: [] })
    driveSettings.narrow(gate.db, { folders: [] })
    gate.set(messagesAllowlist, { conversations: ["chat-b"] })
    expect(messagesAllowlist.approved(gate.db)).toEqual({
      conversations: ["chat-b"],
    })
    expect(driveSettings.approved(gate.db)).toEqual({ folders: [] })
  })

  it("leaves an approval that waits for another setting as it is", () => {
    const folders = { folders: [{ id: "one", name: "One", token: "TOKENone" }] }
    gate.set(messagesAllowlist, { conversations: ["chat-a"] })
    const waiting = gate.sign(driveSettings.prepare(gate.db, folders))
    messagesAllowlist.narrow(gate.db, { conversations: [] })
    driveSettings.set(gate.db, folders, { config: WEBAUTHN, request: waiting })
    expect(driveSettings.approved(gate.db)).toEqual(folders)
  })

  it("is not used when it holds more than was signed, even if the gate wrote it", () => {
    gate.set(messagesAllowlist, { conversations: ["chat-a"] })
    controlTransaction(gate.db, "narrowing", () => {
      storeNarrowing(gate.db, "messages-conversations", {
        conversations: ["chat-a", "chat-b"],
      })
    })
    expect(gate.denied()).toBeUndefined()
    expect(() => messagesAllowlist.approved(gate.db)).toThrow(
      OwnerTableUnverified
    )
  })

  it("is refused on a setting whose signature does not verify", () => {
    gate.set(messagesAllowlist, { conversations: ["chat-a"] })
    gate.db.exec(
      "UPDATE approved_messages_conversations SET payload_json = '{\"conversations\":[]}'"
    )
    expect(() =>
      messagesAllowlist.narrow(gate.db, { conversations: [] })
    ).toThrow(OwnerTableUnverified)
  })
})
