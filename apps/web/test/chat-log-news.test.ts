import { describe, expect, test } from "vitest"
import {
  chatLog,
  emptyLog,
  keptCards,
  type ChatAction,
  type ChatLog,
} from "../lib/chat-log"
import type { ThingKind, ThingParams } from "../lib/things"

const open = (
  id: string,
  kind: ThingKind,
  params: ThingParams = {},
  full = false
): ChatAction => ({ type: "open", id, kind, params, full })
const after = (...actions: ChatAction[]): ChatLog =>
  actions.reduce(chatLog, emptyLog("main"))
const cards = (log: ChatLog) =>
  keptCards(log, "main").map(({ kind, params }) => [kind, params])

describe("what just happened is said once", () => {
  test("a Google sign-in's result shows in the card and is not kept with it", () => {
    const params = { connector: "gmail", google: "gmail", connected: "1" }
    const log = after(open("a", "connections", params))
    expect(log.entries).toMatchObject([{ params }])
    expect(cards(log)).toEqual([["connections", { connector: "gmail" }]])
  })

  test("neither is a failure of it, or that the conversations were saved", () => {
    const log = after(
      open("a", "connections", { google: "drive", error: "denied" }),
      open("b", "messages", { saved: "1" })
    )
    expect(cards(log)).toEqual([
      ["connections", {}],
      ["messages", {}],
    ])
  })

  test("a full-size card that was left opens again without it", () => {
    const log = after(
      open("a", "messages", { saved: "1" }, true),
      { type: "full", id: null },
      { type: "full", id: "a" }
    )
    expect(log.full).toBe("a")
    expect(log.entries).toMatchObject([{ params: {} }])
    expect(JSON.stringify(log.entries)).not.toContain("saved")
  })

  test("a card folded by a newer one of its kind opens again without it", () => {
    const log = after(
      open("a", "connections", { connector: "gmail", connected: "1" }),
      open("b", "day"),
      open("c", "connections", { connector: "things" })
    )
    const [first] = log.entries
    expect(first?.type === "card" && [first.folded, first.params]).toEqual([
      true,
      { connector: "gmail" },
    ])
  })
})

describe("Back after a signature", () => {
  const steps = [
    open("start", "connections", { connector: "files" }, true),
    open("editor", "folders", {}, true),
    open("review", "folders-review", { list: "edited" }, true),
  ]
  const back = (log: ChatLog, id: string) =>
    chatLog(log, { type: "full", id }).full

  test("leads from the review to the editor while nothing is signed", () => {
    expect(back(after(...steps), "editor")).toBe("editor")
  })

  test("leads to neither step once the folders are signed", () => {
    const log = after(
      ...steps,
      open("done", "connections", { connector: "files", saved: "folders" })
    )
    expect(log.full).toBe("done")
    expect([back(log, "review"), back(log, "editor")]).toEqual([null, null])
  })

  test("does not lead to the review of conversations that are signed", () => {
    const log = after(
      open("picker", "messages", {}, true),
      open("review", "messages-review", {}, true),
      open("done", "messages", { saved: "1" })
    )
    expect(back(log, "review")).toBeNull()
  })
})
