// @vitest-environment happy-dom
import { MorningBriefCard } from "../components/morning-brief-card"
import { NOW, briefWith } from "./fixtures/today"
import { describeStates } from "./render-states"

const card = (state: Parameters<typeof MorningBriefCard>[0]["state"]) => () => (
  <MorningBriefCard
    state={state}
    now={NOW}
    onRetry={() => undefined}
    onOpenQueue={() => undefined}
    onSignedOut={() => undefined}
  />
)

describeStates("Today: morning brief", [
  {
    state: "loading",
    render: card({ status: "loading" }),
    role: "status",
    message: "Loading morning brief…",
  },
  {
    state: "empty",
    render: card({ status: "empty" }),
    role: "status",
    message: "No brief yet.",
  },
  {
    state: "every line settled since the brief was made",
    render: card({
      status: "ready",
      brief: {
        ...briefWith([]),
        lines: [],
        coverageLine:
          "Everything in this brief is settled. Read 4 new messages and 1 document.",
      },
    }),
    role: "status",
    message:
      "Everything in this brief is settled. Read 4 new messages and 1 document.",
  },
  {
    state: "error",
    render: card({ status: "error" }),
    role: "alert",
    message: "Couldn't load morning brief.",
  },
  {
    // The Deferred label heads the list; its own region, not a live one.
    state: "deferred lines",
    render: card({
      status: "ready",
      brief: briefWith([
        {
          kind: "deferred",
          text: "Sed do eiusmod tempor (Incididunt)",
          ledger: { type: "obligation", id: "42" },
        },
      ]),
    }),
    role: "status",
    selector: "section[aria-labelledby='morning-brief-deferred-heading'] h3",
    message: "Deferred",
  },
  {
    // A brief whose only deferred line is an extraction one still shows the Deferred list.
    state: "deferred extraction line only",
    render: card({
      status: "ready",
      brief: briefWith([
        {
          kind: "deferred",
          text: 'Confirm total: "$12.00"',
          ledger: { type: "extraction", id: "17" },
        },
      ]),
    }),
    role: "status",
    selector: "section[aria-labelledby='morning-brief-deferred-heading'] h3",
    message: "Deferred",
  },
  {
    state: "populated: one row per line",
    render: card({ status: "ready", brief: briefWith([]) }),
    role: "status",
    selector: "[aria-label='Brief items'] [role='listitem'] a",
    message: "Lorem ipsum dolor sit amet.",
  },
  {
    state: "more: the lines over the cap are counted",
    render: card({
      status: "ready",
      brief: briefWith([
        {
          kind: "more",
          text: "3 more replies",
          count: 3,
          ledger: { type: "replies" },
        },
      ]),
    }),
    role: "status",
    selector: "[aria-label='Brief items'] a[href='/ledger/replies']",
    message: "3 more replies",
  },
  {
    state: "more deferred: the rest of the Deferred list is counted in it",
    render: card({
      status: "ready",
      brief: briefWith([
        {
          kind: "more",
          text: "7 more",
          count: 7,
          ledger: { type: "ledger" },
          deferred: true,
        },
      ]),
    }),
    role: "status",
    selector:
      "section[aria-labelledby='morning-brief-deferred-heading'] a[href='/ledger']",
    message: "7 more",
  },
])
