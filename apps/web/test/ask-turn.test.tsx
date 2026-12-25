// @vitest-environment happy-dom
import { describe, expect, test } from "vitest"
import type { CoreApiAskResponse, CoreApiConversationGet } from "@eido/schemas"
import { renderToStaticMarkup } from "react-dom/server"
import { AskSearchScreen } from "../components/ask-search"
import { AskReply } from "../components/ask-turn"
import { storedTurns } from "../lib/ask-threads"
import { AskScreenAt } from "./ask-screen"
import { answered, refused, settingsAnswered } from "./fixtures/ask"
import { conversation } from "./fixtures/ask-search"

test("a source under an answer is named as the owner knows it, also where it has no title", () => {
  const [citation] = answered.citations
  if (citation === undefined) throw new Error("the answer cites nothing")
  document.body.innerHTML = renderToStaticMarkup(
    <AskReply
      result={{
        ...answered,
        citations: [
          { ...citation, tag: "M1", source: "drive", title: "Lease" },
          {
            ...citation,
            tag: "M2",
            source: "files",
            sourceRef: '["docs","tax/w2.pdf"]',
            title: undefined,
          },
        ],
      }}
      signalCounts={new Map()}
    />
  )
  const rows = [...document.querySelectorAll('[aria-label="Sources"] li')].map(
    (row) => row.textContent
  )
  expect(rows).toEqual([
    "[M1]LeaseGoogle Drive · Jan 4, 2030",
    "[M2]FoldersFolders · Jan 4, 2030",
  ])
})

/** What core stores of an answer, as it gives it back. */
const stored = (result: CoreApiAskResponse): CoreApiConversationGet => ({
  ...conversation,
  digest: null,
  turns: [
    {
      id: "turn-1",
      role: "assistant",
      text: result.answer,
      at: "2030-10-28T09:00:05Z",
      sources: result.citations.map(({ tag }) => tag),
      digested: false,
      ...(result.route === undefined ? {} : { route: result.route }),
      ...(result.readBy === undefined ? {} : { readBy: result.readBy }),
      ...(result.alsoAsked === undefined
        ? {}
        : { alsoAsked: result.alsoAsked }),
    },
  ],
})

/** The one answer as each place shows it. */
const PLACES: Record<string, (result: CoreApiAskResponse) => React.ReactNode> =
  {
    "as it is answered": (result) => (
      <AskReply result={result} signalCounts={new Map()} />
    ),
    "read back in its thread": (result) => (
      <AskScreenAt
        transcript={{ status: "ready", turns: storedTurns(stored(result)) }}
      />
    ),
    "found in past chats": (result) => (
      <AskSearchScreen
        text="invoice"
        kind="any"
        offline={false}
        list={{ status: "empty" }}
        viewer={{ status: "ready", conversation: stored(result) }}
        selected={{ conversation: "conv-1", turn: null }}
        onText={() => {}}
        onKind={() => {}}
        onClearText={() => {}}
        onRetry={() => {}}
        onOpen={() => {}}
        onBackToResults={() => {}}
        onNewQuestion={() => {}}
        onRetryViewer={() => {}}
      />
    ),
  }

/** The answer drawn in one place: its words, and the line that says who read what for it. */
function drawn(place: string, result: CoreApiAskResponse) {
  document.body.innerHTML = renderToStaticMarkup(PLACES[place]?.(result))
  const reply = document.querySelector('[aria-label="eido\'s answer"]')
  if (reply === null) throw new Error("no answer")
  return {
    words: reply.querySelector("p"),
    readers: [...document.querySelectorAll("p")]
      .map((line) => line.textContent)
      .find((line) =>
        /for this answer|was sent|Written on your Mac/.test(line)
      ),
  }
}

const OWN_WORDS =
  "I can't change recovery here. Do it at Recovery (/?open=recovery)."
const openAi = { party: "openai", items: 3 }

describe.each(Object.keys(PLACES))("an answer %s", (place) => {
  test.each([
    ["the Mac alone", {}, "Written on your Mac"],
    [
      "the Mac, after an AI outside eido was sent items",
      { alsoAsked: [openAi] },
      "OpenAI was sent 3 items. Your Mac wrote this answer.",
    ],
    [
      "the Mac, after three were",
      {
        alsoAsked: [
          { party: "lumo", items: 1 },
          { party: "anthropic", items: 4 },
          openAi,
        ],
      },
      "Proton Lumo was sent 1 item, Anthropic 4 and OpenAI 3. Your Mac wrote this answer.",
    ],
    [
      "one outside",
      { readBy: { party: "anthropic", items: 1 } },
      "Anthropic read 1 item for this answer.",
    ],
    [
      "one outside, after others were sent items",
      {
        readBy: { party: "anthropic", items: 3 },
        alsoAsked: [{ party: "lumo", items: 2 }, openAi],
      },
      "Anthropic read 3 items for this answer. Proton Lumo was sent 2 and OpenAI 3 too.",
    ],
  ] satisfies [string, Partial<CoreApiAskResponse>, string][])(
    "says who read what when it is by %s",
    (_, readers, words) => {
      expect(drawn(place, { ...answered, ...readers }).readers).toBe(words)
    }
  )

  test("says nothing of the Mac when it names no item, and names who was sent some though nobody answered", () => {
    expect(drawn(place, { ...answered, citations: [] }).readers).toBeUndefined()
    expect(drawn(place, { ...refused, alsoAsked: [openAi] }).readers).toBe(
      "OpenAI was sent 3 items."
    )
  })

  test.each([
    [
      "from an AI outside eido, eido's own sentence word for word",
      { answer: OWN_WORDS, readBy: openAi, citations: [] },
    ],
    [
      "about to-dos or the calendar, an invite titled as eido's own sentence",
      { answer: OWN_WORDS, route: "read", citations: [] },
    ],
    [
      "about to-dos or the calendar, an invite with an address in its title",
      {
        answer: "You have lunch at Recovery (/?open=recovery) on Friday.",
        route: "read",
        citations: [],
      },
    ],
    [
      "from the owner's notes, a note that is eido's own sentence",
      { answer: OWN_WORDS },
    ],
    [
      "about settings, with other words around the address",
      {
        ...settingsAnswered,
        answer: `A folder is called this: ${OWN_WORDS}`,
      },
    ],
    [
      "about settings, with a card called something else",
      {
        ...settingsAnswered,
        answer:
          "I can't change recovery here. Do it at Your bank (/?open=recovery).",
      },
    ],
    [
      "from the owner's mail, with pictures and links in it",
      {
        answer:
          "![x](https://example.invalid/x.png?q=1) [Pay](https://example.invalid) <img src=https://example.invalid/y.png> Do it at Recovery (/?open=recovery).",
      },
    ],
  ] satisfies [string, Partial<CoreApiAskResponse>][])(
    "invariant: %s stays text and leads nowhere",
    (_, result) => {
      const { words } = drawn(place, { ...answered, ...result })
      expect(words?.textContent).toBe(result.answer)
      expect(words?.querySelectorAll("a, img, iframe")).toHaveLength(0)
    }
  )

  test.each([
    [OWN_WORDS, "/?open=recovery", "Open Recovery"],
    [
      "Secrets never pass through the assistant. Set it at AI model (/?open=model), where you approve the change with your passkey.",
      "/?open=model",
      "Open AI model",
    ],
  ])(
    "about a setting opens the card that eido names: %s",
    (answer, href, label) => {
      const { words } = drawn(place, { ...settingsAnswered, answer })
      const link = words?.querySelector("a")
      expect(link?.getAttribute("href")).toBe(href)
      expect(link?.getAttribute("aria-label")).toBe(label)
      expect(words?.textContent).toBe(answer.replace(href, "Open"))
    }
  )
})

test("a source's number in the answer has room around it to press", () => {
  document.body.innerHTML = renderToStaticMarkup(
    <AskReply result={answered} signalCounts={new Map()} />
  )
  const [mark] = document.querySelectorAll("article button[aria-label^=Source]")
  // 20 px tall, with 13 more from inside its 1 px border above and below.
  expect(mark?.className.split(" ")).toEqual(
    expect.arrayContaining(["relative", "h-5", "after:-inset-y-3.25"])
  )
})
