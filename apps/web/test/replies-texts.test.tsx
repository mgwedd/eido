// @vitest-environment happy-dom
import type { CoreApiTextsClearRequest } from "@eido/schemas"
import { act } from "react"
import { afterEach, describe, expect, test, vi } from "vitest"
import { ReachabilityProvider } from "../components/reachability"
import { RepliesView } from "../components/replies-view"
import RepliesThing from "../components/things/replies"
import { joinTexts, textName } from "../lib/replies/texts"
import { waiterOf } from "../lib/replies/waiter"
import { clearTextDrafts } from "../lib/text-draft"
import { NOW } from "./fixtures/ledger"
import {
  averyText,
  brief,
  club,
  emptyList,
  mailList,
  mira,
  MIRA,
  on,
  personRow,
  preparation,
  preparedFor,
  stranger,
  STRANGER,
  TEXT,
  text,
  textIntent,
  waitingTexts,
  waitsFor,
  YES,
  type Waiting,
} from "./fixtures/replies"
import {
  CLEAR,
  DECIDE,
  decided,
  LIST,
  NONCE,
  PREPARED,
  PROPOSE,
  proposed,
  serve,
  signs,
  tookAll,
  TEXTS,
  THREAD,
  waits,
  type Routes,
} from "./replies-server"
import { cardPage, NETWORK_DOWN, refusal, type Asked } from "./thing-harness"
import { WAITING_TEST_TIMEOUT_MS, waitUntil } from "./wait-until"

vi.setConfig({ testTimeout: WAITING_TEST_TIMEOUT_MS })

const SEND = "Send with passkey"
const page = cardPage()
afterEach(() => {
  vi.restoreAllMocks()
  clearTextDrafts()
})

const rows = () => [
  ...page.el().querySelectorAll<HTMLElement>("[data-reply-row]"),
]
const names = () => rows().map(({ textContent }) => textContent)
/** Only whose rows they are, in order. */
const people = () =>
  rows().map((row) => row.querySelector("[data-row-title]")?.textContent)
const row = (name: string): HTMLElement => {
  const found = rows().find(({ textContent }) => textContent.startsWith(name))
  if (found === undefined) throw new Error(`no row of ${name}`)
  return found
}
const openRow = async (name: string) => {
  act(() => row(name).click())
  await page.settle()
  await page.settle()
}
const field = (): HTMLTextAreaElement => {
  const box = page.el().querySelector("textarea")
  if (box === null) throw new Error("no reply to write")
  return box
}
const write = async (value: string) => {
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value"
    )?.set?.call(field(), value)
    field().dispatchEvent(new Event("input", { bubbles: true }))
  })
  await page.settle()
}
const choices = () => [
  ...page.el().querySelectorAll<HTMLElement>("[data-text-choice]"),
]
const choose = async (chat: string) => {
  act(() =>
    choices()
      .find((box) => box.dataset["textChoice"] === chat)
      ?.closest("label")
      ?.click()
  )
  await page.settle()
}

const withTexts = (texts: Waiting[], routes: Routes = {}): Routes => ({
  [TEXTS]: waitingTexts(texts),
  ...routes,
})
/** Texts alone: no mail waits. */
const only = (texts: Waiting[], routes: Routes = {}): Routes =>
  withTexts(texts, { [LIST]: emptyList, ...routes })
const all = [averyText, stranger, mira, club]
const show = async (size: "card" | "full", routes: Routes) => {
  const server = serve(routes)
  await page.show(<RepliesView size={size} now={NOW} />)
  return server
}

/** A core that keeps what is cleared, as the real one does. */
function sorting(texts: Waiting[], list = emptyList): Routes {
  const cleared = new Set<string>()
  return {
    [LIST]: () => ({
      ...list,
      needsReply: list.needsReply.filter(
        ({ obligationId }) =>
          !texts.some(
            (one) => one.obligationId === obligationId && cleared.has(one.chat)
          )
      ),
    }),
    [TEXTS]: () => waitingTexts(texts.filter(({ chat }) => !cleared.has(chat))),
    [CLEAR]: ({ body }: Asked) => {
      const answer = tookAll(body as CoreApiTextsClearRequest)
      for (const chat of answer.chats)
        if (answer.cleared) cleared.add(chat)
        else cleared.delete(chat)
      return answer
    },
  }
}

describe("texts in the list of who waits", () => {
  test("a text with an owed reply is one row, with what it is about", async () => {
    await show("card", withTexts([averyText]))
    expect(names()).toHaveLength(3)
    expect(names()[2]).toBe(
      "Avery QuinnTonight: Avery asks if you are home.by text, today"
    )
    expect(page.title()).toBe("3 people wait for a reply")
  })

  test("those that ask come first, by how long they wait; the rest are apart, newest first", async () => {
    await show("card", withTexts(all))
    expect(people()).toEqual([
      STRANGER,
      "Kai Mercer",
      "Harbor Marina",
      "Avery Quinn",
      "Mira Holt",
      "Boat club",
    ])
    expect(names()[0]).toBe(`${STRANGER}3 unanswered textsby text, 17 days`)
    expect(names()[4]).toBe(
      "Mira HoltHall booking: The hall is booked for Saturday.by text, 1 day"
    )
    const heading = [...page.el().querySelectorAll("h3")].find(
      ({ textContent }) => textContent === "Texts that ask nothing"
    )
    expect(
      [
        ...(page
          .el()
          .querySelectorAll(`[aria-labelledby="${heading?.id ?? ""}"] > li`) ??
          []),
      ].map((item) => item.querySelector("[data-row-title]")?.textContent)
    ).toEqual(["Mira Holt", "Boat club"])
    // Only who asked something waits for a reply.
    expect(page.title()).toBe("4 people wait for a reply")
  })

  test("a conversation the mail list has too is listed once, with its newest line until there is a summary", async () => {
    const bare = { ...mira, brief: null }
    const other = personRow(club, "Who has a trailer?")
    await show(
      "full",
      withTexts([bare], {
        [LIST]: {
          ...mailList,
          people: [personRow(bare, "See you there"), other],
        },
      })
    )
    expect(names()[3]).toBe("Mira HoltSee you thereby text, 1 day")
    await page.press("1 other conversation with people")
    expect(people().filter((name) => name === "Mira Holt")).toHaveLength(1)
    expect(people()).toContain("Tobin Reyes")
  })

  test("a card keeps to a few and counts the rest", async () => {
    await show(
      "card",
      only(
        [1, 2, 3, 4, 5].map((n) =>
          waitsFor(`+1555011${String(n)}`, `Person ${String(n)}`, 20)
        )
      )
    )
    expect(people()).toEqual(["Person 1", "Person 2", "Person 3"])
    expect(page.title()).toBe("You owe no replies")
    expect(page.text()).not.toContain("Nobody is waiting")
    await page.press("2 more, 1 owed to you")
    expect(page.open).toHaveBeenCalledWith("replies", {}, { full: true })
  })

  test("words mark a summary that may be steered or is old", async () => {
    await show(
      "card",
      only([
        {
          ...mira,
          brief: brief("Hall", "Pay now.", {
            injectionSuspected: true,
            outOfDate: true,
          }),
        },
      ])
    )
    expect(names()[0]).toBe(
      "Mira HoltHall: Pay now.Possible injection, summary out of dateby text, 1 day"
    )
  })

  test("names and summaries are text, without what hides in them", async () => {
    await show(
      "card",
      only([
        {
          ...mira,
          people: [{ handle: MIRA, name: "\u202eMira <b>H</b>" }],
          brief: brief(
            "<i>Hall</i>",
            "See https://example.org/\u200bnow <img src=x>"
          ),
        },
      ])
    )
    expect(names()[0]).toBe(
      "Mira <b>H</b><i>Hall</i>: See https://example.org/now <img src=x>by text, 1 day"
    )
    expect(page.el().querySelector("b, i, img, a")).toBeNull()
  })

  test("with no model there is no word of one", async () => {
    await show(
      "card",
      only([{ ...mira, brief: null, preparation: null, unanswered: 1 }])
    )
    expect(names()[0]).toBe("Mira Holt1 unanswered textby text, 1 day")
    await openRow("Mira Holt")
    expect(page.text()).not.toMatch(/writing|model|prepar/i)
  })

  test("without Messages nothing is said of texts", async () => {
    await show("full", { [LIST]: emptyList })
    expect(page.text()).not.toMatch(/text/i)
    expect(page.text()).toContain("You owe no replies")
  })

  test("a search and one business leave out what core cannot tell of", async () => {
    await show(
      "full",
      withTexts(all, { [LIST]: { ...mailList, hasTexts: true } })
    )
    await page.press("Texts")
    expect(people()).toContain("Mira Holt")
    await page.press("Texts")
    await page.type("Search conversations", "hall")
    await page.submit()
    expect(people()).not.toContain("Mira Holt")
    // The owed one is core's own answer to the search, and keeps what is known of it.
    expect(names().some((name) => name.includes("Tonight: Avery asks"))).toBe(
      true
    )
    await page.type("Search conversations", "")
    await page.press("Property")
    expect(people()).not.toContain("Mira Holt")
  })

  test("more than core lists is said", async () => {
    await show("full", only([mira], { [TEXTS]: waitingTexts([mira], 212) }))
    expect(page.text()).toContain("1 of 212 text conversations are listed.")
  })
})

describe("texts that cannot be read", () => {
  test("are said to be missing beside the rest, and asked for again", async () => {
    let answer: unknown = refusal("internal", 500)
    await show("card", { [TEXTS]: () => answer })
    expect(page.alert()).toBe("Couldn't load the texts that wait.")
    expect(names()).toHaveLength(3)
    answer = waitingTexts([mira])
    await page.press("Retry")
    await page.settle()
    expect(page.alert()).toBeNull()
    expect(people()).toContain("Mira Holt")
  })

  test("a later read that fails leaves them, and what was cleared stays cleared", async () => {
    let down = false
    await show("card", {
      ...only([mira, club]),
      [TEXTS]: () => (down ? NETWORK_DOWN : waitingTexts([mira, club])),
    })
    down = true
    await page.press("Clear: Mira Holt")
    await page.settle()
    await page.comeBack()
    expect(page.alert()).toBeNull()
    expect(people()).toEqual(["Boat club"])
  })

  test("someone who may not sort them is not told", async () => {
    await show("card", { [TEXTS]: refusal("forbidden", 403) })
    expect(page.alert()).toBeNull()
    expect(names()).toHaveLength(3)
  })

  test("an ended session goes to the unlock page", async () => {
    const away = vi
      .spyOn(window.location, "replace")
      .mockImplementation(() => undefined)
    await show("card", { [TEXTS]: new Response(null, { status: 401 }) })
    expect(away).toHaveBeenCalledWith("/unlock?next=%2F&expired=1")
  })
})

describe("one text conversation", () => {
  const prepared: Routes = {
    [PREPARED]: ({ query }: Asked) => ({
      replies: [
        preparedFor(Number(query["ids"]), {
          preparation: { ...preparation, to: TEXT, subject: null },
        }),
      ],
    }),
  }

  test("an owed one keeps its drafts and is sent as before", async () => {
    signs()
    const server = await show(
      "card",
      withTexts([averyText], {
        ...prepared,
        [PROPOSE]: proposed({ kind: "messages.send" }),
        [NONCE]: waits(textIntent(YES)),
        [DECIDE]: decided("executed"),
      })
    )
    await openRow("Avery Quinn")
    expect(field().value).toBe(YES)
    expect(page.text()).toContain(`To Avery Quinn ${TEXT}`)
    await page.press(SEND)
    await waitUntil(() => page.text().includes(`Sent to ${TEXT}.`), "not sent")
    expect(server.to(PROPOSE)[0]?.body).toMatchObject({ obligationId: 31 })
  })

  /** `mira` as the gate holds a reply to it, or as one that went out. */
  const withLive = (state: "pending" | "executed"): Waiting => ({
    ...mira,
    live: {
      intentId: "i-1",
      kind: "messages.send",
      tier: "approval",
      state,
    },
  })

  test("one without an owed reply is sent what the owner writes, and nothing is prepared for it", async () => {
    signs()
    const server = await show(
      "card",
      only([mira], {
        [PROPOSE]: proposed({ kind: "messages.send" }),
        [NONCE]: waits(textIntent("See you there", MIRA)),
        [DECIDE]: decided("executed"),
      })
    )
    await openRow("Mira Holt")
    expect(server.to(THREAD)[0]?.query["doc"]).toBe(mira.documentId)
    expect(page.text()).toContain("Did you see this?")
    expect(page.text()).toContain(`To Mira Holt ${MIRA}`)
    expect(page.text()).not.toContain("eido cannot send here")
    expect(page.find("Copy")).toHaveLength(0)
    expect(page.find("Save as draft")).toHaveLength(0)
    expect(page.get(SEND).hasAttribute("disabled")).toBe(true)
    await write("See you there")
    await openRow("Mira Holt")
    await openRow("Mira Holt")
    expect(field().value).toBe("See you there")
    await page.press(SEND)
    await waitUntil(() => page.text().includes(`Sent to ${MIRA}.`), "not sent")
    expect(server.to(PROPOSE).map(({ body }) => body)).toEqual([
      { chat: mira.chat, body: "See you there" },
    ])
    expect(server.to(PREPARED)).toEqual([])
    // It has the line of an answered one, and is no more for Clear to take.
    expect(names()[0]).toContain("by text, sent")
    expect(page.find("Select texts")).toHaveLength(0)
  })

  test("nothing is signed when the gate holds a text to someone else", async () => {
    signs()
    const server = await show(
      "card",
      only([mira], {
        [PROPOSE]: proposed({ kind: "messages.send" }),
        [NONCE]: waits(textIntent("Hi", STRANGER)),
        [DECIDE]: decided("executed"),
      })
    )
    await openRow("Mira Holt")
    await write("Hi")
    await page.press(SEND)
    await waitUntil(() => page.alert() !== null, "nothing was said")
    expect(page.alert()).toBe(
      `Nothing was sent. This goes to ${STRANGER}. Check it, then press again.`
    )
    expect(server.to(DECIDE)).toEqual([])
  })

  test("one whose reply waits in the gate says so in its row, and opens on that reply", async () => {
    signs()
    const server = await show(
      "card",
      only([withLive("pending"), club], {
        [NONCE]: waits(textIntent("See you there", MIRA)),
        [DECIDE]: decided("executed"),
      })
    )
    expect(names()[0]).toContain("by text, waits for your OK")
    expect(page.find("Clear: Mira Holt")).toHaveLength(0)
    expect(page.find("Clear: Boat club")).toHaveLength(1)
    await openRow("Mira Holt")
    await waitUntil(
      () => page.text().includes("Not sent yet: it waits for you."),
      "the reply was not read"
    )
    expect(page.text()).toContain("See you there")
    expect(page.el().querySelector("textarea")).toBeNull()
    await page.press(SEND)
    await waitUntil(() => page.text().includes(`Sent to ${MIRA}.`), "not sent")
    expect(server.to(PROPOSE)).toEqual([])
  })

  test("a reply already there is shown in place of a second one", async () => {
    await show(
      "card",
      only([mira], {
        [PROPOSE]: Response.json(
          {
            error: {
              code: "draft_exists",
              message: "for the log",
              live: withLive("pending").live,
            },
          },
          { status: 409 }
        ),
        [NONCE]: waits(textIntent("From before", MIRA)),
      })
    )
    await openRow("Mira Holt")
    await write("Another")
    await page.press(SEND)
    await waitUntil(() => page.alert() !== null, "nothing was said")
    expect(page.alert()).toBe(
      "This conversation already had a reply. Yours was not added."
    )
    expect(page.text()).toContain("From before")
  })

  test("a conversation that closed meanwhile keeps what was written", async () => {
    await show("card", only([mira], { [PROPOSE]: refusal("not_found", 404) }))
    await openRow("Mira Holt")
    await write("Hello")
    await page.press(SEND)
    await waitUntil(() => page.alert() !== null, "nothing was said")
    expect(page.alert()).toBe("This is no longer open. Nothing was sent.")
    expect(field().value).toBe("Hello")
  })

  test("one core knows as sent leaves the card, and stays in full size until it is read back", async () => {
    const asked = { ...stranger, live: withLive("executed").live }
    const sent = only([withLive("executed"), asked, club])
    await show("card", sent)
    expect(people()).toEqual(["Boat club"])
    expect(page.title()).toBe("You owe no replies")
    await show("full", sent)
    expect(people()).toEqual([STRANGER, "Mira Holt", "Boat club"])
    expect(row("Mira Holt").textContent).toContain("sent")
    expect(row("Boat club").getAttribute("aria-expanded")).toBe("true")
  })

  test("words begun before a reply was owed are still there once one is", async () => {
    const early = { ...averyText, obligationId: null, drafts: 0 }
    let owed = false
    await show("card", {
      ...prepared,
      [LIST]: () => (owed ? { ...emptyList, needsReply: [text] } : emptyList),
      [TEXTS]: () => waitingTexts([owed ? averyText : early]),
    })
    await openRow("Avery Quinn")
    await write("Home by 8")
    owed = true
    await page.comeBack()
    expect(people()).toEqual(["Avery Quinn"])
    expect(row("Avery Quinn").getAttribute("aria-expanded")).toBe("true")
    expect(field().value).toBe("Home by 8")
  })

  test("the next text after an answer begins with an empty box", async () => {
    signs()
    let now = mira
    await show("card", {
      ...only([]),
      [TEXTS]: () => waitingTexts([now]),
      [PROPOSE]: proposed({ kind: "messages.send" }),
      [NONCE]: waits(textIntent("Yes", MIRA)),
      [DECIDE]: decided("executed"),
    })
    await openRow("Mira Holt")
    await write("Yes")
    await page.press(SEND)
    await waitUntil(() => page.text().includes(`Sent to ${MIRA}.`), "not sent")
    now = {
      ...mira,
      documentId: "7".repeat(64),
      since: on(22),
      newestAt: on(22),
    }
    await page.comeBack()
    expect(names()[0]).toContain("by text, today")
    await openRow("Mira Holt")
    expect(field().value).toBe("")
    expect(page.find(SEND)).toHaveLength(1)
  })

  test.each<[string, Partial<Waiting>]>([
    ["is on another service", { copyOnly: "service" }],
    ["core has no local model, and so takes no reply", { preparation: null }],
  ])("where it %s, the text can only be copied", async (_why, over) => {
    const copy = vi.fn(() => Promise.resolve())
    vi.stubGlobal("navigator", { clipboard: { writeText: copy } })
    await show("card", only([{ ...mira, ...over }]))
    await openRow("Mira Holt")
    expect(page.text()).toContain(`To Mira Holt ${MIRA}`)
    expect(page.text()).toContain(
      "eido cannot send here. Copy the text and send it yourself."
    )
    expect(page.find(SEND)).toHaveLength(0)
    expect(page.get("Copy").hasAttribute("disabled")).toBe(true)
    await write("See you there")
    await page.press("Copy")
    expect(copy).toHaveBeenCalledWith("See you there")
  })

  test("a group names no one person to send to", async () => {
    await show("card", only([club]))
    await openRow("Boat club")
    expect(page.text()).toContain(
      "This is a group. Copy the text and send it yourself."
    )
    expect(page.text()).not.toContain("To +1")
    expect(page.find(SEND)).toHaveLength(0)
    expect(page.find("Copy")).toHaveLength(1)
  })

  test("full size has the summary, what is wrong with it, and how many are unanswered", async () => {
    await show(
      "full",
      only([
        {
          ...mira,
          brief: brief("Hall", "The hall is booked.", {
            injectionSuspected: true,
            outOfDate: true,
          }),
        },
      ])
    )
    expect(row("Mira Holt").getAttribute("aria-expanded")).toBe("true")
    const pane = page.el().querySelector('[role="region"]')?.textContent
    expect(pane).toContain("4 messages, 2 unanswered")
    expect(pane).toContain("The hall is booked.")
    expect(pane).toContain("A newer message came after this was written.")
    expect(pane).toContain("Possible injection")
    expect(page.find("Not important: Mira Holt")).toHaveLength(1)
  })

  test("an owed reply in a group goes by the group's name, and marks none of its people", async () => {
    const group = { ...club, asks: true, obligationId: 31, drafts: 1 }
    await show(
      "full",
      withTexts([group], {
        [LIST]: {
          ...emptyList,
          needsReply: [
            {
              ...text,
              row: { ...text.row, chat: group.chat },
              copyOnly: "group",
            },
          ],
        },
        [PREPARED]: {
          replies: [
            preparedFor(31, {
              preparation: { ...preparation, to: null, copyOnly: "group" },
            }),
          ],
        },
      })
    )
    expect(people()).toEqual(["Boat club"])
    expect(field().value).toBe(YES)
    expect(page.find(SEND)).toHaveLength(0)
    expect(page.find("Copy")).toHaveLength(1)
    expect(page.text()).not.toContain("Not important")
  })

  test("an address that names one of its texts opens it", async () => {
    serve(only([mira, club]))
    await page.show(
      <RepliesThing params={{ doc: mira.documentId }} size="card" />
    )
    expect(row("Mira Holt").getAttribute("aria-expanded")).toBe("true")
  })
})

describe("Clear", () => {
  const cleared = (server: ReturnType<typeof serve>) =>
    server.to(CLEAR).map(({ body }) => body)
  /** A conversation as the list on the screen has it. */
  const seen = ({ chat, seen }: Waiting) => ({ chat, seen })

  test("takes one off the list, says so, and Undo brings it back", async () => {
    const server = await show("card", sorting([mira, club]))
    await page.press("Clear: Mira Holt")
    await page.settle()
    expect(people()).toEqual(["Boat club"])
    expect(page.text()).toContain("Mira Holt cleared.")
    await page.press("Undo")
    await page.settle()
    expect(people()).toEqual(["Mira Holt", "Boat club"])
    expect(page.text()).not.toContain("cleared.")
    expect(cleared(server)).toEqual([
      { chats: [seen(mira)], cleared: true },
      { chats: [mira.chat], cleared: false },
    ])
  })

  test("an owed text is cleared too, in place of Done", async () => {
    const server = await show("card", sorting([averyText], mailList))
    await openRow("Avery Quinn")
    expect(page.find("Done")).toHaveLength(0)
    await page.press("Clear")
    await page.settle()
    expect(people()).toEqual(["Kai Mercer", "Harbor Marina"])
    expect(page.title()).toBe("2 people wait for a reply")
    expect(cleared(server)).toEqual([
      { chats: [seen(averyText)], cleared: true },
    ])
    expect(
      server.asked.filter(({ path }) => path.includes("/obligations/"))
    ).toEqual([])
    await page.press("Undo")
    await page.settle()
    expect(people()).toContain("Avery Quinn")
  })

  test("several go with one tap, and one Undo brings all of them back", async () => {
    const server = await show("card", sorting(all, mailList))
    await page.press("Select texts")
    // Every text, and no mail.
    expect(choices().map((box) => box.dataset["textChoice"])).toEqual(
      [stranger, averyText, mira, club].map(({ chat }) => chat)
    )
    expect(page.get("Clear").hasAttribute("disabled")).toBe(true)
    await choose(mira.chat)
    await choose(club.chat)
    await choose(stranger.chat)
    await choose(club.chat)
    await page.press("Clear 2")
    await page.settle()
    expect(cleared(server)).toEqual([
      { chats: [seen(stranger), seen(mira)], cleared: true },
    ])
    expect(page.text()).toContain("2 cleared.")
    expect(choices()).toEqual([])
    expect(people()).toEqual([
      "Kai Mercer",
      "Harbor Marina",
      "Avery Quinn",
      "Boat club",
    ])
    await page.press("Undo")
    await page.settle()
    expect(people()).toContain("Mira Holt")
    expect(people()).toContain(STRANGER)
  })

  test("All takes every one, and Cancel or Escape takes none", async () => {
    const server = await show("full", sorting([mira, club]))
    await page.press("Select texts")
    expect(document.activeElement).toBe(choices()[0])
    await page.press("All 2")
    await page.press("Cancel")
    expect(people()).toEqual(["Mira Holt", "Boat club"])
    await page.press("Select texts")
    expect((await page.key("Escape")).defaultPrevented).toBe(true)
    expect(choices()).toEqual([])
    expect(server.to(CLEAR)).toEqual([])
    await page.press("Select texts")
    await page.press("All 2")
    await page.press("Clear 2")
    await page.settle()
    expect(cleared(server)).toEqual([
      { chats: [seen(mira), seen(club)], cleared: true },
    ])
    expect(rows()).toEqual([])
    expect(page.text()).toContain("2 cleared.")
  })

  test("a clear that fails puts the rows back and says so", async () => {
    let answer: (value: unknown) => void = () => undefined
    await show(
      "card",
      only([mira, club], {
        [CLEAR]: () => new Promise((resolve) => (answer = resolve)),
      })
    )
    await page.press("Select texts")
    await page.press("All 2")
    await page.press("Clear 2")
    expect(rows()).toEqual([])
    answer(refusal("internal", 500))
    await page.settle()
    expect(people()).toEqual(["Mira Holt", "Boat club"])
    expect(page.alert()).toBe("That did not work. Nothing was cleared.")
    expect(page.find("Undo")).toHaveLength(0)
  })

  test("one core left out is not counted", async () => {
    await show(
      "card",
      only([mira, club], {
        [CLEAR]: { chats: [mira.chat], cleared: true },
      })
    )
    await page.press("Select texts")
    await page.press("All 2")
    await page.press("Clear 2")
    await page.settle()
    expect(page.text()).toContain("Mira Holt cleared.")
    expect(people()).toContain("Boat club")
  })

  test("an Undo that fails can be pressed again", async () => {
    const routes = sorting([mira])
    let down = true
    await show("card", {
      ...routes,
      [CLEAR]: (asked: Asked) =>
        down && !(asked.body as { cleared: boolean }).cleared
          ? NETWORK_DOWN
          : (routes[CLEAR] as (asked: Asked) => unknown)(asked),
    })
    await page.press("Clear: Mira Holt")
    await page.settle()
    await page.press("Undo")
    expect(page.alert()).toBe("Can't reach eido. Try again.")
    expect(rows()).toEqual([])
    down = false
    await page.press("Undo")
    await page.settle()
    expect(people()).toEqual(["Mira Holt"])
  })

  test("a newer text brings the conversation back", async () => {
    let texts = [mira]
    await show("card", {
      ...only([]),
      [TEXTS]: () => waitingTexts(texts),
    })
    // Core lists it no more once it is cleared.
    texts = []
    await page.press("Clear: Mira Holt")
    await page.settle()
    expect(rows()).toEqual([])
    texts = [
      { ...mira, newestAt: on(22), brief: brief("Hall", "The hall is off.") },
    ]
    await page.comeBack()
    expect(names()).toEqual(["Mira HoltHall: The hall is off.by text, today"])
  })

  test("m clears the row in hand and goes on to the next one", async () => {
    const server = await show("card", sorting([mira, club]))
    await page.key("j")
    await page.key("m")
    await page.settle()
    expect(cleared(server)).toEqual([{ chats: [seen(mira)], cleared: true }])
    expect(document.activeElement).toBe(row("Boat club"))
  })

  test("says that Messages stays as it is, wherever it can be pressed", async () => {
    await show("card", only([mira, club]))
    expect(page.find("What Clear does")).toHaveLength(1)
    await openRow("Mira Holt")
    expect(page.find("What Clear does")).toHaveLength(2)
    await page.press("Select texts")
    expect(page.find("What Clear does")).toHaveLength(1)
    await page.press("What Clear does")
    expect(document.body.textContent).toContain(
      "Messages itself does not change."
    )
  })

  test("with the Mac away nothing can be cleared", async () => {
    const server = serve({
      ...only([mira, club]),
      "GET /healthz": NETWORK_DOWN,
    })
    await page.show(
      <ReachabilityProvider>
        <RepliesView size="card" now={NOW} />
      </ReachabilityProvider>
    )
    await page.settle()
    expect(page.get("Clear: Mira Holt").title).toBe("Unavailable offline")
    await page.key("j")
    await page.key("m")
    await page.press("Select texts")
    await page.press("All 2")
    expect(page.get("Clear 2").hasAttribute("disabled")).toBe(true)
    expect(server.to(CLEAR)).toEqual([])
  })
})

describe("who a conversation is with", () => {
  const crew = (names: (string | null)[], title: string | null = null) => ({
    ...club,
    title,
    people: names.map((name, index) => ({
      handle: `+1555012${String(index)}`,
      name,
    })),
  })
  test.each([
    ["a name", mira, "Mira Holt"],
    ["a number without one", stranger, STRANGER],
    ["the group's own name", club, "Boat club"],
    ["its people", crew(["Ada", null, "Bo"]), "Ada, +15550121, Bo"],
    ["not all of many", crew(["A", "B", "C", "D", "E"]), "A, B, C, 2 more"],
    ["nobody known", crew([]), "Group"],
  ])("%s", (_what, conversation, name) => {
    expect(textName(conversation)).toBe(name)
  })
})

describe("a conversation is in one list only, by its id", () => {
  test("not by who wrote last or when", () => {
    const { people, quiet } = joinTexts(
      [],
      [
        personRow(
          { ...mira, newestAt: on(1), people: club.people },
          "Its newest"
        ),
        personRow({ ...mira, chat: "SMS;-;+15550108" }, "Same person and time"),
        mailList.people[0] ?? personRow(club, "No mail"),
      ],
      [mira],
      { loose: true }
    )
    expect(quiet.map(({ newest }) => newest)).toEqual(["Its newest"])
    expect(people.map(({ subject }) => subject)).toEqual([
      "Same person and time",
      "Photos from the weekend",
    ])
  })

  test("also when only the mail list knows by now that a reply is owed", () => {
    const joined = joinTexts(
      [waiterOf(text, new Map())],
      [],
      [{ ...averyText, obligationId: null }],
      { loose: true }
    )
    expect(joined.waiters).toMatchObject([
      { obligationId: 31, text: { chat: averyText.chat } },
    ])
    expect([...joined.asking, ...joined.quiet]).toEqual([])
  })
})
