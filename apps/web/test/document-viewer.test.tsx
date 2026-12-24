// @vitest-environment happy-dom
import { act } from "react"
import { beforeEach, describe, expect, test, vi } from "vitest"
import type { CoreApiDocumentView } from "@eido/schemas"
import {
  DocumentViewer,
  validateFromParam,
} from "../components/document-viewer"
import DocumentThing from "../components/things/document"
import {
  createdCollection,
  existingCollections,
  startedThread,
  TAXES_ID,
  THREAD_ID,
} from "./fixtures/collections"
import { describeStates } from "./render-states"
import {
  answerFetch,
  cardPage,
  NETWORK_DOWN,
  refusal,
  type Asked,
} from "./thing-harness"

const push = vi.fn()
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }))

const SHA256 = "a".repeat(64)
const RELATED_SHA256 = "b".repeat(64)

const SAMPLE_VIEW: CoreApiDocumentView = {
  document: {
    sha256: SHA256,
    name: "Invoice 1042.pdf",
    source: "drive",
    sourceRef: "drive:1042",
    mime: "application/pdf",
    type: "invoice",
    typeSource: "model",
    entity: {
      id: "ent-1",
      kind: "company",
      name: "Acme Corp",
      tag: "acme",
    },
    ingestedAt: "2026-03-01T12:00:00.000Z",
    occurredAt: null,
    keyFacts: [],
  },
  lines: [
    { n: 1, start: 0, text: "Invoice #1042" },
    { n: 2, start: 14, text: "Total Amount: CHF 1,200.00 due immediately" },
    { n: 3, start: 57, text: "Thank you for your business" },
  ],
  highlight: {
    start: 28,
    end: 40,
    text: "CHF 1,200.00",
    fromLine: 2,
    toLine: 2,
  },
  extractions: [
    {
      id: 1,
      createdAt: "2026-03-01T12:00:00.000Z",
      confirmedAt: null,
      fields: [
        {
          field: "party",
          raw: "Example Roofing Co.",
          value: null,
          span: { start: 0, end: 19 },
          line: 1,
          confidence: 0.95,
          verified: true,
        },
        {
          field: "amount",
          raw: "$3,250.00",
          value: { amount_minor: 325000, currency: "USD" },
          span: { start: 28, end: 37 },
          line: 9,
          confidence: 0.98,
          verified: true,
        },
      ],
    },
  ],
  linked: {
    obligations: [
      {
        id: 10,
        action: "Pay invoice",
        party: "Utility Supplier",
        dueAt: "2026-03-15",
        status: "open",
      },
    ],
    documents: [
      {
        sha256: RELATED_SHA256,
        name: "Quote 980.pdf",
        source: "email",
      },
    ],
  },
}

const page = cardPage()
const scrolled = vi.fn()
beforeEach(() => {
  push.mockClear()
  scrolled.mockClear()
  vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(scrolled)
})

const viewWith = (
  document: Partial<CoreApiDocumentView["document"]>,
  over: Partial<CoreApiDocumentView> = {}
): CoreApiDocumentView => ({
  ...SAMPLE_VIEW,
  ...over,
  document: { ...SAMPLE_VIEW.document, ...document },
})
const LOCAL = {
  source: "files",
  sourceRef: JSON.stringify(["docs", "Invoice 1042.pdf"]),
}

/** Core's viewer route, the gate's queue, and whatever else a test answers. */
function core(
  view: unknown = SAMPLE_VIEW,
  other: (asked: Asked) => unknown = () => undefined
) {
  return answerFetch((asked) => {
    const answer = other(asked)
    if (answer !== undefined) return answer
    if (asked.path === "/api/gate/approvals") return { intents: [] }
    return asked.path === `/api/core/documents/${SHA256}` &&
      asked.method === "GET"
      ? view
      : undefined
  })
}
const facts = () => {
  const cells = [...page.el().querySelectorAll("dl > *")].map(
    (el) => el.textContent
  )
  return cells.flatMap((cell, index) =>
    index % 2 === 0 ? [`${cell}: ${cells[index + 1] ?? ""}`] : []
  )
}
const marks = () =>
  [...page.el().querySelectorAll("mark")].map((el) => el.textContent)

describe("validateFromParam", () => {
  test("nothing to go back to when absent", () => {
    expect(validateFromParam(undefined)).toBeNull()
    expect(validateFromParam("")).toBeNull()
  })

  test.each([
    "//evil.com",
    "http://evil.com",
    "javascript:alert(1)",
    "/\\evil.com",
    "/foo:bar",
    "/\t/evil.com",
    "/\n/evil.com",
  ])("refuses %s, which leaves the app", (from) => {
    expect(validateFromParam(from)).toBeNull()
  })

  test("keeps a path of the app with its query", () => {
    expect(validateFromParam("/?open=bills&at=a:b")).toBe("/?open=bills&at=a:b")
  })
})

describe("the document card", () => {
  test("the title is its name, the facts come first, and the text is full size", async () => {
    core()
    await page.show(<DocumentThing params={{ id: SHA256 }} size="card" />)
    expect(page.title()).toBe("Invoice 1042.pdf")
    expect(facts()).toEqual(["Vendor: Example Roofing Co.", "Total: $3,250.00"])
    expect(page.text()).not.toContain("Invoice #1042")
    await page.press("Read all")
    expect(page.open).toHaveBeenCalledWith(
      "document",
      { id: SHA256 },
      { full: true }
    )
  })

  test("opened for a passage it quotes the lines around it, and takes the place along to full size", async () => {
    const asked = core()
    await page.show(
      <DocumentThing
        params={{
          id: SHA256,
          start: "28",
          end: "40",
          page: "3",
          line: "x",
        }}
        size="card"
      />
    )
    expect(asked[0]?.query).toEqual({ start: "28", end: "40" })
    const quote = page.el().querySelector("blockquote")
    expect(quote?.getAttribute("aria-label")).toBe("Page 3")
    expect(quote?.textContent).toBe(
      "Total Amount: Referenced passage: CHF 1,200.00 due immediately"
    )
    await page.press("Read all")
    expect(page.open).toHaveBeenCalledWith(
      "document",
      { id: SHA256, start: "28", end: "40", page: "3" },
      { full: true }
    )
    expect(scrolled).not.toHaveBeenCalled()
  })

  test("at most four facts, and an unsure one says so", async () => {
    const [extraction] = SAMPLE_VIEW.extractions
    const [party] = extraction?.fields ?? []
    if (extraction === undefined || party === undefined) throw new Error()
    core(
      viewWith(
        {},
        {
          highlight: null,
          extractions: [
            {
              ...extraction,
              fields: [
                { ...party, verified: false },
                { ...party, field: "action", raw: "Pay it" },
                { ...party, field: "reference_number", raw: "INV-1" },
                {
                  ...party,
                  field: "due_date",
                  raw: "Oct 1st",
                  value: "2026-10-01",
                },
                { ...party, field: "amount", raw: "about 50", value: null },
              ],
            },
          ],
        }
      )
    )
    await page.show(<DocumentViewer sha256={SHA256} size="card" />)
    expect(facts()).toEqual([
      "Vendor: Example Roofing Co. · unverified",
      "Action: Pay it",
      "Reference: INV-1",
      "Due date: Oct 1, 2026",
    ])
  })

  test("nothing read in it: whose it is and where it came from instead", async () => {
    core(viewWith({ name: null }, { extractions: [] }))
    await page.show(<DocumentViewer sha256={SHA256} size="card" />)
    expect(page.title()).toBe("drive (aaaaaaaa)")
    expect(facts()).toEqual([
      "Business: Acme Corp",
      "From: Drive",
      "Added: Mar 1, 2026",
    ])
  })

  test("Ask about this starts a chat on this document", async () => {
    const asked = core(SAMPLE_VIEW, ({ path, method }) =>
      path === "/api/core/collections" && method === "POST"
        ? Response.json(createdCollection("Invoice 1042.pdf"), { status: 201 })
        : path.endsWith("/members")
          ? existingCollections[0]
          : path === "/api/core/conversations"
            ? Response.json(startedThread(TAXES_ID, "x"), { status: 201 })
            : undefined
    )
    await page.show(<DocumentViewer sha256={SHA256} size="card" />)
    await page.press("Ask about this")
    await page.settle()
    expect(
      asked.filter(({ method }) => method !== "GET").map(({ body }) => body)
    ).toEqual([
      { name: "Invoice 1042.pdf" },
      { sha256s: [SHA256] },
      { collectionId: TAXES_ID, title: "Invoice 1042.pdf" },
    ])
    expect(push).toHaveBeenCalledExactlyOnceWith(`/?thread=${THREAD_ID}`)
  })
})

describe("a document, full size", () => {
  test("the text with its passage in view, every fact with its line, and what it goes with", async () => {
    core()
    await page.show(<DocumentViewer sha256={SHA256} start={28} end={40} />)
    expect(marks()).toEqual(["Referenced passage: CHF 1,200.00"])
    expect(scrolled).toHaveBeenCalledTimes(1)
    expect(page.text()).toContain("Thank you for your business")
    expect(facts()).toEqual([
      "Vendor: Example Roofing Co. · line 1 · verified",
      "Total: $3,250.00 · line 9 · verified",
      "Business: Acme Corp",
      "From: Drive",
      "Added: Mar 1, 2026",
    ])
    expect(page.href("Pay invoice")).toBe("/?open=bills&obligation=10")
    expect(page.text()).toContain("Utility Supplier · due Mar 15, 2026 · open")
    expect(page.href("Quote 980.pdf")).toBe(
      `/?open=document&id=${RELATED_SHA256}`
    )
    expect(page.href("Download")).toBe(`/api/core/documents/${SHA256}/blob`)
  })

  test("a passage over several lines is marked on each, and named once", async () => {
    core(
      viewWith(
        {},
        {
          highlight: {
            start: 8,
            end: 19,
            text: "#1042\nTotal",
            fromLine: 1,
            toLine: 2,
          },
        }
      )
    )
    await page.show(<DocumentViewer sha256={SHA256} start={8} end={19} />)
    expect(marks()).toEqual(["Referenced passage: #1042", "Total"])
  })

  test("a line alone marks that line, and a page alone is named beside it", async () => {
    const asked = core(viewWith({}, { highlight: null }))
    await page.show(<DocumentViewer sha256={SHA256} line={3} page={2} />)
    expect(asked[0]?.query).toEqual({})
    expect(marks()).toEqual(["Referenced passage: Thank you for your business"])
    expect(page.text()).toContain("Page 2")
  })

  test("Back is there only for a document opened from somewhere in the app", async () => {
    core()
    await page.show(<DocumentViewer sha256={SHA256} from="/?open=bills" />)
    expect(page.href("Back")).toBe("/?open=bills")
    await page.show(<DocumentViewer sha256={SHA256} from="//evil.com" />)
    expect(page.find("Back")).toHaveLength(0)
  })

  test("a place outside the text still opens the document, and says so", async () => {
    const asked = core(viewWith({}, { highlight: null }), ({ query }) =>
      query["start"] === undefined ? undefined : refusal("invalid", 400)
    )
    await page.show(<DocumentViewer sha256={SHA256} start={900} end={901} />)
    expect(asked.map(({ query }) => query)[1]).toEqual({})
    expect(page.text()).toContain(
      "The place this was opened for is not in the text."
    )
    expect(page.text()).toContain("Invoice #1042")
  })

  test("a file with no text, no party and nothing linked", async () => {
    core(viewWith({}, { lines: [], highlight: null, linked: undefined }))
    await page.show(<DocumentViewer sha256={SHA256} />)
    expect(page.text()).toContain("There is no text to show for this file.")
    expect(page.text()).not.toContain("Goes with")
  })

  test("a type the owner sets is kept as theirs", async () => {
    const asked = core(SAMPLE_VIEW, ({ method }) =>
      method === "PUT"
        ? { sha256: SHA256, type: "Receipt", typeSource: "user" }
        : undefined
    )
    await page.show(<DocumentViewer sha256={SHA256} />)
    const value = () =>
      page.el().querySelector('[data-slot="select-value"]')?.textContent
    expect(value()).toBe("invoice")
    act(() =>
      page.el().querySelector<HTMLElement>('[role="combobox"]')?.click()
    )
    await page.settle()
    act(() =>
      [...document.querySelectorAll<HTMLElement>('[role="option"]')]
        .find((option) => option.textContent === "Receipt")
        ?.click()
    )
    await page.settle()
    expect(asked.at(-1)?.body).toEqual({ type: "Receipt" })
    expect(value()).toBe("Receipt")
    expect(page.text()).toContain("Set by you")
  })
})

describe("Move to Eido Trash", () => {
  test("asks for the move, which then waits for the owner", async () => {
    const asked = core(viewWith(LOCAL), ({ path }) =>
      path === "/api/core/intents"
        ? { id: "trash-1", tier: "approval", state: "pending" }
        : undefined
    )
    await page.show(<DocumentViewer sha256={SHA256} size="card" />)
    await page.press("Move to Eido Trash")
    expect(asked.at(-1)?.body).toEqual({
      intent: {
        kind: "file.delete",
        args: { root: "docs", path: "Invoice 1042.pdf" },
      },
      origin: "reactive",
    })
    expect(page.href("Move to Eido Trash waits for you")).toBe(
      "/?open=waiting&intent=trash-1"
    )
    expect(page.find("Move to Eido Trash")).toHaveLength(0)
  })

  test("a move already asked for is not asked again; it may have been asked while the owner was away", async () => {
    let queue: unknown[] = []
    core(viewWith(LOCAL), ({ path }) =>
      path === "/api/gate/approvals" ? { intents: queue } : undefined
    )
    await page.show(<DocumentViewer sha256={SHA256} />)
    expect(page.find("Move to Eido Trash")).toHaveLength(1)
    queue = [
      {
        id: "trash-1",
        kind: "file.delete",
        tier: "approval",
        state: "pending",
        origin: "reactive",
        createdAt: "2026-10-18T10:00:00Z",
        title: "Move to Eido Trash: Invoice 1042.pdf",
        subtitle: "docs/Invoice 1042.pdf",
      },
    ]
    await page.comeBack()
    expect(page.href("Move to Eido Trash waits for you")).toBe("/?open=waiting")
  })

  test("a refusal says so and leaves the button", async () => {
    core(viewWith(LOCAL), ({ path }) =>
      path === "/api/core/intents"
        ? refusal("gate_unavailable", 503)
        : undefined
    )
    await page.show(<DocumentViewer sha256={SHA256} />)
    await page.press("Move to Eido Trash")
    expect(page.alert()).toBe("Couldn't ask to move it. Core answered HTTP 503")
    expect(page.find("Move to Eido Trash")).toHaveLength(1)
  })

  test("only a file on the Mac has it", async () => {
    core()
    await page.show(<DocumentViewer sha256={SHA256} />)
    expect(page.find("Move to Eido Trash")).toHaveLength(0)
  })
})

describe("a mail", () => {
  const signals = ({ path }: Asked) =>
    path === `/api/core/mail/${SHA256}/signals`
      ? { signals: [{ kind: "spf_fail" }] }
      : undefined

  test.each([
    ["full", "true"],
    ["card", "false"],
  ] as const)(
    "%s size shows what is suspicious about it",
    async (size, expanded) => {
      core(viewWith({ source: "gmail", mime: "message/rfc822" }), signals)
      await page.show(<DocumentViewer sha256={SHA256} size={size} />)
      const chip = page.el().querySelector("button[aria-expanded]")
      expect(chip?.textContent).toBe("Possible phishing · 1")
      expect(chip?.getAttribute("aria-expanded")).toBe(expanded)
    }
  )

  test("a file is not asked about", async () => {
    const asked = core(SAMPLE_VIEW, signals)
    await page.show(<DocumentViewer sha256={SHA256} />)
    expect(asked.some(({ path }) => path.includes("/mail/"))).toBe(false)
  })
})

test("Retry, and coming back, read again after a failure", async () => {
  let up = false
  core(undefined, ({ path }) =>
    path.startsWith("/api/core/documents/") && !up ? NETWORK_DOWN : undefined
  )
  await page.show(<DocumentViewer sha256={SHA256} />)
  await page.press("Retry")
  expect(page.alert()).toBe("Couldn't load this document.")
  up = true
  await page.comeBack()
  expect(page.title()).toBe("Invoice 1042.pdf")
})

test("an ended session goes to unlock", async () => {
  const replace = vi
    .spyOn(window.location, "replace")
    .mockImplementation(() => undefined)
  core(refusal("unauthenticated", 401))
  await page.show(<DocumentViewer sha256={SHA256} />)
  expect(replace).toHaveBeenCalledWith(expect.stringMatching(/^\/unlock\?/))
  replace.mockRestore()
})

const settle = async () => {
  await page.settle()
  await page.settle()
}
const opened = (view: unknown, start?: number) => () => {
  core(view)
  return <DocumentViewer sha256={SHA256} start={start} end={start} />
}
describeStates("document states", [
  {
    state: "loading",
    render: () => <DocumentViewer sha256={SHA256} />,
    role: "status",
    message: "Loading the document…",
  },
  {
    state: "not found",
    render: opened(refusal("not_found", 404)),
    settle,
    role: "status",
    message: "This document is not here.",
  },
  {
    state: "a bad address",
    render: opened(refusal("invalid", 400)),
    settle,
    role: "status",
    message: "This document is not here.",
  },
  {
    state: "error",
    render: opened(refusal("internal", 500)),
    settle,
    role: "alert",
    message: "Couldn't load this document.",
  },
  {
    state: "an answer eido does not know",
    render: opened({ hello: "there" }),
    settle,
    role: "alert",
    message: "Couldn't load this document.",
  },
])
