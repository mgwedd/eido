// @vitest-environment happy-dom
import { DocumentsUpload } from "../components/documents-upload"
import { ReachabilityProvider } from "../components/reachability"
import { FakeXhr } from "./fake-xhr"
import {
  PERSONAL_ID,
  coreError,
  failedResult,
  indexedResult,
} from "./fixtures/uploads"
import { describeStates, type StateCase } from "./render-states"
import { drop, stubCore } from "./upload-harness"
import { waitUntil } from "./wait-until"

const card =
  (options: { defaultEntityId: string | null; reachable?: boolean }) => () => {
    stubCore(options)
    return (
      <ReachabilityProvider>
        <DocumentsUpload onUploaded={() => {}} onOpenThread={() => {}} />
      </ReachabilityProvider>
    )
  }

const entitiesLoaded = (container: HTMLElement) =>
  waitUntil(
    () => container.querySelectorAll("select option").length > 1,
    "entities did not load"
  )

const FILE_ROW = '[aria-label="Uploaded files"]'

/** A row for a file the owner dropped and core then answered (or has not yet). */
function dropped(
  state: string,
  respond: (xhr: FakeXhr) => void,
  role: "status" | "alert",
  message: string
): StateCase {
  return {
    state,
    render: card({ defaultEntityId: PERSONAL_ID }),
    settle: entitiesLoaded,
    interact: async (container) => {
      await drop(container, [new File(["x"], "lease.pdf")])
      respond(FakeXhr.last())
    },
    role,
    selector: `${FILE_ROW} [role="${role}"]`,
    message,
  }
}

describeStates("documents upload states", [
  dropped(
    "uploading",
    (xhr) => xhr.progress(2, 5),
    "status",
    "Uploading · 40%"
  ),
  dropped(
    "parsing",
    (xhr) => {
      xhr.progress(5, 5)
      xhr.sentAll()
    },
    "status",
    "Parsing"
  ),
  dropped(
    "parsed",
    (xhr) => xhr.respond(201, indexedResult),
    "status",
    "Rental"
  ),
  dropped(
    "duplicate",
    (xhr) => xhr.respond(200, indexedResult),
    "status",
    "Already uploaded. It can still go in a collection."
  ),
  dropped(
    "failed scan",
    (xhr) => xhr.respond(200, failedResult("ocr_unavailable")),
    "alert",
    "Couldn't read this scan. Text recognition isn't available."
  ),
  dropped(
    "failed",
    (xhr) => xhr.respond(200, failedResult("unreadable")),
    "alert",
    "Couldn't read this file."
  ),
  dropped(
    "unsupported",
    (xhr) => xhr.respond(415, coreError("unsupported_format", "no")),
    "alert",
    "This file type isn't supported."
  ),
  dropped(
    "too large",
    (xhr) => xhr.respond(413, coreError("payload_too_large", "big")),
    "alert",
    "Larger than 25 MB."
  ),
  {
    state: "needs entity",
    render: card({ defaultEntityId: null }),
    settle: entitiesLoaded,
    interact: async (container) => {
      await drop(container, [new File(["x"], "lease.pdf")])
    },
    role: "alert",
    message:
      "Choose a business Whose are these? Pick one, then upload them again.",
  },
  {
    state: "needs entity, file row",
    render: card({ defaultEntityId: null }),
    settle: entitiesLoaded,
    interact: async (container) => {
      await drop(container, [new File(["x"], "lease.pdf")])
    },
    role: "status",
    selector: `${FILE_ROW} [role="status"]`,
    message: "No business chosen",
  },
  {
    state: "gate unreachable (upload offline)",
    render: card({ defaultEntityId: PERSONAL_ID, reachable: false }),
    settle: (container) =>
      waitUntil(
        () => container.querySelector('[role="alert"]') !== null,
        "the offline message did not appear"
      ),
    role: "alert",
    message: "Upload needs a connection to the Mac.",
  },
])
