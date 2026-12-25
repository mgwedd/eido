// @vitest-environment happy-dom
import { act, type ReactNode } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, describe, expect, test } from "vitest"
import { PayloadFields } from "../components/approval-parts"
import { Exact, ExactTitle, UnseenNote } from "../components/exact"
import { ApprovalBody } from "../components/queue-bodies"
import { QueueEditField } from "../components/queue-edit-fields"
import { FlowLine } from "../components/things/marks"
import { textRecipient } from "../lib/queue/card"
import { exact, hasUnseen, plain } from "../lib/replies/plain"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

let root: Root | undefined
afterEach(() => {
  act(() => root?.unmount())
  root = undefined
  document.body.replaceChildren()
})
function draw(tree: ReactNode): HTMLElement {
  const container = document.createElement("div")
  document.body.append(container)
  const made = createRoot(container)
  root = made
  act(() => made.render(tree))
  return container
}

const MARK = "\ufffd"
const TRICK = "invoice\u202Efdp.exe"

describe("what a person cannot see", () => {
  test.each([
    ["a direction change", TRICK, `invoice${MARK}fdp.exe`],
    [
      "zero-width characters",
      "a\u200bb\u2060c\ufeffd",
      `a${MARK}b${MARK}c${MARK}d`,
    ],
    ["a joiner between Latin letters", "pay\u200dpal", `pay${MARK}pal`],
    ["tags", "ok\u{e0041}\u{e0042}", `ok${MARK}${MARK}`],
    ["fillers and blanks", "a\u3164b\u2800c\u034f", `a${MARK}b${MARK}c${MARK}`],
    ["a stray presentation mark", "a\ufe0fb", `a${MARK}b`],
    ["half of a character", "a\ud83d", `a${MARK}`],
  ])(
    "%s is marked, and taken out of text from outside",
    (_what, text, said) => {
      expect(exact(text)).toBe(said)
      expect(plain(text)).toBe(said.replaceAll(MARK, ""))
      expect(hasUnseen(text)).toBe(true)
    }
  )

  test.each([
    ["joined emoji", "\u{1f469}\u200d\u{1f527} \u2764\ufe0f 1\ufe0f\u20e3"],
    [
      "a joiner Persian needs",
      "\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645",
    ],
    ["lines and tabs", "one\ntwo\tthree"],
  ])("%s stay as they are", (_what, text) => {
    expect(exact(text)).toBe(text)
    expect(plain(text)).toBe(text)
    expect(hasUnseen(text)).toBe(false)
  })

  test("a line break of another system is a line break", () => {
    expect(exact("one\r\ntwo\u2028three")).toBe("one\ntwo\nthree")
    expect(hasUnseen("one\r\ntwo")).toBe(false)
  })
})

describe("what will be signed is drawn with marks, each text on its own", () => {
  test("a rename says what the file really becomes", () => {
    const view = draw(
      <ApprovalBody
        intent={{
          intentId: "i",
          kind: "file.rename",
          payload: JSON.stringify({
            kind: "file.rename",
            args: { root: "notes", path: "in/scan.pdf", newName: TRICK },
          }),
        }}
      />
    )
    const becomes = [...view.querySelectorAll("dt")].find(
      ({ textContent }) => textContent === "Becomes"
    )?.nextElementSibling
    expect(becomes?.querySelector("bdi")?.textContent).toBe(
      `invoice${MARK}fdp.exe`
    )
  })

  test("a message, its people, its files and both ends of the line", () => {
    const people = ["a\u200b@example.invalid", "b@example.invalid"]
    const view = draw(
      <>
        <FlowLine from={"Yo\u200bu"} to={people[0] ?? ""} mark="waits" />
        <PayloadFields
          fields={[
            { label: "To", value: people.join(", "), items: people },
            { label: "Subject", value: "Hi\u{e0041}" },
            { label: "Files", value: TRICK, files: [{ name: TRICK }] },
            {
              label: "Message",
              value: "Pay\u200b now\u{e0041}",
              block: true,
            },
          ]}
        />
      </>
    )
    expect(
      [...view.querySelectorAll("bdi")].map(({ textContent }) => textContent)
    ).toEqual([
      `Yo${MARK}u`,
      `a${MARK}@example.invalid`,
      `a${MARK}@example.invalid`,
      "b@example.invalid",
      `Hi${MARK}`,
      `invoice${MARK}fdp.exe`,
      `Pay${MARK} now${MARK}`,
    ])
    expect(exact(view.textContent)).toBe(view.textContent)
  })

  test("a box to edit in says what it cannot show, and nothing when there is nothing", () => {
    const field = { key: "subject", label: "Subject", type: "text" } as const
    const edit = (initial: string) => (
      <QueueEditField
        intentId="i"
        field={{ ...field, initial }}
        values={{ subject: initial }}
        disabled={false}
        onChange={() => undefined}
      />
    )
    expect(
      draw(edit(TRICK)).querySelector('[role="status"]')?.textContent
    ).toBe(`Holds characters you cannot see, marked here:invoice${MARK}fdp.exe`)
    expect(draw(edit("Hello")).querySelector('[role="status"]')).toBeNull()
    expect(draw(<UnseenNote text="" />).textContent).toBe("")
    expect(draw(<Exact>{"plain"}</Exact>).textContent).toBe("plain")
  })
})

describe("a title with a name set apart in it", () => {
  const drawn = (title: string) =>
    draw(<ExactTitle>{title}</ExactTitle>).textContent

  test("shows the name with no marks around it, and keeps it apart", () => {
    const title = `Text to ${textRecipient("Sam Rivera", "+15550100")}`
    expect(drawn(title)).toBe(title)
    expect(title).not.toContain("\ufffd")
  })

  test("still marks what the name itself hides, and any other mark", () => {
    expect(
      drawn(`Text to ${textRecipient("Sam\u202eRivera", "+15550100")}`)
    ).toBe("Text to \u2068Sam\ufffdRivera\u2069 (+15550100)")
    expect(drawn("a \u2068b")).toBe("a \ufffdb")
    expect(drawn("a\u2069 b\u2066c")).toBe("a\ufffd b\ufffdc")
    expect(drawn("\u2068a \u2068b\u2069 c\u2069")).toBe(
      "\ufffda \u2068b\u2069 c\ufffd"
    )
  })
})
