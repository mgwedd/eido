// @vitest-environment happy-dom
import { vi } from "vitest"
import {
  ExecOutcomeSection,
  NotRunSection,
  type Lookup,
  type NotRunRow,
  type RetryUi,
} from "../components/exec-outcome-section"
import {
  REFUSED_ID,
  failedRow,
  refusedRow,
  unknownRow,
} from "./fixtures/exec-outcome"
import { describeStates } from "./render-states"
import { waitUntil } from "./wait-until"

const noop = () => undefined
const section = (
  rows: NotRunRow[],
  retries: Record<string, RetryUi> = {},
  lookup: Lookup = "idle"
) =>
  function Section() {
    return (
      <NotRunSection
        rows={rows}
        lookup={lookup}
        retries={retries}
        onRetry={noop}
        onCheckAgain={noop}
      />
    )
  }

/** A gate that lists one refused approved write and answers a retry as given. */
function gateWithRefusedWrite(retryResponse: () => Response | "network") {
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>((_input, init) => {
      if (init?.method === "POST") {
        const out = retryResponse()
        return out === "network"
          ? Promise.reject(new TypeError("network"))
          : Promise.resolve(out)
      }
      return Promise.resolve(Response.json({ items: [refusedRow] }))
    })
  )
}
const sectionOnGateList = () =>
  function Wired() {
    return <ExecOutcomeSection onSettled={noop} />
  }
const retryButtonShown = (container: HTMLElement) =>
  container.querySelector("button[aria-label^='Retry']") !== null
const clickRetry = (container: HTMLElement) => {
  const button = container.querySelector<HTMLButtonElement>(
    "button[aria-label^='Retry']"
  )
  button?.click()
  return Promise.resolve()
}

describeStates("Did not run section", [
  {
    state: "approved in a batch but never run",
    render: section([{ ...refusedRow, code: "not_started" }]),
    role: "status",
    selector: "[data-outcome-text]",
    message: "Approved, but it never ran. Nothing was sent.",
  },
  {
    state: "refused",
    render: section([refusedRow]),
    role: "status",
    selector: '[data-outcome="refused"] [data-outcome-text]',
    message: "The gate refused it. Nothing was sent.",
  },
  {
    state: "failed",
    render: section([failedRow]),
    role: "status",
    selector: '[data-outcome="failed"] [data-outcome-text]',
    message: "It failed before reaching the service. Nothing was created.",
  },
  {
    state: "unknown outcome",
    render: section([unknownRow]),
    role: "status",
    selector: '[data-outcome="unknown"] [data-outcome-text]',
    message:
      "Eido can't tell whether this went through. Check the service it was sent to. Eido won't send it again.",
  },
  {
    state: "retrying",
    render: section([refusedRow], { [refusedRow.id]: { phase: "retrying" } }),
    role: "status",
    message: "Retrying…",
  },
  {
    state: "still refused after retry",
    render: section([refusedRow], {
      [refusedRow.id]: { phase: "answered", execution: "refused" },
    }),
    role: "alert",
    message: "Still refused: policy_denied",
  },
  {
    state: "retry answered unknown",
    render: section([refusedRow], {
      [refusedRow.id]: { phase: "answered", execution: "unknown" },
    }),
    role: "status",
    selector: '[data-outcome="unknown"] [data-outcome-text]',
    message:
      "Eido can't tell whether this went through. Check the service it was sent to. Eido won't send it again.",
  },
  {
    state: "gate unreachable on retry",
    render: section([refusedRow], {
      [refusedRow.id]: { phase: "failed", reason: "unreachable" },
    }),
    role: "alert",
    message: "Can't reach the gate. Nothing was retried.",
  },
  {
    state: "no longer retryable",
    render: section([refusedRow], {
      [refusedRow.id]: { phase: "failed", reason: "not_retryable" },
    }),
    role: "alert",
    message: "Not retried. It is no longer waiting to run.",
  },
  {
    state: "permissions now ask first",
    render: section([refusedRow], {
      [refusedRow.id]: { phase: "failed", reason: "asks_now" },
    }),
    role: "alert",
    message:
      "Not retried. Your permissions no longer let this run without asking. Ask for it again, then approve it.",
  },
  {
    state: "retry error",
    render: section([refusedRow], {
      [refusedRow.id]: { phase: "failed", reason: "error" },
    }),
    role: "alert",
    message: "The gate could not run the retry. Reload to see where it stands.",
  },
  {
    state: "checking",
    render: section([], {}, "checking"),
    role: "status",
    message: "Checking which approved writes did not run…",
  },
  {
    state: "check failed",
    render: section([], {}, "error"),
    role: "alert",
    message: "Could not check which approved writes did not run.",
  },
  {
    state: "retried and sent",
    render: () => {
      gateWithRefusedWrite(() =>
        Response.json({ id: REFUSED_ID, execution: "executed" })
      )
      return sectionOnGateList()()
    },
    settle: (container) =>
      waitUntil(
        () => retryButtonShown(container),
        "the refused row never showed"
      ),
    interact: clickRetry,
    role: "status",
    message: "Sent. Moved to Done.",
  },
  {
    state: "gate unreachable on retry, wired",
    render: () => {
      gateWithRefusedWrite(() => "network")
      return sectionOnGateList()()
    },
    settle: (container) =>
      waitUntil(
        () => retryButtonShown(container),
        "the refused row never showed"
      ),
    interact: clickRetry,
    role: "alert",
    message: "Can't reach the gate. Nothing was retried.",
  },
])
