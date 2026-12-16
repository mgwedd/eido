// @vitest-environment happy-dom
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
import { waitUntil } from "./wait-until"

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
      return <CollectionsView selectedId={TAXES_ID} />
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
  await press(container, "Rename collection")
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
    selector: '[role="status"][aria-label="Loading collections"]',
    message: null,
  },
  list(
    "empty",
    { list: "empty" },
    {
      role: "status",
      message:
        "No collections yetStart an Ask thread from Documents to create one.",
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
      return <CollectionsView selectedId={TAXES_ID} />
    },
    settle: async (container) => {
      await waitUntil(
        () => textOf(container, "h2") === "Rental taxes",
        "the collection did not open"
      )
    },
    role: "status",
    selector: '[aria-busy="true"]',
    message: null,
  },
  open("no documents", { documents: "empty" }, async () => {}, {
    role: "status",
    message: "No documents in this collection",
  }),
  open("members failed", { documents: "fail" }, async () => {}, {
    role: "alert",
    message: "Couldn't load this collection.",
  }),
  {
    state: "rename",
    render: () => {
      stubCollectionsCore()
      return <CollectionsView selectedId={TAXES_ID} />
    },
    settle: async (container) => {
      await membersShown(container)
      await press(container, "Rename collection")
    },
    role: "status",
    selector: "form h3",
    message: "Rename collection",
  },
  open("name taken", { rename: "taken" }, rename, {
    role: "alert",
    message: "A collection named Studio receipts already exists.",
  }),
  open(
    "archive confirm",
    {},
    (container) => press(container, "Archive collection"),
    {
      role: "status",
      message: "Archive Rental taxes?Its Ask threads stay readable.",
    }
  ),
  open(
    "archived",
    {},
    async (container) => {
      await press(container, "Archive collection")
      await press(container, "Archive")
    },
    {
      role: "status",
      message: "Rental taxes archived. Its threads stay readable.",
    }
  ),
  open(
    "removed",
    {},
    (container) => press(container, "Remove roof-quote.pdf from Rental taxes"),
    {
      role: "status",
      message:
        "Removed roof-quote.pdf from Rental taxes. The document is still in Documents.",
    }
  ),
  open("update failed", { rename: "fail" }, rename, {
    role: "alert",
    message: "Couldn't update the collection. Nothing changed.",
  }),
])
