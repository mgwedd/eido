// @vitest-environment happy-dom
import { act } from "react"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import { AskReply } from "../components/ask-turn"
import { Remembered } from "../components/memories/remembered"
import MemoriesCard from "../components/things/memories"
import { memoryDate, withHoles, type Hole } from "../lib/memories"
import { chatReply } from "./fixtures/ask"
import {
  kaiNever,
  memories,
  memory,
  rememberedChange,
  rememberedNew,
  rememberedRule,
  shortEmails,
  windowSeat,
} from "./fixtures/memories"
import { fillIn, memoriesCore } from "./memories-core"
import { cardPage, NETWORK_DOWN, refusal } from "./thing-harness"

const page = cardPage()

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-24T18:00:00Z") })
})
afterEach(() => {
  vi.useRealTimers()
})

const ADD = "Add something eido should know"
const rows = () => page.rows("Memories")
const inCard = <MemoriesCard params={{}} size="card" />
const inFull = <MemoriesCard params={{}} size="full" />
const focused = () => document.activeElement?.getAttribute("aria-label")

async function write(label: string, value: string) {
  const field = act(() => fillIn(label, value))
  await page.settle()
  return field
}
async function add(text: string) {
  const field = await write(ADD, text)
  field.focus()
  await page.submit()
  return field
}
async function edit(text: string, value: string) {
  await page.press(`Edit: ${text}`)
  const field = await write("Memory", value)
  return field
}

describe("the list", () => {
  test("says each memory in the owner’s words with when it was last said, as core orders them", async () => {
    memoriesCore()
    await page.show(inFull)
    expect(rows()).toEqual([
      "I like short emails.Saved Dec 24",
      "Window seats on trains.Changed Dec 20",
      "Kai Mercer should never see my calendar.Saved Nov 5, 2025A memory can’t change who sees or does what. Make it a rule",
    ])
  })

  test("leads to the rules: for words that read like one, and for who can read these", async () => {
    memoriesCore()
    await page.show(inFull)
    expect(page.find("Make it a rule")).toHaveLength(1)
    expect(page.href("Make it a rule")).toBe("/?open=access")
    expect(page.href("Who can read these")).toBe(
      "/?open=access&thing=area%3Amemories"
    )
  })

  test("a card shows five and opens the rest full size", async () => {
    memoriesCore(
      Array.from({ length: 7 }, (_, n) => memory(n, `Thing ${String(n)}`))
    )
    await page.show(inCard)
    expect(rows().map((row) => row.slice(0, 7))).toEqual([
      "Thing 0",
      "Thing 1",
      "Thing 2",
      "Thing 3",
      "Thing 4",
    ])
    await page.press("2 more")
    expect(page.open.mock.lastCall?.slice(0, 3)).toEqual([
      "memories",
      undefined,
      { full: true },
    ])
    await page.show(inFull)
    expect(rows()).toHaveLength(7)
    expect(page.find("2 more")).toEqual([])
  })

  test("a failed first read can be tried again; a later one leaves what is shown", async () => {
    const core = memoriesCore()
    core.read = NETWORK_DOWN
    await page.show(inFull)
    expect(page.alert()).toBe("Couldn’t load memories.")
    core.read = undefined
    await page.press("Retry")
    expect(rows()).toHaveLength(3)
    core.read = NETWORK_DOWN
    await page.comeBack()
    expect(core.reads()).toBe(3)
    expect(rows()).toHaveLength(3)
    expect(page.alert()).toBeNull()
  })

  test("coming back shows what was changed elsewhere", async () => {
    const core = memoriesCore()
    await page.show(inFull)
    core.memories = [windowSeat]
    await page.comeBack()
    expect(rows()).toEqual(["Window seats on trains.Changed Dec 20"])
  })
})

describe("adding", () => {
  test("puts the words on top, empties the input and leaves the keyboard in it", async () => {
    const core = memoriesCore()
    await page.show(inFull)
    const field = await add("  No calls before 10.  ")
    expect(core.sent()).toEqual([["POST", "", "No calls before 10."]])
    expect(rows()[0]).toBe("No calls before 10.Saved Dec 24")
    expect(rows()).toHaveLength(4)
    expect(field).toHaveProperty("value", "")
    expect(document.activeElement).toBe(field)
  })

  test("blank words are not sent", async () => {
    const core = memoriesCore()
    await page.show(inFull)
    expect(page.get("Add").getAttribute("aria-disabled")).toBe("true")
    await add("   ")
    expect(core.sent()).toEqual([])
  })

  test("a second press while it saves sends nothing more", async () => {
    const core = memoriesCore()
    core.next = new Promise<Response>(() => {})
    await page.show(inFull)
    await add("No calls before 10.")
    await page.submit()
    expect(core.sent()).toHaveLength(1)
  })

  test("words that were not kept stay in the input, and the problem goes with the next key", async () => {
    const core = memoriesCore()
    core.next = NETWORK_DOWN
    await page.show(inFull)
    const field = await add("No calls before 10.")
    expect(field).toHaveProperty("value", "No calls before 10.")
    expect(field.getAttribute("aria-invalid")).toBe("true")
    expect(
      document.getElementById(field.getAttribute("aria-describedby") ?? "")
        ?.textContent
    ).toBe("Not saved. Try again.")
    await write(ADD, "No calls before 11.")
    expect(page.alert()).toBeNull()
    await page.submit()
    expect(rows()[0]).toBe("No calls before 11.Saved Dec 24")
  })

  test("the same words again add no second row", async () => {
    memoriesCore()
    await page.show(inFull)
    await add(windowSeat.text)
    expect(rows()).toHaveLength(3)
  })

  test("when full there is no input until one is deleted", async () => {
    memoriesCore([shortEmails, windowSeat], 2)
    await page.show(inFull)
    expect(page.find("Add")).toEqual([])
    await page.press(`Delete: ${windowSeat.text}`)
    expect(page.find("Add")).toHaveLength(1)
  })
})

describe("changing", () => {
  test("Enter keeps the new words in place and gives the keyboard back to Edit", async () => {
    const core = memoriesCore()
    await page.show(inFull)
    const field = await edit(windowSeat.text, "Aisle seats on trains.")
    expect(document.activeElement).toBe(field)
    await page.key("Enter")
    expect(core.sent()).toEqual([
      ["PATCH", `/${windowSeat.id}`, "Aisle seats on trains."],
    ])
    expect(rows()[1]).toBe("Aisle seats on trains.Changed Dec 24")
    expect(focused()).toBe("Edit: Aisle seats on trains.")
  })

  test("Shift+Enter is a new line, not Save", async () => {
    const core = memoriesCore()
    await page.show(inFull)
    await edit(windowSeat.text, "Aisle seats.")
    expect((await page.key("Enter", { shiftKey: true })).defaultPrevented).toBe(
      false
    )
    expect(core.sent()).toEqual([])
  })

  test.each([
    ["Escape", () => page.key("Escape")],
    ["Cancel", () => page.press("Cancel")],
  ])("%s keeps the old words and sends nothing", async (_, leave) => {
    const core = memoriesCore()
    await page.show(inFull)
    await edit(windowSeat.text, "Aisle seats on trains.")
    await leave()
    expect(rows()[1]).toBe("Window seats on trains.Changed Dec 20")
    expect(core.sent()).toEqual([])
    expect(focused()).toBe(`Edit: ${windowSeat.text}`)
  })

  test("Escape in the words closes only them, not the full size", async () => {
    memoriesCore()
    await page.show(inFull)
    await edit(windowSeat.text, "Aisle seats.")
    const heard = vi.fn()
    window.addEventListener("keydown", heard)
    const event = await page.key("Escape")
    window.removeEventListener("keydown", heard)
    // The chat closes the full size on an Escape that reaches the window.
    expect(heard).not.toHaveBeenCalled()
    expect(event.defaultPrevented).toBe(true)
  })

  test("the same words again close it without a change", async () => {
    const core = memoriesCore()
    await page.show(inFull)
    await edit(windowSeat.text, ` ${windowSeat.text} `)
    await page.press("Save")
    expect(core.sent()).toEqual([])
    expect(page.find("Save")).toEqual([])
  })

  test("words that were not kept stay, and can be saved again", async () => {
    const core = memoriesCore()
    core.next = refusal("internal", 500)
    await page.show(inFull)
    await edit(windowSeat.text, "Aisle seats on trains.")
    await page.press("Save")
    expect(page.alert()).toBe("Not saved. Try again.")
    await page.press("Save")
    expect(rows()[1]).toBe("Aisle seats on trains.Changed Dec 24")
  })

  test("nothing read meanwhile takes the words away; the list is read once they are done", async () => {
    const core = memoriesCore()
    await page.show(inFull)
    const field = await edit(windowSeat.text, "Aisle seats on trains.")
    core.memories = [shortEmails]
    await page.comeBack()
    expect(field.isConnected).toBe(true)
    expect(core.reads()).toBe(1)
    await page.press("Cancel")
    expect(rows()).toEqual(["I like short emails.Saved Dec 24"])
  })

  test("one that says something else by now is not replaced before that was read", async () => {
    const core = memoriesCore()
    await page.show(inFull)
    await edit(windowSeat.text, "Aisle seats on trains.")
    const other = { ...windowSeat, text: "No seats by the door." }
    core.memories = core.memories.map((one) =>
      one.id === other.id ? other : one
    )
    await page.press("Save")
    expect(page.alert()).toBe(
      "It changed since, to “No seats by the door.”. Save again to replace that."
    )
    expect(core.memories).toContain(other)
    await page.press("Save")
    expect(rows()[1]).toBe("Aisle seats on trains.Changed Dec 24")
  })

  test("one deleted elsewhere leaves its row, says so and can go back with the new words", async () => {
    const core = memoriesCore()
    await page.show(inFull)
    await edit(windowSeat.text, "Aisle seats on trains.")
    core.memories = [shortEmails, kaiNever]
    await page.press("Save")
    expect(rows()[1]).toBe("Already deleted.Add it back")
    await page.press("Add it back: Aisle seats on trains.")
    expect(core.sent().at(-1)).toEqual(["POST", "", "Aisle seats on trains."])
    expect(rows()).toHaveLength(3)
    expect(rows()[0]).toBe("Aisle seats on trains.Saved Dec 24")
  })
})

describe("deleting", () => {
  test("acts at once, leaves Undo where the row was, and Undo adds the same words", async () => {
    const core = memoriesCore()
    await page.show(inFull)
    page.get(`Delete: ${windowSeat.text}`).focus()
    await page.press(`Delete: ${windowSeat.text}`)
    expect(core.sent()).toEqual([["DELETE", `/${windowSeat.id}`]])
    expect(rows()[1]).toBe("Deleted.Undo")
    expect(focused()).toBe(`Undo: ${windowSeat.text}`)
    await page.press(`Undo: ${windowSeat.text}`)
    expect(core.sent().at(-1)).toEqual(["POST", "", windowSeat.text])
    expect(rows()).toHaveLength(3)
    expect(rows()[0]).toBe("Window seats on trains.Saved Dec 24")
    expect(page.find(`Undo: ${windowSeat.text}`)).toEqual([])
    expect(focused()).toBe(`Edit: ${windowSeat.text}`)
  })

  test("Undo is still there after the list is read again, and gone with the card", async () => {
    memoriesCore()
    await page.show(inFull)
    await page.press(`Delete: ${shortEmails.text}`)
    await page.comeBack()
    expect(rows()[0]).toBe("Deleted.Undo")
    await page.show(<p>closed</p>)
    await page.show(inFull)
    expect(rows()).toHaveLength(2)
    expect(page.el().innerHTML).not.toContain(shortEmails.text)
  })

  test("deleting the last one leaves its Undo, not the empty line", async () => {
    memoriesCore([shortEmails])
    await page.show(inFull)
    await page.press(`Delete: ${shortEmails.text}`)
    expect(rows()).toEqual(["Deleted.Undo"])
    expect(page.text()).not.toContain("Nothing yet.")
  })

  test("an Undo that did not work says why and can be pressed again", async () => {
    const core = memoriesCore()
    await page.show(inFull)
    await page.press(`Delete: ${shortEmails.text}`)
    core.next = refusal("internal", 409)
    await page.press(`Undo: ${shortEmails.text}`)
    expect(page.alert()).toBe(
      "eido keeps 100 at most. Delete one to make room."
    )
    await page.press(`Undo: ${shortEmails.text}`)
    expect(rows()[0]).toBe("I like short emails.Saved Dec 24")
  })

  test("does not delete words that were never on screen, and shows them", async () => {
    const core = memoriesCore()
    await page.show(inFull)
    const other = { ...shortEmails, text: "I like long emails." }
    core.memories = [other, ...core.memories.slice(1)]
    await page.press(`Delete: ${shortEmails.text}`)
    expect(core.memories).toContain(other)
    expect(page.alert()).toBe(
      "It changed since, so nothing was done. This is how it is now."
    )
    await page.press(`Delete: ${other.text}`)
    expect(rows()[0]).toBe("Deleted.Undo")
  })

  test("one that changed, and then went before it was read again, is gone", async () => {
    const core = memoriesCore()
    await page.show(inFull)
    core.next = refusal("invalid_transition", 409)
    core.memories = core.memories.slice(1)
    await page.press(`Delete: ${shortEmails.text}`)
    expect(rows()[0]).toBe("Already deleted.Add it back")
  })

  test("a failure leaves the row", async () => {
    const core = memoriesCore()
    core.next = NETWORK_DOWN
    await page.show(inFull)
    await page.press(`Delete: ${shortEmails.text}`)
    expect(rows()[0]).toContain("I like short emails.")
    await page.press(`Delete: ${shortEmails.text}`)
    expect(rows()[0]).toBe("Deleted.Undo")
  })
})

describe("where a deleted row stood", () => {
  const hole = (id: string, ...under: string[]): Hole => ({
    id,
    text: id,
    elsewhere: false,
    under,
  })
  const at = (list: readonly string[], ...holes: Hole[]) =>
    withHoles(
      list.map((id) => ({ ...shortEmails, id })),
      holes
    ).map((row) => ("hole" in row ? `(${row.hole.id})` : row.memory.id))

  test.each([
    ["between its neighbours", at(["a", "c"], hole("b", "c")), "a (b) c"],
    ["last", at(["a"], hole("b")), "a (b)"],
    ["under newer ones", at(["new", "c"], hole("b", "c")), "new (b) c"],
    [
      "above the next row when its neighbour is gone too",
      at(["a", "d"], hole("b", "c", "d")),
      "a (b) d",
    ],
    [
      "two in a row, the lower one deleted first",
      at(["d"], hole("c", "d"), hole("b", "c", "d")),
      "(b) (c) d",
    ],
    [
      "two in a row, the upper one deleted first",
      at(["d"], hole("b", "c", "d"), hole("c", "d")),
      "(b) (c) d",
    ],
    ["nowhere while the memory is there", at(["a"], hole("a")), "a"],
  ])("%s", (_, rows, expected) => expect(rows.join(" ")).toBe(expected))
})

test("a date in another year names the year", () => {
  const now = new Date("2026-06-01T12:00:00Z")
  expect(memoryDate({ savedAt: "2026-02-03T12:00:00Z" }, now)).toBe(
    "Saved Feb 3"
  )
  expect(
    memoryDate(
      { savedAt: "2024-02-03T12:00:00Z", changedAt: "2025-02-04T12:00:00Z" },
      now
    )
  ).toBe("Changed Feb 4, 2025")
})

describe("under an answer", () => {
  const lines = () => page.rows("Remembered")

  test("says what was kept and what was changed, and leads to the rules for one that reads like a rule", async () => {
    memoriesCore()
    await page.show(
      <Remembered items={[rememberedNew, rememberedChange, rememberedRule]} />
    )
    expect(lines()).toEqual([
      "Remembered: I like short emails.Undo",
      "Changed: Window seats on trains.Undo",
      "Remembered: Kai Mercer should never see my calendar.UndoMake it a rule",
    ])
    expect(page.href("Make it a rule")).toBe("/?open=access")
  })

  test("shows nothing for an answer that kept nothing", async () => {
    memoriesCore()
    await page.show(
      <AskReply result={chatReply} signalCounts={new Map()}>
        <Remembered items={chatReply.remembered} />
        <Remembered items={[]} />
      </AskReply>
    )
    expect(page.el().querySelectorAll("ul")).toHaveLength(0)
  })

  test("Undo deletes a new one and leaves the others", async () => {
    const core = memoriesCore()
    await page.show(<Remembered items={[rememberedNew, rememberedChange]} />)
    page.get(`Undo: ${shortEmails.text}`).focus()
    await page.press(`Undo: ${shortEmails.text}`)
    expect(core.sent()).toEqual([
      ["POST", `/${shortEmails.id}/undo`, shortEmails.text],
    ])
    expect(core.memories).toEqual(memories.slice(1))
    expect(lines()).toEqual(["Undone", "Changed: Window seats on trains.Undo"])
    // The button that had the keyboard is gone.
    expect(document.activeElement?.textContent).toBe("Undone")
  })

  test("Undo leaves words that were changed again since, and says so", async () => {
    const later = { ...windowSeat, text: "No trains at all." }
    const core = memoriesCore([later])
    await page.show(<Remembered items={[rememberedChange]} />)
    await page.press(`Undo: ${windowSeat.text}`)
    expect(core.memories).toEqual([later])
    expect(lines()[0]).toContain("You changed it since, so it stays")
  })

  test("Undo puts back what a changed one said before", async () => {
    const core = memoriesCore()
    await page.show(<Remembered items={[rememberedChange]} />)
    await page.press(`Undo: ${windowSeat.text}`)
    expect(core.sent()).toEqual([
      ["POST", `/${windowSeat.id}/undo`, windowSeat.text],
    ])
    expect(core.memories.find(({ id }) => id === windowSeat.id)?.text).toBe(
      "Aisle seats on trains."
    )
    expect(lines()).toEqual(["Undone"])
  })

  test.each([rememberedNew, rememberedChange])(
    "one that is already gone counts as undone",
    async (item) => {
      memoriesCore([])
      await page.show(<Remembered items={[item]} />)
      await page.press(`Undo: ${item.text}`)
      expect(lines()).toEqual(["Undone"])
    }
  )

  test.each([rememberedNew, rememberedChange])(
    "a failure says so and can be tried again",
    async (item) => {
      const core = memoriesCore()
      core.next = NETWORK_DOWN
      await page.show(<Remembered items={[item]} />)
      await page.press(`Undo: ${item.text}`)
      expect(page.alert()).toBe("Could not undo. Try again.")
      await page.press(`Undo: ${item.text}`)
      expect(lines()).toEqual(["Undone"])
      expect(core.sent()).toHaveLength(2)
    }
  )

  test("while it runs, a second press sends nothing", async () => {
    const core = memoriesCore()
    core.next = new Promise<Response>(() => {})
    await page.show(<Remembered items={[rememberedNew]} />)
    await page.press(`Undo: ${shortEmails.text}`)
    await page.press("Undoing…")
    expect(core.sent()).toHaveLength(1)
  })

  test("an open list reads again when a turn keeps something, and when it is undone", async () => {
    const core = memoriesCore(memories.slice(1))
    const chat = (items?: Parameters<typeof Remembered>[0]["items"]) => (
      <>
        {inFull}
        <Remembered items={items} />
      </>
    )
    await page.show(chat())
    expect(rows()).toHaveLength(2)
    core.memories = [...memories]
    await page.show(chat([rememberedNew]))
    expect(rows()[0]).toBe("I like short emails.Saved Dec 24")
    await page.press(`Undo: ${shortEmails.text}`)
    expect(rows()).toHaveLength(2)
    expect(rows()[0]).toContain("Window seats")
  })
})
