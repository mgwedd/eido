import { fact } from "@eido/schemas"
import { describe, expect, it, vi } from "vitest"
import {
  connectionsChanged,
  connectionsFrom,
  firstChosen,
  onConnectionsChanged,
  shortList,
  shortTime,
  type ConnectionsData,
} from "../lib/connections"
import { formatTime } from "../lib/simplefin-sync"
import {
  connector,
  data,
  driveSet,
  passSet,
  signedOut,
  TODAY,
} from "./fixtures/connections"
import { told } from "./fixtures/setup"
import { passCommands } from "./pass-commands"

const like = (words: RegExp): unknown => expect.stringMatching(words)

const read = (from: ConnectionsData) => connectionsFrom(from, TODAY)
const one = (from: ConnectionsData, id: string) => {
  const found = read(from).find((connection) => connection.id === id)
  if (found === undefined) throw new Error(`no connection ${id}`)
  return found
}

describe("connectionsFrom", () => {
  it("lists every connection, connected or not, with Proton's two after the rest", () => {
    expect(
      read(data()).map(({ id, name, mark, status }) => [id, name, mark, status])
    ).toEqual([
      ["gmail", "Gmail", "none", "Not connected"],
      ["drive", "Google Drive", "none", "Not connected"],
      ["proton-mail", "Proton Mail", "none", "Not connected"],
      ["simplefin", "Bank", "none", "Not connected"],
      ["files", "Folders", "none", "Not connected"],
      ["things", "Things", "none", "Not connected"],
      ["apple-eventkit", "Calendar", "none", "Not connected"],
      ["messages", "Messages", "none", "Not connected"],
      ["password-manager", "Password manager", "none", "Not connected"],
      ["proton-drive", "Proton Drive", "none", "Not connected"],
    ])
  })

  it("puts a connector it does not know last, by the name the gate gave", () => {
    const last = read(data({ connectors: [connector("future-thing")] })).at(-1)
    expect(last).toMatchObject({
      id: "future-thing",
      name: "future-thing",
      mark: "so",
    })
  })

  it("a working connection says when it last worked, or that it works", () => {
    const at = "2026-10-18T11:28:00.000Z"
    expect(one(data({ connectors: [connector("gmail")] }), "gmail")).toEqual(
      expect.objectContaining({
        mark: "so",
        needsYou: false,
        status: formatTime(at),
        lastWorkedAt: at,
      })
    )
    const fresh = connector("gmail")
    delete fresh.lastSuccessAt
    const unread = one(data({ connectors: [fresh] }), "gmail")
    expect(unread.status).toBe("Working")
    expect(unread.lastWorkedAt).toBeUndefined()
  })

  it("a removed credential reads not connected, though the gate keeps its row", () => {
    const removed = connector("gmail", { credentialStored: false })
    expect(one(data({ connectors: [removed] }), "gmail").mark).toBe("none")
  })

  it("a refusal is stopped until the owner signs in, a slow answer is only paused", () => {
    const refused = data({
      connectors: [signedOut("gmail")],
      gate: { problems: told(fact("gmail.connection", "refused")) },
    })
    expect(one(refused, "gmail")).toEqual(
      expect.objectContaining({
        mark: "stopped",
        needsYou: true,
        status: "Stopped",
        why: like(/^Google .+ eido/),
      })
    )
    // Its own card has the sign-in, so no second button is asked for.
    expect(one(refused, "gmail").fix).toBeUndefined()
    const slow = connector("gmail", {
      health: "degraded",
      lastError: "timeout",
      nextAttemptAt: "2026-10-18T11:35:00.000Z",
    })
    expect(
      one(
        data({
          connectors: [slow],
          gate: { problems: told(fact("gmail.connection", "retrying")) },
        }),
        "gmail"
      )
    ).toEqual(
      expect.objectContaining({
        mark: "stopped",
        needsYou: false,
        status: "Paused",
        why: "eido got no answer from Gmail just now. It tries again by itself.",
        nextTry: formatTime("2026-10-18T11:35:00.000Z"),
      })
    )
  })

  it("while the Mac is offline the connections it stops give no reason of their own", () => {
    const away = ["gmail", "simplefin"].map((name) =>
      connector(name, { health: "open", lastError: "unreachable" })
    )
    const bank = one(data({ connectors: away }), "simplefin")
    expect([bank.mark, bank.status, bank.why]).toEqual([
      "stopped",
      "Paused",
      undefined,
    ])
  })

  it("a newer setup and accounts that count as nothing both wait for the owner", () => {
    const update = { manifestHash: "e".repeat(64), added: ["x"], removed: [] }
    expect(
      one(data({ connectors: [connector("gmail", { update })] }), "gmail")
    ).toMatchObject({ mark: "waits", needsYou: true, status: "Waits for you" })
    expect(
      one(
        data({
          connectors: [connector("drive")],
          gate: { problems: told(fact("google-drive.sync", "no-owner")) },
        }),
        "drive"
      )
    ).toMatchObject({
      mark: "waits",
      why: like(/^eido does not know whose files/),
      fix: { kind: "open", thing: "you" },
    })
  })

  it("a read that eido cannot take in waits, with the fix for it", () => {
    const failed = data({
      connectors: [connector("things")],
      gate: { problems: told(fact("things.sync", "failing")) },
    })
    expect(one(failed, "things")).toMatchObject({
      mark: "waits",
      why: like(/^eido reaches Things, but/),
      fix: { kind: "repair", repair: "restart-core" },
    })
  })

  it("Proton Mail and Calendar are one connection, which shows the worse of the two", () => {
    const both = data({
      connectors: [
        connector("proton-mail"),
        connector("proton-calendar", {
          enabled: false,
          drift: { added: ["x"], removed: [] },
          lastSuccessAt: "2026-10-18T09:00:00.000Z",
        }),
      ],
    })
    const proton = one(both, "proton-mail")
    expect(proton.connectors.map(({ name }) => name)).toEqual([
      "proton-mail",
      "proton-calendar",
    ])
    expect(proton).toMatchObject({
      mark: "stopped",
      needsYou: true,
      lastWorkedAt: "2026-10-18T11:28:00.000Z",
    })
    expect(read(both).some(({ id }) => id === "proton-calendar")).toBe(false)
  })

  it("Folders with none allowed is not connected, and with an unreadable list keeps the gate's word", () => {
    const connectors = [connector("files")]
    expect(one(data({ connectors, roots: [] }), "files")).toMatchObject({
      mark: "none",
      status: "No folders",
    })
    expect(one(data({ connectors, roots: null }), "files").mark).toBe("so")
  })

  it("Messages whose reader lost its access waits, with the setting to open", () => {
    const connectors = [connector("messages")]
    expect(
      one(
        data({
          connectors,
          gate: { problems: told(fact("messages.reader", "no-access")) },
        }),
        "messages"
      )
    ).toMatchObject({ mark: "waits", needsYou: true, fix: { kind: "mac" } })
    expect(one(data({ connectors }), "messages").mark).toBe("so")
  })

  it.each([
    [{}, "so", "1 key"],
    [{ tokenSet: false }, "none", "Not connected"],
    [{ verified: false }, "stopped", "Stopped"],
    [{ commands: passCommands("refused") }, "stopped", "Stopped"],
    [
      { settings: { ...passSet.settings, tokenExpiresOn: "2026-10-20" } },
      "waits",
      "Waits for you",
    ],
    [
      { settings: { ...passSet.settings, tokenExpiresOn: "2026-10-01" } },
      "stopped",
      "Stopped",
    ],
  ] as const)("A password manager with %j is %s", (change, mark, status) => {
    const view = { ...passSet, ...change } as typeof passSet
    expect(
      one(data({ pass: { status: "ready", view } }), "password-manager")
    ).toMatchObject({ mark, status })
  })

  it("the manager goes by its own name once it is connected", () => {
    const named = (view: typeof passSet) =>
      one(data({ pass: { status: "ready", view } }), "password-manager").name
    expect(named(passSet)).toBe("Proton Pass")
    const settings = { ...passSet.settings, manager: "onepassword" as const }
    expect(named({ ...passSet, settings })).toBe("1Password")
    expect(named({ ...passSet, settings, tokenSet: false })).toBe(
      "Password manager"
    )
  })

  it.each([
    [{}, "so", "2 folders"],
    [{ settings: { folders: [] } }, "none", "Not connected"],
    [{ verified: false }, "stopped", "Stopped"],
    [{ locked: ["boat"] }, "stopped", "Stopped"],
  ])("Proton Drive with %j is %s", (change, mark, status) => {
    const view = { ...driveSet, ...change }
    expect(
      one(data({ drive: { status: "ready", view } }), "proton-drive")
    ).toMatchObject({ mark, status })
  })

  it("a Proton setting the gate did not answer for is paused, never not connected", () => {
    const away = data({
      pass: { status: "unreachable" },
      drive: { status: "error" },
    })
    expect(one(away, "password-manager")).toMatchObject({
      mark: "stopped",
      needsYou: false,
      why: "The password manager could not be read from the gate.",
    })
    expect(one(away, "proton-drive").why).toBe(
      "Proton Drive could not be read from the gate."
    )
  })
})

describe("shortTime", () => {
  it("gives the time today and the day otherwise", () => {
    const now = new Date("2026-10-18T12:00:00.000Z")
    const earlier = "2026-10-18T11:59:00.000Z"
    expect(shortTime(earlier, now)).toBe(formatTime(earlier))
    expect(shortTime("2026-10-12T12:00:00.000Z", now)).toMatch(/12/)
    expect(shortTime("2026-10-12T12:00:00.000Z", now)).not.toMatch(/:/)
  })
})

describe("firstChosen", () => {
  const waiting = connector("things", {
    update: { manifestHash: "e".repeat(64), added: ["x"], removed: [] },
  })
  const some = read(
    data({
      connectors: [
        connector("gmail"),
        waiting,
        connector("drive", { health: "degraded" }),
      ],
    })
  )

  it("opens at the one asked for, and at Proton Mail for its calendar", () => {
    expect(firstChosen(some, "gmail")).toBe("gmail")
    expect(firstChosen(some, "proton-calendar")).toBe("proton-mail")
  })

  it("else at what needs the owner, before what is only paused", () => {
    expect(firstChosen(some, undefined)).toBe("things")
    expect(firstChosen(some, "no-such")).toBe("things")
    const stoppedToo = read(
      data({ connectors: [waiting, signedOut("simplefin")] })
    )
    expect(firstChosen(stoppedToo, undefined)).toBe("simplefin")
  })

  it("is nothing when there is nothing", () => {
    expect(firstChosen([], "gmail")).toBeUndefined()
  })
})

describe("shortList", () => {
  const all = read(
    data({ connectors: [connector("things"), signedOut("messages")] })
  )

  it("keeps the chosen one, what needs the owner and what is connected, in the usual order", () => {
    expect(shortList(all, "proton-drive", 3).map(({ id }) => id)).toEqual([
      "things",
      "messages",
      "proton-drive",
    ])
  })

  it("leaves a list that fits as it is", () => {
    expect(shortList(all, undefined, 20)).toEqual(all)
  })
})

describe("connectionsChanged", () => {
  it("tells every open card until it stops listening", () => {
    const first = vi.fn()
    const second = vi.fn()
    const stopFirst = onConnectionsChanged(first)
    const stopSecond = onConnectionsChanged(second)
    connectionsChanged()
    stopFirst()
    connectionsChanged()
    stopSecond()
    expect([first.mock.calls.length, second.mock.calls.length]).toEqual([1, 2])
  })
})
