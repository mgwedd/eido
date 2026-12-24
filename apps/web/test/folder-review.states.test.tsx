// @vitest-environment happy-dom
import {
  FolderReviewBody,
  FolderReviewView,
  type FolderReviewState,
} from "../components/folder-review-view"
import { vi } from "vitest"
import { FILE_ROOTS_MESSAGES } from "@/lib/file-roots"
import { reviewedFolders, signedRoots } from "./fixtures/file-roots"
import { describeStates } from "./render-states"

const body = (state: FolderReviewState) => () => (
  <FolderReviewBody
    state={state}
    label="passkey"
    reachable
    onSign={() => undefined}
    onCancel={() => undefined}
  />
)

// Too many and bad id are the editor's rows (folder-editor.states.test.tsx).
/** The signed list reads back, then the host refuses `rootId` with `code` when asked again. */
function folderRefused(
  code: "root_missing" | "root_not_approved",
  rootId: string
) {
  vi.stubGlobal(
    "fetch",
    vi.fn((input: string) =>
      Promise.resolve(
        input === "/api/gate/file-roots"
          ? Response.json(signedRoots)
          : Response.json({ code, rootId, message: "refused" }, { status: 422 })
      )
    )
  )
  return <FolderReviewView />
}

// Too many and bad id have no rows: only a list editor can produce them (#583). Changed since
// review follows a passkey prompt, so its row renders the body in the state signing ends in;
// folder-review-view.test.tsx drives it end to end.
describeStates("Allowed folders review", [
  {
    state: "preparing",
    render: body({ status: "preparing" }),
    role: "status",
    message: "Asking the host to identify each folder…",
  },
  {
    state: "review",
    render: body({
      status: "review",
      folders: reviewedFolders(),
      strength: "passkey",
    }),
    role: "status",
    message: "2 folders will be allowed, and no others.",
  },
  {
    state: "review of a list that only got shorter",
    render: body({
      status: "review",
      folders: reviewedFolders(),
      strength: "tap",
    }),
    role: "status",
    message: "2 folders will be allowed, and no others.",
  },
  {
    state: "resolved through a link",
    render: body({
      status: "review",
      folders: reviewedFolders(),
      strength: "passkey",
    }),
    role: "status",
    selector: '[data-slot="alert"][role="status"] [data-slot="alert-title"]',
    message: "1 folder resolved to a different place.",
  },
  {
    state: "waiting",
    render: body({
      status: "waiting",
      folders: reviewedFolders(),
      strength: "passkey",
    }),
    role: "status",
    message:
      "2 folders will be allowed, and no others. Waiting for your passkey…",
  },
  {
    state: "cancelled",
    render: body({ status: "cancelled" }),
    role: "status",
    message: "Not signed. The allowed folders are unchanged.",
  },
  {
    state: "saved",
    render: body({ status: "saved" }),
    role: "status",
    message: "Allowed folders updated.",
  },
  {
    state: "no signed folders",
    render: body({ status: "empty", edited: false }),
    role: "status",
    message: "No allowed folders are signed.",
  },
  {
    state: "no edited list",
    render: body({ status: "empty", edited: true }),
    role: "status",
    message: "There is no change to review.",
  },
  {
    state: "folder missing",
    render: () => folderRefused("root_missing", "studio"),
    role: "alert",
    message: "studio doesn't exist on the host. Remove it or fix the path.",
  },
  {
    state: "not on the host's list",
    render: () => folderRefused("root_not_approved", "studio"),
    role: "alert",
    message:
      "studio is not on the host's approved folders list. Add it on the Mac first.",
  },
  {
    state: "changed since review",
    render: body({
      status: "failed",
      message: FILE_ROOTS_MESSAGES.changed,
      unreachable: false,
    }),
    role: "alert",
    message:
      "A folder changed on the host since you reviewed it. Review again.",
  },
  {
    state: "gate unreachable",
    render: () => <FolderReviewView />,
    fetch: { kind: "network-failure" },
    role: "alert",
    message: "Can't reach the gate on the host. Nothing was changed.",
  },
])
