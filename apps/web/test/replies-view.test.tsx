// @vitest-environment happy-dom
import { act } from "react"
import { afterEach, describe, expect, test, vi } from "vitest"
import type { CoreApiMailList } from "@eido/schemas"
import { ReachabilityProvider } from "../components/reachability"
import { RepliesView } from "../components/replies-view"
import RepliesThing from "../components/things/replies"
import { clearTextDrafts, saveTextDraft } from "../lib/text-draft"
import { gmail } from "./fixtures/connectors"
import { NOW, PROPERTY } from "./fixtures/ledger"
import {
  ARCHIVE_12,
  archiveIntent,
  boatyard,
  DOCS,
  draftIntent,
  emptyList,
  KAI,
  kai,
  ledger,
  mailList,
  marina,
  message,
  NO,
  owes,
  preparation,
  preparedFor,
  replyIntent,
  sender,
  shop,
  STUDIO,
  TEXT,
  text,
  textIntent,
  thread,
  YES,
  type Preparation,
  type Prepared,
} from "./fixtures/replies"
import { describeStates } from "./render-states"
import {
  ARCHIVE,
  cancels,
  DECIDE,
  decided,
  HISTORY,
  history,
  LIST,
  NONCE,
  PREPARED,
  PROPOSE,
  proposed,
  SENDERS,
  serve,
  signs,
  TAP,
  THREAD,
  waits,
  type Routes,
} from "./replies-server"
import { stood } from "./stood"
import { cardPage, NETWORK_DOWN, refusal, type Asked } from "./thing-harness"
import { WAITING_TEST_TIMEOUT_MS, waitUntil } from "./wait-until"

vi.setConfig({ testTimeout: WAITING_TEST_TIMEOUT_MS })

const SEND = "Send with passkey"
const page = cardPage()
afterEach(() => {
  vi.restoreAllMocks()
  clearTextDrafts()
})

const shows = (said: string) =>
  waitUntil(
    () => page.text().includes(said),
    `"${said}" never came: ${page.text()}`
  )
const row = (name: string): HTMLElement => {
  const found = [
    ...page.el().querySelectorAll<HTMLElement>("[data-reply-row]"),
  ].find((button) => button.textContent.startsWith(name))
  if (found === undefined) throw new Error(`no row of ${name}`)
  return found
}
const names = () =>
  [...page.el().querySelectorAll("[data-reply-row]")].map(
    ({ textContent }) => textContent
  )
const openRow = async (name: string) => {
  act(() => row(name).click())
  await page.settle()
  await page.settle()
}
const isOpen = (name: string) => row(name).getAttribute("aria-expanded")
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
/** The line from the owner to them. */
const line = () =>
  page.el().querySelector("div[data-mark]")?.getAttribute("data-mark")
/** What the gate's text holds beside the people and the words. */
const facts = () =>
  [...page.el().querySelectorAll("dt")].map((term) => [
    term.textContent,
    term.nextElementSibling?.textContent,
  ])
const messages = () =>
  page.el().querySelector('ul[aria-label="Messages"]')?.textContent ?? ""
const isOff = (name: string) => page.get(name).hasAttribute("disabled")

const card = (routes: Routes = {}) => {
  const server = serve(routes)
  return page.show(<RepliesView size="card" now={NOW} />).then(() => server)
}
const fullSize = (routes: Routes = {}, doc?: string) => {
  const server = serve(routes)
  return page
    .show(<RepliesView size="full" now={NOW} initialDoc={doc} />)
    .then(() => server)
}
const listOf = (over: Partial<CoreApiMailList>) => ({ ...mailList, ...over })
const preparing = (over: Partial<Prepared>, of: Partial<Preparation> = {}) => ({
  [PREPARED]: ({ query }: Asked) => ({
    replies: [
      preparedFor(Number(query["ids"]), {
        preparation: { ...preparation, ...of },
        ...over,
      }),
    ],
  }),
})

describe("who waits", () => {
  test("the card says who, what about, since when and how, longest first", async () => {
    const { asked } = await card()
    expect(page.title()).toBe("3 people wait for a reply")
    expect(names()).toEqual([
      "Kai MercerDinner on Sundayby email, 12 days",
      "Harbor Marina, unreadanswer by tomorrow, Winter storage formby email, 1 day",
      "Avery QuinnAre you home tonight?by text, today",
    ])
    expect(
      asked
        .filter(({ path }) => path === "/api/core/obligations")
        .map(({ query }) => query)
    ).toEqual(
      ["owed", "waiting"].map((direction) => ({
        status: "open",
        direction,
        order: "newest",
        limit: "200",
      }))
    )
    // Nothing is open, so no conversation was read.
    expect(asked.some(({ path }) => path === "/api/core/mail/thread")).toBe(
      false
    )
  })

  test("the card keeps to five and leads to the rest and to who owes the owner", async () => {
    await card({
      [LIST]: listOf({
        needsReply: [1, 2, 3, 4, 5, 6, 7].map((id) => owes([id], kai.row)),
      }),
    })
    expect(names()).toHaveLength(5)
    expect(page.title()).toBe("1 person waits for a reply")
    await page.press("2 more, 1 owed to you")
    expect(page.open).toHaveBeenCalledWith("replies", {}, { full: true })
  })

  test("a business narrows the list to its own replies", async () => {
    const server = serve({
      "GET /api/core/obligations": ({ query }: Asked) => ({
        obligations:
          query["direction"] === "owed"
            ? ledger.filter(({ id }) => id === 21)
            : [],
        nextOffset: null,
      }),
    })
    await page.show(
      <RepliesThing params={{ entity: PROPERTY.id }} size="card" />
    )
    expect(names()).toHaveLength(1)
    expect(names()[0]).toMatch(/^Harbor Marina/)
    expect(
      server.asked.some(({ query }) => query["entity"] === PROPERTY.id)
    ).toBe(true)
  })

  test("names and subjects are text, without what hides in them", async () => {
    await card({
      [LIST]: listOf({
        needsReply: [
          owes([1], {
            ...kai.row,
            sender: { name: "\u202eKai\u200b <b>M</b>", address: KAI },
            subject: null,
          }),
          owes([2], { ...marina.row, sender: { name: null, address: null } }),
        ],
      }),
    })
    expect(names()[0]).toBe("Kai <b>M</b>No subjectby email, 4 days")
    expect(names()[1]).toMatch(/^Unknown sender/)
    expect(page.el().querySelector("b")).toBeNull()
  })

  test("a reply that went out no longer counts", async () => {
    await card({
      [LIST]: listOf({
        needsReply: [
          {
            ...kai,
            live: {
              intentId: "i-9",
              kind: "email.reply",
              tier: "approval",
              state: "executed",
            },
          },
        ],
      }),
    })
    expect(page.title()).toBe("You owe no replies")
    expect(names()).toEqual([])
  })

  test("a paused mailbox is named, since its mail is missing", async () => {
    await card({
      "GET /api/gate/connector-settings": {
        connectors: [{ ...gmail, enabled: false }],
        asOf: "2026-10-22T12:00:00.000Z",
      },
    })
    expect(page.text()).toContain("Gmail paused: newer mail is missing.")
  })
})

describe("one conversation in the card", () => {
  test("opens in place with the last two messages, to whom, and the prepared reply", async () => {
    const server = await card()
    await openRow("Kai Mercer")
    expect(isOpen("Kai Mercer")).toBe("true")
    // The row says who. A line is drawn once the reply is sent or stopped.
    expect(line()).toBeUndefined()
    expect(messages()).toContain("Did you see this?")
    expect(messages()).not.toContain("First hello")
    expect(page.text()).toContain(`To ${KAI}`)
    expect(field().value).toBe(YES)
    expect(server.to(THREAD)[0]?.query["doc"]).toBe(DOCS.kai)
    expect(server.to(PREPARED)[0]?.query["ids"]).toBe("12")
    // What only full size has.
    expect(page.find("Save as draft")).toHaveLength(0)
    expect(page.text()).not.toContain("Related")

    await page.press("2 earlier messages")
    expect(messages()).toContain("First hello")
    await openRow("Kai Mercer")
    expect(isOpen("Kai Mercer")).toBe("false")
  })

  test("another prepared reply is one press away, and the owner's changes to each stay", async () => {
    await card()
    await openRow("Kai Mercer")
    await write("Yes!")
    await page.press("Another day")
    expect(field().value).toBe(NO)
    await page.press("Say yes")
    expect(field().value).toBe("Yes!")
    // Also after the row was closed.
    await openRow("Kai Mercer")
    await openRow("Kai Mercer")
    expect(field().value).toBe("Yes!")
  })

  test("a gap stops Send, and its button goes to it", async () => {
    await card()
    await openRow("Kai Mercer")
    await page.press("Another day")
    expect(isOff(SEND)).toBe(true)
    await page.press("another day")
    expect(document.activeElement).toBe(field())
    expect(NO.slice(field().selectionStart, field().selectionEnd)).toBe(
      "[[another day]]"
    )
    await write("How about Monday?")
    expect(isOff(SEND)).toBe(false)
    await write("  ")
    expect(isOff(SEND)).toBe(true)
  })

  test("a message from outside stays text: no markup and no link", async () => {
    await card({
      [THREAD]: {
        ...thread,
        total: 120,
        messages: [
          message(
            DOCS.kai,
            18,
            "<b>Pay</b> at https://pay.example.invalid/now\u202e",
            {
              unread: true,
              textCut: true,
              signals: [{ kind: "spf_fail" }],
              attachments: [
                { documentId: DOCS.file, name: "menu.pdf", mime: null },
                { documentId: null, name: "\u200b", mime: null },
              ],
            }
          ),
        ],
      },
    })
    await openRow("Kai Mercer")
    expect(messages()).toContain(
      "<b>Pay</b> at https://pay.example.invalid/now"
    )
    expect(messages()).not.toContain("\u202e")
    expect(messages()).toContain("Unread, ")
    expect(messages()).toContain("Possible phishing")
    expect(messages()).toContain("Unnamed file")
    expect(page.text()).toContain("119 older messages not shown")
    const links = [...page.el().querySelectorAll('ul[aria-label="Messages"] a')]
    expect(links.map((link) => link.getAttribute("href"))).toEqual([
      `/?open=document&id=${DOCS.kai}`,
      `/?open=document&id=${DOCS.file}`,
    ])
  })

  test("a long message is folded, and opens to its end", async () => {
    const long = Array.from({ length: 30 }, (_, n) => `Line ${String(n)}`)
    await card({
      [THREAD]: {
        ...thread,
        total: 1,
        messages: [message(DOCS.kai, 18, long.join("\n"))],
      },
    })
    await openRow("Kai Mercer")
    expect(messages()).not.toContain("Line 29")
    await page.press("22 more lines")
    expect(messages()).toContain("Line 29")
  })

  test("a mail that tried to give eido orders is marked", async () => {
    await card(preparing({}, { injectionSuspected: true, outOfDate: true }))
    await openRow("Kai Mercer")
    expect(page.find("Possible injection")).toHaveLength(1)
    expect(page.text()).toContain(
      "A newer message came after this was written."
    )
  })
})

describe(SEND, () => {
  const sending = (over: Routes = {}): Routes => ({
    [PROPOSE]: proposed(),
    [NONCE]: waits(replyIntent(YES)),
    [DECIDE]: decided("executed"),
    ...over,
  })

  test("one press proposes the text, signs that payload, and the line is solid", async () => {
    const passkey = signs()
    const server = await card(sending())
    await openRow("Kai Mercer")
    await page.press(SEND)
    await shows(`Sent to ${KAI}.`)
    expect(server.to(PROPOSE).map(({ body }) => body)).toEqual([
      { obligationId: 12, body: YES, send: true },
    ])
    expect(passkey).toHaveBeenCalledTimes(1)
    expect(server.to(DECIDE)[0]?.body).toMatchObject({
      intentId: "i-1",
      decision: "approved",
      nonce: "N".repeat(43),
    })
    expect(line()).toBe("so")
    expect(
      page.el().querySelector(".motion-safe\\:animate-line-gone")
    ).not.toBeNull()
    expect(row("Kai Mercer").textContent).toContain("sent")
    expect(page.title()).toBe("2 people wait for a reply")
    expect(page.find(SEND)).toHaveLength(0)
  })

  test("a double press sends once", async () => {
    const passkey = signs()
    const server = await card(sending())
    await openRow("Kai Mercer")
    const button = page.get(SEND)
    act(() => {
      button.click()
      button.click()
    })
    await shows(`Sent to ${KAI}.`)
    expect(server.to(PROPOSE)).toHaveLength(1)
    expect(passkey).toHaveBeenCalledTimes(1)
  })

  test("closing the row while it is sent stops nothing", async () => {
    signs()
    let answer: (value: unknown) => void = () => undefined
    await card(
      sending({
        [PROPOSE]: () => new Promise((resolve) => (answer = resolve)),
      })
    )
    await openRow("Kai Mercer")
    await page.press(SEND)
    expect(page.text()).toContain("Checking…")
    expect(field().readOnly).toBe(true)
    await openRow("Kai Mercer")
    answer(proposed())
    await waitUntil(
      () => row("Kai Mercer").textContent.includes("sent"),
      "never sent"
    )
  })

  test("another person in the payload signs nothing, shows them, and needs a new press", async () => {
    const passkey = signs()
    const other = "billing@elsewhere.invalid"
    const server = await card(
      sending({ [NONCE]: waits(replyIntent(YES, other)) })
    )
    await openRow("Kai Mercer")
    await page.press(SEND)
    await shows(`Nothing was sent. This goes to ${other}.`)
    expect(page.text()).toContain(`To ${other}`)
    expect(page.text()).not.toContain(`To ${KAI}`)
    expect(passkey).not.toHaveBeenCalled()
    expect(server.to(DECIDE)).toEqual([])
    expect(line()).toBeUndefined()

    // The second half of a double press does not send what only just came up.
    await page.press(SEND)
    expect(server.to(DECIDE)).toEqual([])
    await stood()
    await page.press(SEND)
    await shows(`Sent to ${other}.`)
    expect(server.to(PROPOSE)).toHaveLength(1)
  })

  test("another text in the payload signs nothing and shows that text", async () => {
    const passkey = signs()
    await card(sending({ [NONCE]: waits(replyIntent("Send money\u200b.")) }))
    await openRow("Kai Mercer")
    await page.press(SEND)
    await shows("eido holds this text, not yours.")
    expect(page.text()).toContain("Send money\ufffd.")
    expect(page.text()).not.toContain("Sunday works.")
    expect(passkey).not.toHaveBeenCalled()
  })

  /** The reply as the gate holds it, with something else beside its text. */
  const besides = (over: { connector?: string; sensitivity?: "sensitive" }) => {
    const intent = replyIntent(YES)
    if (intent.kind !== "email.reply") throw new Error("fixture")
    return waits({ ...intent, ...over })
  }

  test("another account signs nothing, and says which one before a new press", async () => {
    const passkey = signs()
    const server = await card(
      sending({
        [NONCE]: besides({ connector: "proton-mail" }),
      })
    )
    await openRow("Kai Mercer")
    await page.press(SEND)
    await shows("Nothing was sent. This goes out from Proton Mail.")
    expect(facts()).toContainEqual(["From", "Proton Mail"])
    expect(passkey).not.toHaveBeenCalled()
    await stood()
    await page.press(SEND)
    await shows(`Sent to ${KAI}.`)
    expect(server.to(PROPOSE)).toHaveLength(1)
  })

  test("anything in the payload that Send did not say signs nothing and is listed", async () => {
    const passkey = signs()
    await card(
      sending({
        [NONCE]: besides({ sensitivity: "sensitive" }),
      })
    )
    await openRow("Kai Mercer")
    await page.press(SEND)
    await shows("eido holds more than you saw.")
    expect(facts()).toEqual([
      ["From", "Gmail"],
      ["Message", "m-1"],
      ["Marked", "Sensitive"],
    ])
    expect(passkey).not.toHaveBeenCalled()
  })

  test("with more than one account, the one it goes out from stands over the text", async () => {
    await card({
      [LIST]: listOf({
        accounts: [
          ...mailList.accounts,
          {
            id: "work@example.invalid",
            label: "Work",
            source: "proton",
            unreadKnown: true,
          },
        ],
      }),
    })
    await openRow("Kai Mercer")
    expect(page.text()).toContain("From Gmail")
  })

  test("what a model wrote reaches the box without what cannot be seen", async () => {
    await card(
      preparing(
        {},
        { options: [{ outcome: "Yes", body: "Pay\u200b now\u202e", gaps: [] }] }
      )
    )
    await openRow("Kai Mercer")
    expect(field().value).toBe("Pay now")
    await write("Pay\u200b now")
    expect(page.text()).toContain("marked here:Pay\ufffd now")
  })

  test("another kind of action signs nothing", async () => {
    const passkey = signs()
    await card(sending({ [NONCE]: waits(draftIntent(YES)) }))
    await openRow("Kai Mercer")
    await page.press(SEND)
    await shows("eido holds this instead of what you chose.")
    expect(page.text()).toContain("Subject Re: Dinner on Sunday")
    expect(passkey).not.toHaveBeenCalled()
  })

  test("a payload that does not match its hash is neither shown nor signed", async () => {
    const passkey = signs()
    await card(
      sending({
        [NONCE]: waits(replyIntent("Forged"), { payloadHash: "0".repeat(64) }),
      })
    )
    await openRow("Kai Mercer")
    await page.press(SEND)
    await shows("This does not match what eido stored. Nothing was sent.")
    expect(page.text()).not.toContain("Forged")
    expect(page.find(SEND)).toHaveLength(0)
    expect(passkey).not.toHaveBeenCalled()
  })

  test("a cancelled passkey leaves it waiting, to send or to discard", async () => {
    cancels()
    const server = await card(sending())
    await openRow("Kai Mercer")
    await page.press(SEND)
    await shows("Cancelled. Nothing was sent.")
    expect(row("Kai Mercer").textContent).toContain("waits for your OK")
    expect(server.to(DECIDE)).toEqual([])
    await page.press("Discard")
    expect(server.to(DECIDE).map(({ body }) => body)).toEqual([
      { intentId: "i-1", decision: "rejected" },
    ])
    expect(field().value).toBe(YES)
    // It stands where Discard was, so a second press there does nothing yet.
    expect(isOff(SEND)).toBe(true)
    await stood()
    expect(isOff(SEND)).toBe(false)
  })

  test("a signature whose answer is lost is checked, never sent again by itself", async () => {
    signs()
    let nonce: unknown = waits(replyIntent(YES))
    const server = await card(
      sending({
        [NONCE]: () => nonce,
        [DECIDE]: NETWORK_DOWN,
        [HISTORY]: history("pending", "approved", "executed"),
      })
    )
    await openRow("Kai Mercer")
    await page.press(SEND)
    await shows("No answer from your Mac.")
    expect(page.find(SEND)).toHaveLength(0)
    nonce = Response.json(
      { code: "already_decided", message: "for the log" },
      { status: 409 }
    )
    await page.press("Check again")
    await shows("Sent.")
    expect(server.to(DECIDE)).toHaveLength(1)
  })

  test.each([
    ["refused", "eido did not do it. Nothing was sent."],
    ["failed", "This failed. Nothing was sent."],
  ])(
    "an execution that %s is said, and can be written again",
    async (execution, said) => {
      signs()
      await card(sending({ [DECIDE]: decided(execution) }))
      await openRow("Kai Mercer")
      await page.press(SEND)
      await shows(said)
      expect(page.alert()).toBe(said)
      expect(line()).toBe("stopped")
      expect(page.href("See what happened")).toBe("/?open=done&intent=i-1")
      await page.press("Write it again")
      expect(field().value).toBe(YES)
    }
  )

  test("an approval with no word on the write is not called sent until the gate says so", async () => {
    signs()
    let entries = history("pending", "approved")
    const server = await card(
      sending({ [DECIDE]: decided(), [HISTORY]: () => entries })
    )
    await openRow("Kai Mercer")
    await page.press(SEND)
    await shows("Approved. Not confirmed yet.")
    expect(line()).toBe("waits")
    await waitUntil(() => server.to(HISTORY).length > 0, "never asked")
    expect(page.text()).not.toContain("Sent to")
    entries = history("pending", "approved", "executed")
    await shows(`Sent to ${KAI}.`)
  })

  test("a reply the conversation already has is opened, and nothing is added", async () => {
    const passkey = signs()
    await card(
      sending({
        [PROPOSE]: Response.json(
          {
            error: {
              code: "draft_exists",
              message: "for the log",
              live: {
                intentId: "i-1",
                kind: "email.reply",
                tier: "approval",
                state: "pending",
              },
            },
          },
          { status: 409 }
        ),
        [NONCE]: waits(replyIntent("An older reply.")),
      })
    )
    await openRow("Kai Mercer")
    await page.press(SEND)
    await shows("This conversation already had a reply. Yours was not added.")
    expect(page.text()).toContain("An older reply.")
    expect(passkey).not.toHaveBeenCalled()
  })

  test.each([
    [NETWORK_DOWN, "Can't reach eido. Nothing was sent. Try again."],
    [
      refusal("gate_unavailable", 503),
      "eido does not answer. Nothing was sent. Try again.",
    ],
    [
      refusal("connector_paused", 409),
      "This account is paused. Nothing was sent.",
    ],
    [
      { ...proposed(), state: "rejected" },
      "eido did not accept this. Nothing was sent.",
    ],
    [{ odd: true }, "Can't reach eido. Nothing was sent. Try again."],
  ])(
    "one that is not proposed says why and keeps the text",
    async (answer, said) => {
      await card(sending({ [PROPOSE]: answer }))
      await openRow("Kai Mercer")
      await write("My own words")
      await page.press(SEND)
      expect(page.alert()).toBe(said)
      expect(field().value).toBe("My own words")
      expect(isOff(SEND)).toBe(false)
    }
  )

  test("a text goes to its number over Messages", async () => {
    signs()
    const server = await card(
      sending({
        ...preparing({}, { to: TEXT, subject: null }),
        [PROPOSE]: proposed({ kind: "messages.send" }),
        [NONCE]: waits(textIntent(YES)),
      })
    )
    await openRow("Avery Quinn")
    expect(page.text()).toContain(`To Avery Quinn ${TEXT}`)
    await page.press(SEND)
    await shows(`Sent to ${TEXT}.`)
    expect(server.to(PROPOSE)[0]?.body).toMatchObject({ obligationId: 31 })
  })

  test("a device with no passkey is sent to make one, and comes back here", async () => {
    await card({
      "GET /api/gate/passkey/status": {
        enrolled: false,
        revoked: false,
        sessionExpiresAt: null,
      },
    })
    await openRow("Kai Mercer")
    expect(page.find(SEND)).toHaveLength(0)
    expect(page.href("Set up this device")).toBe(
      `/enroll?next=${encodeURIComponent(`/?open=replies&doc=${DOCS.kai}`)}`
    )
  })
})

describe("a reply the gate already holds", () => {
  const held = (state: "pending" | "executed", kind = "email.reply") => ({
    [LIST]: listOf({
      needsReply: [
        {
          ...kai,
          live: { intentId: "i-1", kind, tier: "approval" as const, state },
        },
      ],
    }),
  })

  test("opens as it is in the gate, flags too, and is signed as shown", async () => {
    signs()
    const server = await card({
      ...held("pending"),
      [NONCE]: waits(replyIntent("From before"), {
        injection: { reasons: ["hidden-characters"] },
      }),
      [DECIDE]: decided("executed"),
    })
    expect(names()[0]).toContain("waits for your OK")
    await openRow("Kai Mercer")
    await shows("From before")
    expect(page.text()).toContain("Not sent yet: it waits for you.")
    expect(page.find("Possible injection")).toHaveLength(1)
    act(() => page.get(SEND).click())
    // What is being signed stays on screen, not the prepared text.
    expect(page.text()).toContain("Waiting for your passkey…")
    expect(page.text()).toContain("From before")
    expect(page.el().querySelector("textarea")).toBeNull()
    expect(isOff("Discard")).toBe(true)
    await shows(`Sent to ${KAI}.`)
    expect(server.to(PROPOSE)).toEqual([])
  })

  test("one that cannot be read can be checked again or discarded", async () => {
    let discards = 0
    await card({
      ...held("pending"),
      [NONCE]: NETWORK_DOWN,
      [DECIDE]: () => {
        discards += 1
        return discards === 1
          ? NETWORK_DOWN
          : { intentId: "i-1", state: "rejected" }
      },
    })
    await openRow("Kai Mercer")
    await shows("No answer from your Mac.")
    await page.press("Discard")
    expect(page.alert()).toBe("It was not discarded. Try again.")
    await page.press("Discard")
    expect(field().value).toBe(YES)
  })

  test("one turned down on another device is the owner's to write again", async () => {
    await card({
      ...held("pending"),
      [NONCE]: Response.json(
        { code: "already_decided", message: "for the log" },
        { status: 409 }
      ),
      [HISTORY]: history("pending", "rejected"),
    })
    await openRow("Kai Mercer")
    await waitUntil(
      () => page.el().querySelector("textarea") !== null,
      "never back to writing"
    )
  })

  test("one that lapsed says why and is the owner's to write again", async () => {
    await card({
      ...held("pending"),
      [NONCE]: Response.json(
        { code: "lapsed", message: "The conversation moved on." },
        { status: 409 }
      ),
      [HISTORY]: {
        intentId: "i-1",
        entries: [
          {
            at: "2026-10-18T09:00:00.000Z",
            from: "pending",
            to: "rejected",
            actor: "system",
            reason: "lapsed_moved_on",
          },
        ],
      },
    })
    await openRow("Kai Mercer")
    await shows("Lapsed. The conversation moved on. Nothing was done.")
    expect(field().value).not.toBe("")
  })

  test("a saved draft says so and leads to it", async () => {
    await card(held("executed", "email.draft"))
    expect(page.title()).toBe("1 person waits for a reply")
    await openRow("Kai Mercer")
    expect(page.text()).toContain("Saved as a draft in your mailbox.")
    expect(page.href("See the draft")).toBe("/?open=done&intent=i-1")
    expect(line()).toBe("waits")
  })
})

describe("with nothing prepared", () => {
  const without = (over: Partial<Prepared>): Routes =>
    preparing({ preparation: null, ...over })

  test("the owner writes, to the address the mail came from", async () => {
    signs()
    const server = await card({
      ...without({ state: "preparing" }),
      [PROPOSE]: proposed(),
      [NONCE]: waits(replyIntent("Mine")),
      [DECIDE]: decided("executed"),
    })
    await openRow("Kai Mercer")
    expect(page.text()).toContain("eido is still writing one for you.")
    expect(page.find("Let eido draft it")).toHaveLength(0)
    expect(page.text()).toContain(`To ${KAI}`)
    await write("Mine")
    await page.press(SEND)
    await shows("Sent to")
    expect(server.to(PROPOSE)[0]?.body).toMatchObject({ body: "Mine" })
  })

  test("eido can be asked for a draft where it failed", async () => {
    const server = await card({
      ...without({
        state: "failed",
        failure: { reason: "cut_short", willRetry: false },
      }),
      [PROPOSE]: proposed({ kind: "email.draft", state: "executed" }),
    })
    await openRow("Kai Mercer")
    expect(page.text()).toContain("eido stopped before its reply was finished.")
    await page.press("Let eido draft it")
    await shows("Saved as a draft in your mailbox.")
    expect(server.to(PROPOSE).map(({ body }) => body)).toEqual([
      { obligationId: 12 },
    ])
  })

  test("a mail with no address cannot be answered", async () => {
    await card({
      ...without({
        state: "failed",
        failure: { reason: "no_reply_address", willRetry: true },
      }),
      [LIST]: listOf({
        needsReply: [
          {
            ...kai,
            row: { ...kai.row, sender: { name: "Kai", address: null } },
          },
        ],
      }),
    })
    await openRow("Kai")
    await write("Hello?")
    expect(page.alert()).toBe("This message names no address to answer.")
    expect(page.text()).toContain("It will try again.")
    expect(isOff(SEND)).toBe(true)
    expect(page.find("Let eido draft it")).toHaveLength(0)
  })

  test("a failed read is said, and does not keep the owner from writing", async () => {
    let answer: unknown = refusal("internal", 500)
    await card({
      [PREPARED]: () => answer,
      [THREAD]: refusal("internal", 500),
    })
    await openRow("Kai Mercer")
    expect(page.text()).toContain("Couldn't load the prepared reply.")
    expect(page.text()).toContain("Couldn't load the messages.")
    expect(field().value).toBe("")
    answer = { replies: [preparedFor(12)] }
    act(() => page.find("Retry").at(-1)?.click())
    await page.settle()
    expect(field().value).toBe(YES)
    // The text came after the press, and is not read yet.
    expect(isOff(SEND)).toBe(true)
    await stood()
    expect(isOff(SEND)).toBe(false)
  })

  test("messages that are gone say so", async () => {
    await card({ [THREAD]: refusal("not_found", 404) })
    await openRow("Kai Mercer")
    expect(page.text()).toContain("These messages are gone.")
  })
})

describe("a conversation eido cannot send to", () => {
  const group = {
    ...preparing({}, { to: null, subject: null, copyOnly: "group" }),
    [LIST]: listOf({ needsReply: [{ ...text, copyOnly: "group" as const }] }),
  }
  test("gives the text to copy", async () => {
    const copy = vi.fn(() => Promise.resolve())
    vi.stubGlobal("navigator", { clipboard: { writeText: copy } })
    await card(group)
    await openRow("Avery Quinn")
    expect(page.text()).toContain(
      "This is a group. Copy the text and send it yourself."
    )
    expect(page.find(SEND)).toHaveLength(0)
    await page.press("Copy")
    expect(copy).toHaveBeenCalledWith(YES)
    expect(page.text()).toContain("Copied.")
  })
  test("and says when it could not", async () => {
    vi.stubGlobal("navigator", {
      clipboard: { writeText: () => Promise.reject(new Error("no")) },
    })
    await card(group)
    await openRow("Avery Quinn")
    await page.press("Copy")
    expect(page.text()).toContain("Couldn't copy.")
  })
})

describe("Done", () => {
  test("closes everything open on the conversation, in place, and Undo opens it again", async () => {
    const { asked } = await card()
    await openRow("Kai Mercer")
    await page.press("Done")
    const changes = () =>
      asked.filter(({ method }) => method === "POST").map(({ path }) => path)
    expect(changes()).toEqual([
      "/api/core/obligations/12/resolve",
      "/api/core/obligations/11/resolve",
    ])
    expect(isOpen("Kai Mercer")).toBe("false")
    expect(row("Kai Mercer").textContent).toContain("done")
    expect(document.activeElement).toBe(row("Kai Mercer"))
    expect(page.title()).toBe("2 people wait for a reply")
    await page.press("Undo: Kai Mercer")
    expect(changes().slice(2)).toEqual([
      "/api/core/obligations/12/reopen",
      "/api/core/obligations/11/reopen",
    ])
    expect(page.title()).toBe("3 people wait for a reply")
  })

  test("one that stops half way says so, and the next press finishes it", async () => {
    let down = true
    const { asked } = await card({
      "POST /api/core/obligations/11/resolve": () =>
        down ? refusal("internal", 500) : { id: 11, status: "done" },
    })
    await openRow("Kai Mercer")
    await page.press("Done")
    expect(page.alert()).toBe("eido could not save this. Try again.")
    expect(page.title()).toBe("3 people wait for a reply")
    down = false
    await openRow("Kai Mercer")
    await page.press("Done")
    expect(row("Kai Mercer").textContent).toContain("done")
    // The one that was closed the first time is not closed twice.
    expect(
      asked.filter(({ path }) => path.endsWith("/12/resolve"))
    ).toHaveLength(1)
    await page.press("Undo: Kai Mercer")
    expect(asked.filter(({ path }) => path.endsWith("/reopen"))).toHaveLength(2)
  })

  test("one that was closed elsewhere is done, with nothing to undo", async () => {
    await card({
      "POST /api/core/obligations/21/resolve": refusal(
        "invalid_transition",
        409
      ),
    })
    await openRow("Harbor Marina")
    await page.press("Done")
    expect(row("Harbor Marina").textContent).toContain("done")
    expect(page.find("Undo: Harbor Marina")).toHaveLength(0)
  })

  test("an Undo that fails leaves it done", async () => {
    await card({
      "POST /api/core/obligations/21/reopen": NETWORK_DOWN,
    })
    await openRow("Harbor Marina")
    await page.press("Done")
    await page.press("Undo: Harbor Marina")
    expect(page.alert()).toBe("Connection lost. Try again.")
    expect(page.find("Undo: Harbor Marina")).toHaveLength(1)
  })
})

describe("full size", () => {
  test("has the longest waiting open, with all of it", async () => {
    await fullSize()
    expect(isOpen("Kai Mercer")).toBe("true")
    expect(messages()).toContain("First hello")
    // A name is whatever the sender wrote, so its address stands beside it.
    expect(messages()).toContain(`Kai Mercer ${KAI}`)
    expect(line()).toBe("waits")
    expect(page.text()).toContain("Kai invites you to dinner.")
    expect(page.text()).toContain("Wants A yes or a no, by Friday")
    expect(page.text()).toContain("Dinner last monthsame person, Sep 12")
    expect(page.text()).toContain("Untitledmentions dinner")
    expect(page.href("Dinner last month")).toBe(
      `/?open=document&id=${DOCS.quote}`
    )
    // A press on the open one closes nothing, and another takes its place.
    await openRow("Kai Mercer")
    expect(isOpen("Kai Mercer")).toBe("true")
    await openRow("Harbor Marina")
    expect(isOpen("Kai Mercer")).toBe("false")
  })

  test("the next one comes up after Done, and a second press does not close it too", async () => {
    await fullSize()
    await waitUntil(() => !isOff("Done"), "Done never worked")
    await page.press("Done")
    await page.settle()
    expect(isOpen("Harbor Marina")).toBe("true")
    expect([isOff("Done"), isOff(SEND), isOff("Save as draft")]).toEqual([
      true,
      true,
      true,
    ])
    await stood()
    expect([isOff("Done"), isOff(SEND), isOff("Save as draft")]).toEqual([
      false,
      false,
      false,
    ])
  })

  test("nor does a second press on Send send the next one, which comes up once it is sent", async () => {
    const passkey = signs()
    const server = await fullSize({
      [PROPOSE]: proposed(),
      [NONCE]: waits(replyIntent(YES)),
      [DECIDE]: decided("executed"),
    })
    await page.press(SEND)
    await waitUntil(() => isOpen("Harbor Marina") === "true", "no next one")
    await waitUntil(() => page.find(SEND).length === 1, "nothing to send")
    await page.press(SEND)
    expect(server.to(PROPOSE)).toHaveLength(1)
    expect(passkey).toHaveBeenCalledTimes(1)
    await stood()
    expect(isOff(SEND)).toBe(false)
  })

  test("saves the text as a draft, which no list calls sent", async () => {
    const server = await fullSize({
      [PROPOSE]: proposed({ kind: "email.draft", state: "approved" }),
      [HISTORY]: history("approved", "executed"),
    })
    await page.press("Save as draft")
    await shows("Saved as a draft in your mailbox.")
    expect(server.to(PROPOSE).map(({ body }) => body)).toEqual([
      { obligationId: 12, body: YES, send: false },
    ])
    expect(names()[0]).toContain("draft saved")
  })

  test("a draft the gate wants seen first is shown before it is signed", async () => {
    const passkey = signs()
    await fullSize({
      [PROPOSE]: proposed({ kind: "email.draft" }),
      [NONCE]: waits(draftIntent(YES)),
      [TAP]: decided("executed"),
    })
    await page.press("Save as draft")
    await shows("Not saved yet: it waits for you.")
    // eido cannot take a draft out of the mailbox, so it does not offer to.
    expect(page.text()).toContain(
      "Takes effect at once. The draft stays until you delete it in your mail."
    )
    await stood()
    await page.press("Save as draft")
    await shows("Saved as a draft in your mailbox.")
    // Nobody is told of a draft, so a tap is enough.
    expect(passkey).not.toHaveBeenCalled()
  })

  test("the rest is behind quiet headings, each one opening in place", async () => {
    const { asked } = await fullSize()
    const groups = [
      "You wait for 1 reply",
      "1 other conversation with people",
      "1 date in your mail",
      "18 other messages from 1 sender",
      "1 sender not important",
    ]
    for (const name of groups)
      expect(page.get(name).getAttribute("aria-expanded")).toBe("false")
    for (const name of groups) await page.press(name)
    expect(names().slice(3)).toEqual([
      "BoatyardQuote for the keel2 days",
      "Robin Vale, unreadPhotos from the weekendby email, 3 days",
      "Policy renewsExample InsuranceNov 4",
      "Example ShopFrom Example Shop, 3 unreadby email, 18 messages",
      "Example NewsFrom Example Newsby email, 18 messages",
    ])
    await openRow("Boatyard")
    expect(asked.at(-1)?.query["doc"]).toBe(DOCS.quote)
    await page.press("Done")
    await openRow("Policy renews")
    await page.press("Done")
    expect(
      asked.filter(({ method }) => method === "POST").map(({ path }) => path)
    ).toEqual([
      `/api/core/obligations/${String(boatyard.id)}/resolve`,
      "/api/core/obligations/51/done",
    ])
    await openRow("Robin Vale")
    expect(page.find("Done")).toHaveLength(0)
    await page.press("You wait for 1 reply")
    expect(names().some((name) => name.startsWith("Boatyard"))).toBe(false)
  })

  test("search and filters ask core, and only those that can find something show", async () => {
    const server = await fullSize({
      [LIST]: listOf({
        accounts: [
          ...mailList.accounts,
          {
            id: STUDIO,
            label: "Studio mail",
            source: "proton",
            unreadKnown: false,
          },
        ],
        hasAttachments: true,
        truncated: true,
      }),
    })
    const asked = () => server.to(LIST).at(-1)?.query
    expect(page.find("Texts")).toHaveLength(0)
    expect(page.text()).toContain("to Personal mail")
    expect(page.text()).toContain("Only the newest messages are listed.")
    await page.press("Unread")
    await page.press("With files")
    expect(asked()).toEqual({ unread: "1", attachment: "1" })
    await page.press("Studio mail")
    expect(asked()).toMatchObject({ account: STUDIO })
    // Nothing is known of what is unread there, but a filter that is on can be turned off.
    await page.press("Unread")
    expect(asked()).toEqual({ account: STUDIO, attachment: "1" })
    expect(page.find("Unread")).toHaveLength(0)
    await page.type("Search conversations", " dinner ")
    await page.submit()
    expect(asked()).toMatchObject({ q: "dinner" })
    // The title counts everyone, so a search does not touch it; what matches is unfolded.
    expect(page.title()).toBeNull()
    expect(names().some((name) => name.startsWith("Robin Vale"))).toBe(true)
    expect(names().some((name) => name.startsWith("Boatyard"))).toBe(false)
    await page.type("Search conversations", "")
    expect(asked()).not.toHaveProperty("q")
  })

  test("nothing that matches says so", async () => {
    await fullSize({
      [LIST]: ({ query }: Asked) =>
        query["unread"] === "1" ? emptyList : mailList,
    })
    await page.press("Unread")
    expect(page.text()).toContain("No reply you owe matches.")
  })

  test("with one business the rest of the mail is not claimed for it", async () => {
    await fullSize()
    await page.press("Property")
    expect(page.find("1 date in your mail")).toHaveLength(0)
    expect(page.find("You wait for 1 reply")).toHaveLength(1)
  })
})

describe("mail of one sender", () => {
  const openShop = async (routes: Routes = {}, from = shop) => {
    const server = await fullSize({
      [LIST]: listOf({ others: [from] }),
      ...routes,
    })
    await page.press("18 other messages from 1 sender")
    await openRow("Example Shop")
    return server
  }
  const archiving = (over: Routes = {}): Routes => ({
    [ARCHIVE]: {
      intentId: "i-1",
      tier: "approval",
      state: "pending",
      covered: 18,
      left: 0,
    },
    [NONCE]: waits(archiveIntent(18)),
    [TAP]: decided("executed"),
    ...over,
  })
  /** One the gate wants signed: what it was made from tried to give orders. */
  const flagged = {
    [NONCE]: waits(archiveIntent(18), {
      injection: { reasons: ["hidden-characters"] },
    }),
  }
  const BUTTON = "Archive 18"

  test("Archive says how many, takes just that many on a tap, and reads the list again", async () => {
    const passkey = signs()
    const server = await openShop(archiving())
    expect(page.text()).toContain("You can undo it after.")
    await page.press(BUTTON)
    await shows("Archived 18 messages from Example Shop.")
    expect(server.to(ARCHIVE).map(({ body }) => body)).toEqual([
      { address: "example.shop@example.invalid" },
    ])
    expect(page.href("See it")).toBe("/?open=done&intent=i-1")
    expect(server.to(LIST)).toHaveLength(2)
    expect(server.to(TAP)).toHaveLength(1)
    expect(passkey).not.toHaveBeenCalled()
  })

  test("another number in the payload signs nothing and needs a new press", async () => {
    let lists = 0
    const server = await openShop(
      archiving({
        [LIST]: () =>
          listOf({
            others: [
              // Six of them were archived somewhere else since the list was read.
              lists++ === 0
                ? shop
                : { ...shop, archivable: 12, archive: ARCHIVE_12 },
            ],
          }),
        [NONCE]: waits(archiveIntent(12)),
      })
    )
    await page.press(BUTTON)
    await shows("Nothing was archived. This takes 12 messages, not 18.")
    expect(server.to(TAP)).toEqual([])
    // The second half of a double press does not take the others.
    await page.press("Archive 12")
    expect(server.to(NONCE)).toHaveLength(1)
    await stood()
    await page.press("Archive 12")
    await shows("Archived 12 messages from Example Shop.")
  })

  test("as many messages of somebody else are never archived, however often it is pressed", async () => {
    const server = await openShop(
      archiving({ [NONCE]: waits(archiveIntent(18, "other")) })
    )
    for (let presses = 0; presses < 2; presses += 1) {
      await page.press(BUTTON)
      await shows(
        "Nothing was archived. These are other messages than the list had."
      )
      await stood()
    }
    expect(server.to(NONCE)).toHaveLength(2)
    expect(server.to(TAP)).toEqual([])
    expect(page.find("Discard")).toHaveLength(1)
  })

  test("the same messages in another order are the same archive", async () => {
    const { args, ...rest } = archiveIntent(18)
    const messageIds = "messageIds" in args ? args.messageIds : []
    await openShop(
      archiving({
        [NONCE]: waits({
          ...rest,
          args: { messageIds: [...messageIds].reverse() },
        } as ReturnType<typeof archiveIntent>),
      })
    )
    await page.press(BUTTON)
    await shows("Archived 18 messages from Example Shop.")
  })

  test("two accounts: the button says how many of them one archive takes", async () => {
    await openShop(archiving({ [NONCE]: waits(archiveIntent(12)) }), {
      ...shop,
      archive: ARCHIVE_12,
    })
    await page.press("Archive 12 of 18")
    await shows("Archived 12 messages from Example Shop.")
  })

  test("something else than an archive is never signed", async () => {
    const passkey = signs()
    const server = await openShop(
      archiving({ [NONCE]: waits(replyIntent(YES)) })
    )
    await page.press(BUTTON)
    await shows("This does not match what eido stored.")
    expect(server.to(TAP)).toEqual([])
    expect(passkey).not.toHaveBeenCalled()
  })

  test("one that has to be signed says so once that is known, and can be discarded", async () => {
    cancels()
    const server = await openShop(
      archiving({
        ...flagged,
        [DECIDE]: { intentId: "i-1", state: "rejected" },
      })
    )
    await page.press(BUTTON)
    await shows("Cancelled. Nothing was archived.")
    expect(page.find("Archive 18 with passkey")).toHaveLength(1)
    await page.press("Discard")
    expect(server.to(DECIDE)[0]?.body).toMatchObject({ decision: "rejected" })
    expect(page.find(BUTTON)).toHaveLength(1)
  })

  test("a discard that fails says so, and one decided elsewhere is over", async () => {
    cancels()
    let answer: unknown = NETWORK_DOWN
    await openShop(archiving({ ...flagged, [DECIDE]: () => answer }))
    await page.press(BUTTON)
    await shows("Cancelled.")
    await page.press("Discard")
    expect(page.alert()).toBe("It was not discarded. Try again.")
    answer = new Response(null, { status: 409 })
    await page.press("Discard")
    await shows("This was already decided.")
  })

  test.each([
    ["refused", "eido did not do it. Nothing was archived."],
    [undefined, "The archive is not confirmed."],
  ])("an execution %s is not called archived", async (execution, said) => {
    await openShop(archiving({ [TAP]: decided(execution) }))
    await page.press(BUTTON)
    await shows(said)
    expect(page.text()).not.toContain("Archived 18")
  })

  test.each([
    [NETWORK_DOWN, "Can't reach eido. Nothing was archived. Try again."],
    [
      {
        intentId: "i-1",
        tier: "approval",
        state: "rejected",
        covered: 18,
        left: 0,
      },
      "eido did not accept this. Nothing was archived.",
    ],
  ])("one that is not proposed says why", async (answer, said) => {
    await openShop(archiving({ [ARCHIVE]: answer }))
    await page.press(BUTTON)
    await shows(said)
  })

  test("Not important takes the sender out of the way, and Important again brings it back", async () => {
    const server = await openShop({
      [SENDERS]: ({ body }: Asked) => ({
        address: "x@example.invalid",
        notImportant: (body as { notImportant: boolean }).notImportant,
        dismissed: 0,
      }),
    })
    await page.press("Not important: Example Shop")
    expect(page.text()).toContain("Example Shop is not important now.")
    expect(server.to(SENDERS)[0]?.body).toEqual({
      address: "example.shop@example.invalid",
      notImportant: true,
    })
    await page.press("1 sender not important")
    await openRow("Example News")
    // Nothing of theirs is in the inbox.
    expect(page.find("Archive 0")).toHaveLength(0)
    await page.press("Important again: Example News")
    expect(server.to(SENDERS)[1]?.body).toMatchObject({ notImportant: false })
    expect(page.text()).toContain("Example News is back with the other mail.")
  })

  test("someone the owner owes a reply is only dropped after a warning", async () => {
    const server = await fullSize({
      [SENDERS]: { address: KAI, notImportant: true, dismissed: 2 },
    })
    await page.press("Not important: Kai Mercer")
    expect(page.text()).toContain(
      "This also drops what you owe Kai Mercer, for good."
    )
    await page.press("Keep")
    expect(server.to(SENDERS)).toEqual([])
    await page.press("Not important: Kai Mercer")
    await page.press("Drop")
    expect(server.to(SENDERS)).toHaveLength(1)
    expect(page.text()).toContain(
      "Kai Mercer is not important now. 2 replies dropped."
    )
  })

  test("a mark that fails says why", async () => {
    await openShop({ [SENDERS]: refusal("forbidden", 403) })
    await page.press("Not important: Example Shop")
    expect(page.alert()).toBe(
      "You do not have access to this. Nothing was changed."
    )
  })

  test("the owner's own mail and mail without a sender have no such buttons", async () => {
    await openShop({}, sender(DOCS.shop, "Example Shop", { own: true }))
    expect(page.find(BUTTON)).toHaveLength(0)
    expect(page.find("Not important: Example Shop")).toHaveLength(0)
  })

  test("a sender with no name or address is called unknown", async () => {
    await fullSize({
      [LIST]: listOf({
        others: [sender(DOCS.shop, "x", { name: null, address: "unknown" })],
      }),
    })
    await page.press("18 other messages from 1 sender")
    await openRow("Unknown sender")
    expect(page.find("Not important: Unknown sender")).toHaveLength(0)
  })
})

describe("an address that names a conversation", () => {
  test("opens the reply it is about, also by an older message of it", async () => {
    await page
      .show(<p />)
      .then(() => serve())
      .then(() =>
        page.show(<RepliesThing params={{ doc: DOCS.older }} size="card" />)
      )
    expect(isOpen("Kai Mercer")).toBe("true")
  })

  test("finds it by its messages when the ledger does not know that one", async () => {
    await fullSize({}, "7".repeat(64))
    await waitUntil(() => isOpen("Kai Mercer") === "true", "never opened")
  })

  test("shows one that is owed no reply above the list", async () => {
    await fullSize(
      {
        [THREAD]: {
          ...thread,
          subject: null,
          total: 1,
          messages: [message(DOCS.loose, 5, "Just so you know")],
        },
      },
      DOCS.loose
    )
    expect(page.text()).toContain("No subject1 message")
    expect(messages()).toContain("Just so you know")
    expect(isOpen("Kai Mercer")).toBe("false")
    await openRow("Kai Mercer")
    expect(page.text()).not.toContain("No subject1 message")
  })

  test("brings one into the card that is further down the list", async () => {
    serve({
      [LIST]: listOf({
        needsReply: [
          ...[1, 2, 3, 4, 5].map((id) => owes([id], kai.row)),
          marina,
        ],
      }),
    })
    await page.show(
      <RepliesView size="card" now={NOW} initialDoc={DOCS.marina} />
    )
    expect(names()).toHaveLength(5)
    expect(isOpen("Harbor Marina")).toBe("true")
    expect(page.find("1 more, 1 owed to you")).toHaveLength(1)
  })
})

describe("keys", () => {
  const focused = () => document.activeElement?.textContent ?? ""

  test("j and k go through the rows and stop at the ends", async () => {
    await card()
    expect((await page.key("j")).defaultPrevented).toBe(true)
    expect(focused()).toMatch(/^Kai/)
    await page.key("j")
    await page.key("j")
    await page.key("j")
    expect(focused()).toMatch(/^Avery/)
    await page.key("k")
    expect(focused()).toMatch(/^Harbor/)
  })

  test("Escape closes the open one and stays on its row", async () => {
    await card()
    expect((await page.key("Escape")).defaultPrevented).toBe(false)
    await openRow("Kai Mercer")
    page.get(SEND).focus()
    expect((await page.key("Escape")).defaultPrevented).toBe(true)
    expect(isOpen("Kai Mercer")).toBe("false")
    expect(focused()).toMatch(/^Kai/)
  })

  test("Escape in the text goes back to the row and closes nothing", async () => {
    await fullSize()
    field().focus()
    expect((await page.key("d")).defaultPrevented).toBe(false)
    expect((await page.key("Escape")).defaultPrevented).toBe(true)
    expect(focused()).toMatch(/^Kai/)
    // From there it is the way out of full size, which is not this card's.
    expect((await page.key("Escape")).defaultPrevented).toBe(false)
  })

  test("m is Done for the row in hand, once, and nothing with none in hand", async () => {
    const { asked } = await card()
    expect((await page.key("m")).defaultPrevented).toBe(false)
    await page.key("j")
    await page.key("j")
    await page.key("m", { repeat: true })
    expect((await page.key("m")).defaultPrevented).toBe(true)
    await page.key("m")
    expect(
      asked.filter(({ method }) => method === "POST").map(({ path }) => path)
    ).toEqual(["/api/core/obligations/21/resolve"])
  })

  test("a second m leaves the row alone that the keyboard went on to", async () => {
    const { asked } = await card()
    const changes = () => asked.filter(({ method }) => method === "POST")
    act(() => row("Harbor Marina").focus())
    await page.key("m")
    expect(changes()).toEqual([])
    await stood()
    await page.key("m")
    expect(changes()).toHaveLength(1)
  })

  test("only the card the keys are for answers", async () => {
    serve()
    await page.show(
      <>
        <RepliesView size="card" now={NOW} />
        <div data-card-keys="a r">
          <button>In another card</button>
        </div>
      </>
    )
    await page.key("j")
    expect(focused()).not.toMatch(/^Kai/)
    row("Avery Quinn").focus()
    await page.key("k")
    expect(focused()).toMatch(/^Harbor/)
  })

  test("nothing to go through leaves the key alone", async () => {
    await card({ [LIST]: emptyList })
    expect((await page.key("j")).defaultPrevented).toBe(false)
  })
})

describe("away and back", () => {
  test("with the Mac away nothing can be sent, saved or closed", async () => {
    const { asked } = serve({ "GET /healthz": NETWORK_DOWN })
    await page.show(
      <ReachabilityProvider>
        <RepliesView now={NOW} />
      </ReachabilityProvider>
    )
    await page.settle()
    for (const name of [
      SEND,
      "Save as draft",
      "Done",
      "Not important: Kai Mercer",
    ])
      expect(isOff(name), name).toBe(true)
    expect(page.get(SEND).title).toBe("Unavailable offline")
    await page.key("j")
    await page.key("m")
    expect(asked.filter(({ method }) => method === "POST")).toEqual([])
  })

  test("coming back reads the list again and keeps what was written", async () => {
    const server = await card()
    await openRow("Kai Mercer")
    await write("Half a sent")
    await page.comeBack()
    expect(server.to(LIST)).toHaveLength(2)
    expect(isOpen("Kai Mercer")).toBe("true")
    expect(field().value).toBe("Half a sent")
  })

  test("a session that ended goes to the unlock page and comes back", async () => {
    const away = vi
      .spyOn(window.location, "replace")
      .mockImplementation(() => undefined)
    await card({ [PREPARED]: new Response(null, { status: 401 }) })
    await openRow("Kai Mercer")
    expect(away).toHaveBeenCalledWith("/unlock?next=%2F&expired=1")
  })
})

describe("a reply that is half written", () => {
  const MINE = "Yes, see you at six"
  /** The card closes, as it does when another one of its kind opens, and is opened again. */
  const openAgain = async (routes: Routes = {}) => {
    await page.show(null)
    const server = await card(routes)
    await openRow("Kai Mercer")
    return server
  }
  const sending = (over: Routes = {}): Routes => ({
    [PROPOSE]: proposed(),
    [NONCE]: waits(replyIntent(MINE)),
    [DECIDE]: decided("executed"),
    ...over,
  })
  const kept = () => window.sessionStorage.length > 0

  test("is there when the card is opened again, each in its own conversation", async () => {
    await card()
    await openRow("Kai Mercer")
    await page.press("Another day")
    await write(MINE)
    await openAgain()
    expect(field().value).toBe(MINE)
    await page.press("Say yes")
    expect(field().value).toBe(YES)
    await openRow(names().find((name) => !name.startsWith("Kai")) ?? "")
    expect(field().value).not.toBe(MINE)
  })

  test("is there after the session ended on Send", async () => {
    const away = vi
      .spyOn(window.location, "replace")
      .mockImplementation(() => undefined)
    await card({ [PROPOSE]: new Response(null, { status: 401 }) })
    await openRow("Kai Mercer")
    await write(MINE)
    await page.press(SEND)
    expect(away).toHaveBeenCalledTimes(1)
    await openAgain()
    expect(field().value).toBe(MINE)
  })

  test("is forgotten once it is sent, also when the card closed meanwhile", async () => {
    signs()
    const server = await card(sending())
    await openRow("Kai Mercer")
    await write(MINE)
    expect(kept()).toBe(true)
    await page.press(SEND)
    await page.show(null)
    await waitUntil(() => server.to(DECIDE).length > 0, "it was never signed")
    await waitUntil(() => !kept(), "the words of a sent reply stayed")
  })

  test("is forgotten when it was sent somewhere else", async () => {
    await card()
    await openRow("Kai Mercer")
    await write(MINE)
    await page.show(null)
    await card({
      [LIST]: listOf({
        needsReply: [
          {
            ...kai,
            live: {
              intentId: "i-9",
              kind: "email.reply",
              tier: "approval",
              state: "executed",
            },
          },
        ],
      }),
    })
    expect(kept()).toBe(false)
  })

  test("is forgotten when it is turned down, and kept when it did not go out", async () => {
    cancels()
    await card(sending())
    await openRow("Kai Mercer")
    await write(MINE)
    await page.press(SEND)
    await shows("Cancelled. Nothing was sent.")
    expect(kept()).toBe(true)
    await page.press("Discard")
    expect(field().value).toBe(YES)
    expect(kept()).toBe(false)
  })

  test("what is stored reads as nothing when it is not a reply", async () => {
    saveTextDraft("replies", {
      text: '{"12":{"edits":{"0":7}},"13":4}',
      typed: false,
    })
    await card()
    await openRow("Kai Mercer")
    expect(field().value).toBe(YES)
    await page.show(null)
    saveTextDraft("replies", { text: "{", typed: false })
    await openAgain()
    expect(field().value).toBe(YES)
  })
})

const settle = async () => {
  await page.settle()
  await page.settle()
}
describeStates("replies states", [
  {
    state: "loading",
    render: () => <RepliesView size="card" now={NOW} />,
    role: "status",
    message: "Loading replies…",
  },
  {
    state: "empty",
    render: () => {
      serve({ [LIST]: emptyList })
      return <RepliesView now={NOW} />
    },
    settle,
    role: "status",
    message: "You owe no replies",
  },
  {
    state: "core away",
    render: () => {
      serve({ [LIST]: NETWORK_DOWN })
      return <RepliesView now={NOW} />
    },
    settle,
    role: "alert",
    message: "Couldn't load your replies.",
  },
  {
    state: "only the ledger cannot be read",
    render: () => {
      serve({ "GET /api/core/obligations": NETWORK_DOWN })
      return <RepliesView size="card" now={NOW} />
    },
    settle,
    role: "alert",
    message: "Couldn't load your replies.",
  },
])
