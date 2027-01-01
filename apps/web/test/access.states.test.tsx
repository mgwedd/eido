// @vitest-environment happy-dom
import { act } from "react"
import { vi } from "vitest"
import type { AccessTryAnswer } from "@eido/schemas"
import { AccessBar, type DraftWords } from "../components/access/access-bar"
import { AccessChanges } from "../components/access/access-changes"
import { AccessBench, TRY_AFTER_MS } from "../components/access/access-bench"
import AccessCard from "../components/access/access-card"
import {
  PasswordNoticeSection,
  PasswordRemindersOff,
} from "../components/password-notice"
import type { AccessTry } from "../lib/access/api"
import {
  accessRules,
  accessView,
  passwordNotice,
  tryAnswer,
} from "./fixtures/access"
import { json, stubOwnerGate } from "./owner-gate"
import { describeStates, type StateCase } from "./render-states"
import { waitUntil } from "./wait-until"

vi.mock("next/link", () => ({
  default: ({
    href,
    children,
  }: {
    href: string
    children: React.ReactNode
  }) => <a href={href}>{children}</a>,
}))

const regionSays = (selector: string, start: string) => (view: HTMLElement) =>
  waitUntil(
    () => view.querySelector(selector)?.textContent?.startsWith(start) === true,
    `${selector} never said "${start}"`
  )

/** Answers from the gate and core, stubbed once the row's own stub is in place. */
const answering =
  (
    answers: Parameters<typeof stubOwnerGate>[0],
    params: Record<string, string> = {}
  ) =>
  () => {
    stubOwnerGate(answers)
    return <AccessCard params={params} size="full" />
  }

const ACCESS_ALERT = "[role=alert]"
describeStates("Who gets what", [
  {
    state: "loading",
    render: () => <AccessCard params={{}} size="full" />,
    role: "status",
    message: "Loading who gets what…",
  },
  {
    state: "gate unreachable",
    render: () => <AccessCard params={{}} size="full" />,
    fetch: { kind: "network-failure" },
    settle: regionSays(ACCESS_ALERT, "No answer"),
    role: "alert",
    message: "No answer from your Mac. Check that Tailscale is connected.",
  },
  {
    state: "error",
    render: () => <AccessCard params={{}} size="full" />,
    fetch: { kind: "response", status: 500 },
    settle: regionSays(ACCESS_ALERT, "Your"),
    role: "alert",
    message: "Your rules could not be read.",
  },
  {
    state: "signed out",
    render: () => <AccessCard params={{}} size="full" />,
    fetch: { kind: "response", status: 401 },
    settle: regionSays(ACCESS_ALERT, "Your"),
    role: "alert",
    message: "Your session ended.",
  },
  {
    state: "nothing new to open",
    render: answering({ "/access": json(200, accessView()) }, { review: "1" }),
    settle: regionSays("[role=status]", "Nothing"),
    role: "status",
    message: "Nothing new to open.",
  },
  {
    state: "populated",
    render: answering({ "/access": json(200, accessView()) }),
    settle: regionSays("[data-sentence]", "Claude"),
    role: "status",
    selector: "[data-sentence]",
    message:
      "Claude gets a short summary of email about any topic from anyone, with account numbers, sensitive subjects, contact details and amounts hidden, and asks before every change.",
  },
  {
    state: "nothing chosen yet",
    render: answering({ "/access": json(200, accessView({ chosen: false })) }),
    settle: regionSays("div.border-b > p", "Your"),
    role: "status",
    selector: "div.border-b > p",
    message: "Your earlier settings",
  },
  {
    state: "rules that could not be checked",
    render: answering({
      "/access": json(200, accessView({ verified: false, chosen: false })),
    }),
    settle: regionSays(ACCESS_ALERT, "Your"),
    role: "alert",
    message:
      "Your rules could not be checked. Nothing leaves your Mac and eido asks before every step. Set what you want, then sign.",
  },
])

const CLAUDE = {
  id: "claude",
  name: "Claude",
  zone: "outside",
  reads: true,
} as const
const RESULT = ".bg-muted[aria-busy]"
const bench = (
  state: string,
  outcome: AccessTry | null,
  row: Pick<StateCase, "message"> & Partial<StateCase>
): StateCase => ({
  state,
  render: () => (
    <AccessBench
      rules={accessRules()}
      thing="area:email"
      area="email"
      party={CLAUDE}
      onTry={() =>
        outcome === null ? new Promise(() => {}) : Promise.resolve(outcome)
      }
      onArea={() => undefined}
    />
  ),
  settle: async () => {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, TRY_AFTER_MS + 50))
    })
  },
  role: "status",
  ...row,
})
const answered = (
  state: string,
  over: Partial<AccessTryAnswer>,
  row: Pick<StateCase, "message"> & Partial<StateCase>
) => bench(state, { status: "ready", answer: tryAnswer(over) }, row)

describeStates("The test bench", [
  bench("testing", null, { message: "Testing on your Mac…" }),
  bench(
    "the model is not ready",
    { status: "busy" },
    { role: "alert", message: "The model on your Mac isn’t ready." }
  ),
  bench(
    "error",
    { status: "error" },
    { role: "alert", message: "The test did not run." }
  ),
  bench(
    "signed out",
    { status: "expired" },
    { role: "alert", message: "Your session ended." }
  ),
  answered("tested", {}, { message: "Tested." }),
  answered(
    "a view with a gap where something is hidden",
    {},
    {
      selector: RESULT,
      message:
        "Rowan HaleVisit on TuesdayThe nursery needs a hidden: AmountsSummaryTested.",
    }
  ),
  answered(
    "a password is hidden whatever the rules say",
    { summarized: false, text: [{ hidden: "secret" }] },
    {
      selector: RESULT,
      message: "Rowan HaleVisit on Tuesdayhidden: Password or codeTested.",
    }
  ),
  answered(
    "nothing",
    { gets: "nothing" },
    { selector: RESULT, message: "Nothing. Not even that it exists.Tested." }
  ),
  answered(
    "a count",
    { gets: "count" },
    { selector: RESULT, message: "Only that something’s there.Tested." }
  ),
  answered(
    "withheld whole",
    { gets: "withheld" },
    {
      selector: RESULT,
      message: "Only that something’s there. Its subject is sensitive.Tested.",
    }
  ),
  answered(
    "which topic matched, how sure, and one nobody judged",
    {
      matches: {
        topics: [
          { group: "garden", sure: 82 },
          { group: "gone", sure: 90 },
          { group: "example-nursery", sure: 12 },
        ],
        unjudged: ["rowan-hale"],
      },
      sensitive: true,
    },
    {
      selector: "[aria-label='Found in it']",
      message: "Garden · 82% sureRowan Hale · not judged yetSensitive",
    }
  ),
  answered(
    "a password in it",
    { password: true },
    {
      selector: ".border-l-2",
      message:
        "There’s a password in this. A password manager is a safer place for it.",
    }
  ),
])

const OPENS: DraftWords = {
  opens: [
    {
      pair: { thing: "area:email", party: "claude" },
      name: "Email for Claude",
      short: "Email",
      text: "nothing → every word",
      wider: true,
      holdings: [],
    },
  ],
  closes: [],
  groups: [],
  gone: [],
  drops: 0,
}
const barRow = (
  state: string,
  props: Partial<React.ComponentProps<typeof AccessBar>>,
  row: Pick<StateCase, "message"> & Partial<StateCase>
): StateCase => ({
  state,
  render: () => (
    <AccessBar
      words={OPENS}
      switches={{ state: "known", tools: [] }}
      held={false}
      strength="passkey"
      action="Allow"
      onList={() => undefined}
      busy={false}
      notice={null}
      onSave={() => Promise.resolve()}
      onDiscard={() => undefined}
      {...props}
    />
  ),
  role: "status",
  selector: "[data-strength]",
  ...row,
})
describeStates("The bar", [
  barRow("something opens", {}, { message: "Allow with passkey" }),
  barRow(
    "something closes",
    { strength: "tap", action: "Save" },
    { message: "Save" }
  ),
  barRow(
    "waiting for the passkey",
    { busy: true },
    { message: "Waiting for your passkey…" }
  ),
  barRow(
    "one line for each thing it opens",
    {},
    { selector: "ul", message: "Email for Claude: nothing to every word" }
  ),
  barRow(
    "what is dropped and what leaves the Mac",
    { words: { ...OPENS, drops: 1, outside: "Claude" } },
    {
      selector: "ul + p",
      message: "1 change waiting for you will be dropped.",
    }
  ),
  barRow(
    "what cannot be taken back",
    { words: { ...OPENS, outside: "Claude" } },
    {
      selector: "ul + p",
      message:
        "What Claude reads leaves your Mac and can’t be taken back. Hiding can miss something.",
    }
  ),
  barRow(
    "what it switches on again",
    { switches: { state: "known", tools: ["asking eido questions"] } },
    {
      selector: "ul + p",
      message: "Switches on what you had off: asking eido questions.",
    }
  ),
  barRow(
    "still asking what it switches on again",
    { switches: { state: "asking" }, held: true },
    { selector: "ul + p", message: "Checking what this switches on…" }
  ),
  barRow(
    "what it switches on again could not be asked",
    { switches: { state: "failed", retry: () => undefined }, held: true },
    {
      selector: "ul + div",
      message: "Couldn’t check what this switches on.Retry",
    }
  ),
  barRow(
    "signed out before that was answered",
    { switches: { state: "expired" }, held: true },
    { selector: "ul + div", message: "Your session ended.Sign in" }
  ),
  barRow(
    "refused",
    { notice: { role: "alert", text: "Not saved. Nothing changed." } },
    {
      role: "alert",
      selector: "[role=alert]",
      message: "Not saved. Nothing changed.",
    }
  ),
  barRow(
    "saved",
    { words: undefined, notice: { role: "status", text: "It’s in force." } },
    { selector: "[role=status]", message: "It’s in force." }
  ),
])

const changed = (index: number): DraftWords["groups"][number] => ({
  id: `person-${String(index)}`,
  name: `Person ${String(index)}`,
  what: "Changed",
  parts: [{ label: "Added", entries: [`p${String(index)}@example.com`] }],
})
const four = {
  ...OPENS,
  opens: [],
  groups: [1, 2, 3, 4].map(changed),
}
describeStates("The people and topics a signature covers", [
  barRow(
    "one that changed",
    { words: { ...OPENS, opens: [], groups: [changed(1)] }, action: "Sign" },
    {
      selector: "[aria-label='People and topics'] li",
      message: "Person 1: changedAdded: p1@example.com",
    }
  ),
  barRow(
    "a character nobody can see in a name",
    { words: { ...four, groups: [{ ...changed(1), name: "Per\u200bson" }] } },
    {
      selector: "[aria-label='People and topics'] li span",
      message: "Per\ufffdson:",
    }
  ),
  barRow(
    "more than the bar has room for",
    { words: four, action: "Sign" },
    { selector: "[data-next]", message: "See all 4" }
  ),
  {
    state: "all of them in the list",
    render: () => (
      <AccessChanges
        words={four}
        switches={{ state: "known", tools: [] }}
        held={false}
        strength="passkey"
        busy={false}
        notice={null}
        onSave={() => Promise.resolve()}
        onBack={() => undefined}
      />
    ),
    role: "status",
    selector: "section",
    message: `Sign all of this?${four.groups
      .map(
        ({ name, parts }) =>
          `${name}: changedAdded: ${parts[0]?.entries.join() ?? ""}`
      )
      .join("")}BackSign with passkey`,
  },
])

const card = (over: Parameters<typeof passwordNotice>[0], failed = false) => (
  <PasswordNoticeSection
    notice={passwordNotice(over)}
    failed={failed}
    busy={false}
    onAnswer={() => undefined}
  />
)
describeStates("The password reminder", [
  {
    state: "one item",
    render: () => card({}),
    role: "status",
    selector: "h3",
    message: "A password is written down in one item",
  },
  {
    state: "more items than are listed",
    render: () => card({ count: 7 }),
    role: "status",
    selector: "ul li:last-child",
    message: "and 6 more",
  },
  {
    state: "the answer was not saved",
    render: () => card({}, true),
    role: "alert",
    message: "That was not saved. Try again.",
  },
  {
    state: "turned off",
    render: () => {
      stubOwnerGate({
        "/api/core/password-notice": json(200, passwordNotice({ off: true })),
      })
      return <PasswordRemindersOff />
    },
    settle: regionSays("span", "Reminders"),
    role: "status",
    selector: "span",
    message: "Reminders about written-down passwords are off.",
  },
])
