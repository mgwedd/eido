// @vitest-environment happy-dom
import { vi } from "vitest"
import { CollectionsView } from "../components/collections-view"
import {
  membersShown,
  press,
  submitForm,
  textOf,
  typeName,
} from "./collections-page-harness"
import { stubCollectionsCore } from "./collections-harness"
import { TAXES_ID } from "./fixtures/collections"
import { describeStates, type StateCase } from "./render-states"
import { Shell } from "./thing-harness"
import { waitUntil } from "./wait-until"

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }))

type Core = Parameters<typeof stubCollectionsCore>[0]

/** A row on the page with the Rental taxes collection open, once its documents have loaded. */
function open(
  state: string,
  core: Core,
  drive: (container: HTMLElement) => Promise<void>,
  expect: Pick<StateCase, "role" | "message" | "selector">
): StateCase {
  return {
    state,
    render: () => {
      stubCollectionsCore(core)
      return (
        <Shell>
          <CollectionsView selectedId={TAXES_ID} />
        </Shell>
      )
    },
    settle: async (container) => {
      await waitUntil(
        () => textOf(container, "h2") === "Rental taxes",
        "the collection did not open"
      )
      await drive(container)
      const { role, selector, message } = expect
      await waitUntil(
        () => textOf(container, selector ?? `[role="${role}"]`) === message,
        `the ${state} state did not appear`
      )
    },
    ...expect,
  }
}

/** A row on the bare list, with nothing opened. */
function list(
  state: string,
  core: Core,
  expect: Pick<StateCase, "role" | "message" | "selector">
): StateCase {
  return {
    state,
    render: () => {
      stubCollectionsCore(core)
      return <CollectionsView />
    },
    settle: async (container) => {
      const { role, selector, message } = expect
      await waitUntil(
        () => textOf(container, selector ?? `[role="${role}"]`) === message,
        `the ${state} state did not appear`
      )
    },
    ...expect,
  }
}

const rename = async (container: HTMLElement) => {
  await press(container, "Rename")
  await typeName(container, "  Studio receipts ")
  await submitForm(container)
}

describeStates("collections page states", [
  {
    state: "loading",
    render: () => {
      stubCollectionsCore({ list: "pending" })
      return <CollectionsView />
    },
    role: "status",
    message: "Loading collections…",
  },
  list(
    "empty",
    { list: "empty" },
    {
      role: "status",
      message: "No collections yet. Upload documents to put them in one.",
    }
  ),
  list(
    "list",
    {},
    {
      role: "status",
      selector: '[aria-label="Collections"]',
      message: "Rental taxes14 documents · Oct 12Roof repair1 document · Nov 3",
    }
  ),
  list(
    "list failed",
    { list: "fail" },
    { role: "alert", message: "Couldn't load collections." }
  ),
  open("members", {}, async () => {}, {
    role: "status",
    selector: '[aria-label="Documents in Rental taxes"]',
    message:
      "roof-quote.pdfRental · Quotetax-bill-2026.pdfRental · Tax billlease-unit2.pdfRental",
  }),
  {
    state: "loading members",
    render: () => {
      stubCollectionsCore({ documents: "pending" })
      return (
        <Shell>
          <CollectionsView selectedId={TAXES_ID} />
        </Shell>
      )
    },
    settle: async (container) => {
      await waitUntil(
        () => textOf(container, "h2") === "Rental taxes",
        "the collection did not open"
      )
    },
    role: "status",
    message: "Loading the documents…",
  },
  open("no documents", { documents: "empty" }, async () => {}, {
    role: "status",
    message: "No documents in this collection.",
  }),
  open("members failed", { documents: "fail" }, async () => {}, {
    role: "alert",
    message: "Couldn't load this collection.",
  }),
  {
    state: "rename",
    render: () => {
      stubCollectionsCore()
      return (
        <Shell>
          <CollectionsView selectedId={TAXES_ID} />
        </Shell>
      )
    },
    settle: async (container) => {
      await membersShown(container)
      await press(container, "Rename")
    },
    role: "status",
    selector: "form label",
    message: "Collection name",
  },
  open("name taken", { rename: "taken" }, rename, {
    role: "alert",
    message: "A collection named Studio receipts already exists.",
  }),
  open("archive confirm", {}, (container) => press(container, "Archive"), {
    role: "status",
    message: "Archive Rental taxes? Its chats stay readable.",
  }),
  open(
    "archived",
    {},
    async (container) => {
      await press(container, "Archive")
      await press(container, "Archive")
    },
    {
      role: "status",
      message: "Rental taxes archived. Its chats stay readable.",
    }
  ),
  open(
    "removed",
    {},
    (container) => press(container, "Remove roof-quote.pdf from Rental taxes"),
    {
      role: "status",
      message: "Removed roof-quote.pdf. It is still in Documents.",
    }
  ),
  open("update failed", { rename: "fail" }, rename, {
    role: "alert",
    message: "Couldn't update the collection. Nothing changed.",
  }),
])
