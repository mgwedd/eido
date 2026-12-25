// @vitest-environment happy-dom
import { RoutineDraft } from "../components/routines/routine-draft"
import RoutinesThing from "../components/things/routines"
import { rentNote, routineRuns, routinesView } from "./fixtures/routines"
import { describeStates, type StateCase } from "./render-states"
import { answerFetch, NETWORK_DOWN } from "./thing-harness"
import { waitUntil } from "./wait-until"

const card = () => <RoutinesThing params={{}} size="full" />
const draft = () => <RoutineDraft draft={{ routine: rentNote }} />

/** Says what the gate and core answer before the card asks them. */
const against =
  (answer: Parameters<typeof answerFetch>[0], tree = card) =>
  () => {
    answerFetch(answer)
    return tree()
  }
const shows = (selector: string) => (container: HTMLElement) =>
  waitUntil(
    () => container.querySelector(selector) !== null,
    `no ${selector} came up`
  )
const press = (label: string) => (container: HTMLElement) => {
  const button = [...container.querySelectorAll("button")].find(
    (one) => one.textContent === label
  )
  if (button === undefined) throw new Error(`no button ${label}`)
  button.click()
  return Promise.resolve()
}
const read = ({ path }: { path: string }) =>
  path === "/api/gate/routines"
    ? routinesView()
    : path === "/api/core/routines"
      ? routineRuns
      : undefined

const states: StateCase[] = [
  {
    state: "loading",
    render: card,
    role: "status",
    message: "Loading your routines…",
  },
  {
    state: "the session ended",
    render: against(() => new Response(null, { status: 401 })),
    settle: shows("[role=alert]"),
    role: "alert",
    message: "Your session ended.",
  },
  {
    state: "gate unreachable",
    render: against(() => NETWORK_DOWN),
    settle: shows("[role=alert]"),
    role: "alert",
    message:
      "Eido on your Mac did not answer. Check that Tailscale is connected.",
  },
  {
    state: "an answer that is no list",
    render: against(() => ({ routines: "none" })),
    settle: shows("[role=alert]"),
    role: "alert",
    message: "Your routines could not be read.",
  },
  {
    state: "no routines",
    render: against(({ path }) =>
      path === "/api/gate/routines" ? routinesView([]) : read({ path })
    ),
    settle: shows("[role=status]:not(.sr-only)"),
    role: "status",
    selector: "[role=status]:not(.sr-only)",
    message: "No routines yet.",
  },
  {
    state: "core did not answer",
    render: against(({ path }) =>
      path === "/api/gate/routines" ? routinesView() : undefined
    ),
    settle: shows("[role=alert]"),
    role: "alert",
    message: "When they run could not be read.",
  },
  {
    state: "a try that runs",
    render: against(
      ({ path }) =>
        path === "/api/core/routines/try"
          ? new Promise(() => undefined)
          : read({ path }),
      draft
    ),
    settle: shows("[data-sentence]"),
    interact: press("Try it once"),
    role: "status",
    message: "Trying it…",
  },
  {
    state: "a drafted routine while the list loads",
    render: draft,
    role: "status",
    message: "Loading your routines…",
  },
]

describeStates("the Routines card", states)
