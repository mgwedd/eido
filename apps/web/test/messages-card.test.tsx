// @vitest-environment happy-dom
import type { GateMessagesSetup } from "@eido/schemas"
import { describe, expect, test } from "vitest"
import MessagesCard from "../components/things/messages"
import { data, setup } from "./fixtures/messages"
import { answerFetch, cardPage, refusal } from "./thing-harness"

const SETUP = "/api/gate/messages/setup"
const LIST = "/api/gate/messages/conversations"

const page = cardPage()

/** The gate with the setup as `over` has it, or "failed" for a setup that cannot be read. */
const gate = (over: Partial<GateMessagesSetup> | "failed" = {}) =>
  answerFetch(({ path }) => {
    if (path === LIST) return data
    return over === "failed" ? refusal("unavailable", 502) : setup(over)
  })

const picker = () => page.el().querySelector('input[type="search"]')

describe("as a card", () => {
  test("is one quiet line when all works, and grows to the choice", async () => {
    const asked = gate()
    await page.show(<MessagesCard params={{}} size="card" />)
    expect(page.text()).toBe(
      "3 chats open · sends over iMessage and SMSChange who"
    )
    expect(asked.map(({ path }) => path)).toEqual([SETUP])
    await page.press("Change who")
    expect(page.open).toHaveBeenCalledWith("messages", {}, { full: true })
  })

  test.each([
    [
      { check: "sending" },
      "Check sending",
      { contacts: "not_asked", open: 0, sending: "not_checked" } as const,
    ],
    [
      { ask: "contacts" },
      "Show names",
      { contacts: "not_asked", sending: "not_checked" } as const,
    ],
  ])(
    "a link with %o brings that step forward and runs nothing",
    async (params, button, over) => {
      const asked = gate(over)
      await page.show(<MessagesCard params={params} size="card" />)
      expect(page.find(button)).toHaveLength(1)
      expect(asked.map(({ method }) => method)).toEqual(["GET"])
    }
  )

  test.each(["not_installed", "no_disk_access"] as const)(
    "a reader that is %s is set up in the guided setup, at texts",
    async (reader) => {
      gate({ reader })
      await page.show(<MessagesCard params={{}} size="card" />)
      await page.press("Set it up")
      expect(page.open).toHaveBeenCalledWith("setup", { feature: "messages" })
    }
  )

  test("from a link, the same card grows", async () => {
    gate()
    await page.show(<MessagesCard params={{ check: "sending" }} size="card" />)
    await page.press("Change who")
    expect(page.open).toHaveBeenCalledWith(
      "messages",
      { check: "sending" },
      { full: true }
    )
  })
})

describe("at full size", () => {
  test.each<[string, Partial<GateMessagesSetup> | "failed", string | null]>([
    ["nothing is missing", {}, null],
    ["only what the picker settles is missing", { open: 0 }, null],
    [
      "sending is missing",
      { sending: "no_account" },
      "On the Mac, open Messages and sign in under Settings › iMessage.",
    ],
    [
      "the reader is old and still lists the chats",
      { reader: "outdated" },
      "Run this on the Mac, in the eido folder:",
    ],
    ["what is missing cannot be read", "failed", null],
  ])("whom eido reads is chosen when %s", async (_name, over, step) => {
    gate(over)
    await page.show(<MessagesCard params={{}} size="full" />)
    expect(page.title()).toBe("Who eido reads")
    expect(picker()).not.toBeNull()
    expect(
      page.el().querySelector('[data-region="messages-setup"]')?.textContent ??
        null
    ).toBe(step)
    expect(page.find("Change who")).toEqual([])
  })

  test("a reader that lists nothing leaves its step alone, and the choice follows it", async () => {
    let reader: GateMessagesSetup["reader"] = "failed"
    answerFetch(({ path }) => (path === LIST ? data : setup({ reader })))
    await page.show(<MessagesCard params={{}} size="full" />)
    expect(picker()).toBeNull()
    expect(page.text()).toContain("Messages readerStopped")
    reader = "ready"
    await page.press("Check again")
    await page.settle()
    expect(picker()).not.toBeNull()
    expect(page.text()).not.toContain("Messages reader")
  })
})
