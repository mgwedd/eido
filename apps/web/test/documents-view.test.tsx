// @vitest-environment happy-dom
import { beforeEach, describe, expect, test, vi } from "vitest"
import type { CoreApiDocumentSummary } from "@eido/schemas"
import { DocumentsView } from "../components/documents-view"
import DocumentsThing from "../components/things/documents"
import { FakeXhr } from "./fake-xhr"
import {
  createdCollection,
  existingCollections,
  member,
  startedThread,
  TAXES_ID,
  THREAD_ID,
} from "./fixtures/collections"
import { businesses, PROPERTY } from "./fixtures/ledger"
import { indexedResult } from "./fixtures/uploads"
import { describeStates } from "./render-states"
import {
  answerFetch,
  cardPage,
  NETWORK_DOWN,
  type Asked,
} from "./thing-harness"
import { drop, settleAfter } from "./upload-harness"

const push = vi.fn()
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }))
beforeEach(() => push.mockClear())

const page = cardPage()

const sha = (n: number) => String(n).repeat(64)
const lease: CoreApiDocumentSummary = {
  ...member(sha(1), "Slip 22 lease.pdf", "Lease"),
  source: "files",
  sourceRef: JSON.stringify(["docs", "boat/Slip 22 lease.pdf"]),
  occurredAt: "2026-10-17T12:00:00.000Z",
  typeSource: "user",
  keyFacts: [{ text: "Total $4,950.00", href: null, isConfirm: false }],
}
const mail: CoreApiDocumentSummary = {
  ...member(sha(2), null, null),
  source: "proton",
  sourceRef: "msg-2",
  mime: "message/rfc822",
  keyFacts: [
    {
      text: "1 field to confirm",
      href: "/queue?intent=intent-1",
      isConfirm: true,
    },
  ],
}
const waitingToGo = {
  intents: [
    {
      id: "trash-1",
      kind: "file.delete",
      tier: "approval",
      state: "pending",
      origin: "reactive",
      createdAt: "2026-10-18T10:00:00Z",
      title: "Move to Eido Trash: boat/Slip 22 lease.pdf",
      subtitle: "docs/boat/Slip 22 lease.pdf",
    },
  ],
}

function core(
  answer: (asked: Asked) => unknown = () => ({
    documents: [lease, mail],
    nextOffset: null,
  }),
  queue: unknown = { intents: [] }
) {
  return answerFetch((asked) =>
    asked.path === "/api/core/entities"
      ? businesses
      : asked.path === "/api/gate/approvals"
        ? queue
        : asked.path === "/api/core/default-entity"
          ? { entityId: PROPERTY.id }
          : answer(asked)
  )
}
const reads = (asked: readonly Asked[]) =>
  asked
    .filter(({ path }) => path === "/api/core/documents")
    .map(({ query }) => query)
const rows = () => page.rows("Documents")

describe("the documents card", () => {
  test("the latest few with their day and type; more and Upload open full size", async () => {
    core(() => ({
      documents: [
        lease,
        mail,
        ...[3, 4, 5, 6].map((n) => member(sha(n), `${String(n)}.pdf`, null)),
      ],
      nextOffset: 50,
    }))
    await page.show(<DocumentsView size="card" />)
    expect(rows()).toHaveLength(5)
    expect(rows().slice(0, 2)).toEqual([
      "Slip 22 lease.pdfOct 17 · Lease",
      "Proton Mail (22222222)Nov 5 · Email",
    ])
    expect(page.href("Slip 22 lease.pdf")).toBe(`/?open=document&id=${sha(1)}`)
    await page.press("1+ more")
    await page.press("Upload")
    expect(page.open.mock.calls).toEqual([
      ["documents", {}, { full: true }],
      ["documents", undefined, { full: true }],
    ])
  })

  test("a search asks core on Enter, and an emptied box shows the latest again", async () => {
    const asked = core(({ query }) => ({
      documents: query["q"] === undefined ? [lease, mail] : [],
      nextOffset: null,
    }))
    await page.show(<DocumentsView size="card" />)
    const says = () => page.text().includes("SearchEnter")
    expect(says()).toBe(false)
    await page.type("Search documents", " keel ")
    expect(reads(asked)).toHaveLength(1)
    // Typing alone finds nothing, so the box says what does, until it has.
    expect(says()).toBe(true)
    await page.submit()
    expect(says()).toBe(false)
    expect(reads(asked).at(-1)).toEqual({ q: "keel", limit: "50" })
    expect(page.text()).toContain("No documents about “keel”.")
    await page.press("All documents")
    expect(page.open).toHaveBeenCalledWith(
      "documents",
      { q: "keel" },
      { full: true }
    )
    await page.type("Search documents", "")
    expect(rows()).toHaveLength(2)
  })

  test("opens on the search, business and source of its address", async () => {
    const asked = core()
    await page.show(
      <DocumentsThing
        params={{ q: "lease", entity: PROPERTY.id, source: "gmail" }}
        size="card"
      />
    )
    expect(reads(asked)).toEqual([
      { q: "lease", entity: PROPERTY.id, source: "gmail", limit: "50" },
    ])
    expect(page.el().querySelector("input")?.value).toBe("lease")
  })

  test("a file that waits to be moved says so", async () => {
    core(undefined, waitingToGo)
    await page.show(<DocumentsView size="card" />)
    expect(rows()[0]).toContain("Move to Eido Trash waits for you")
    expect(rows()[1]).not.toContain("Waiting for you")
  })
})

describe("documents, full size", () => {
  test("a row adds where from, whose, who set the type, and what was read", async () => {
    core()
    await page.show(<DocumentsView />)
    expect(rows()).toEqual([
      "Slip 22 lease.pdfOct 17 · Lease · Folders · Rental · Type set by youTotal $4,950.00",
      "Proton Mail (22222222)Nov 5 · Email · Proton Mail · Rental1 field to confirm",
    ])
    expect(page.href("1 field to confirm")).toBe(
      "/?open=waiting&intent=intent-1"
    )
  })

  test("filters by business and by the sources seen", async () => {
    const asked = core(({ query }) => ({
      documents: query["source"] === undefined ? [lease, mail] : [mail],
      nextOffset: null,
    }))
    await page.show(<DocumentsView />)
    await page.press("Proton Mail")
    await page.press("Property")
    expect(reads(asked).slice(1)).toEqual([
      { source: "proton", limit: "50" },
      { source: "proton", entity: PROPERTY.id, limit: "50" },
    ])
    // The other source stays on offer though none of its documents show now.
    expect(page.find("Folders")).toHaveLength(1)
    await page.press("Anywhere")
    expect(reads(asked).at(-1)).toEqual({ entity: PROPERTY.id, limit: "50" })
  })

  test("Load more adds the next page", async () => {
    core(({ query }) =>
      query["offset"] === undefined
        ? { documents: [lease], nextOffset: 50 }
        : { documents: [mail], nextOffset: null }
    )
    await page.show(<DocumentsView />)
    await page.press("Load more")
    expect(rows()).toHaveLength(2)
  })

  test("a chat started from an upload opens in the chat, and the list is read again", async () => {
    FakeXhr.install()
    const asked = core(({ path, method }) =>
      path === "/api/core/collections" && method === "POST"
        ? Response.json(createdCollection("Rental taxes"), { status: 201 })
        : path.endsWith("/members")
          ? existingCollections[0]
          : path === "/api/core/conversations"
            ? Response.json(startedThread(TAXES_ID, "Rental taxes"), {
                status: 201,
              })
            : { documents: [], nextOffset: null }
    )
    await page.show(<DocumentsView />)
    await drop(page.el(), [new File(["%PDF"], "lease.pdf")])
    await settleAfter(() => FakeXhr.last().respond(201, indexedResult))
    expect(reads(asked)).toHaveLength(2)
    await page.press("Ask about them")
    await page.type("Collection name", "Rental taxes")
    await page.press("Start the chat")
    await page.settle()
    expect(push).toHaveBeenCalledExactlyOnceWith(`/?thread=${THREAD_ID}`)
  })
})

const shown = (documents: unknown, props = {}) => {
  return () => {
    core(() => documents)
    return <DocumentsView size="card" {...props} />
  }
}
const settle = async () => {
  await page.settle()
  await page.settle()
}
const none = { documents: [], nextOffset: null }
describeStates("documents states", [
  {
    state: "loading",
    render: () => <DocumentsView size="card" />,
    role: "status",
    message: "Loading documents…",
  },
  {
    state: "empty",
    render: shown(none),
    settle,
    role: "status",
    message: "No documents yet.",
  },
  {
    state: "no match",
    render: shown(none, { initialSource: "gmail" }),
    settle,
    role: "status",
    message: "No documents with these filters.",
  },
  {
    state: "error",
    render: shown(NETWORK_DOWN),
    settle,
    role: "alert",
    message: "Couldn't load your documents.",
  },
])
