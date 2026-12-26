// @vitest-environment happy-dom
import type { ReactElement } from "react"
import { vi } from "vitest"
import type { StackUpdate } from "@eido/schemas"
import HealthCard from "@/components/health/health-card"
import SetupCard from "@/components/setup/setup-card"
import UpdateCard from "@/components/update/update-card"
import { json, offline, refusal, stubGate, type Table } from "./card-harness"
import {
  changed,
  fresh,
  last,
  offer,
  problem,
  run,
  settled,
  setup,
  update,
} from "./fixtures/setup"
import { describeStates, type StateCase } from "./render-states"
import { waitUntil } from "./wait-until"

const router = { push: vi.fn() }
vi.mock("next/navigation", () => ({
  usePathname: () => "/",
  useRouter: () => router,
}))

/** One state: what the gate answers, and the region that then says `message`. */
const state = (
  name: string,
  card: ReactElement,
  table: Table,
  message: string,
  over: Partial<StateCase> = {}
): StateCase => ({
  state: name,
  render: () => {
    stubGate(table)
    return card
  },
  settle: async (container) => {
    await waitUntil(
      () => container.querySelector('[data-slot="skeleton"]') === null,
      "the card never loaded"
    )
  },
  role: "status",
  message,
  ...over,
})
const alert = { role: "alert" } as const

const AWAY = "eido is not answering on the Mac."
const SIGNED_OUT = "You are signed out."
const UNREADABLE = "eido sent an answer this page cannot read."

const setupCard = <SetupCard params={{}} size="card" />
const headline = { selector: "h3" }
describeStates("SetupCard", [
  {
    state: "loading",
    render: () => setupCard,
    role: "status",
    message: "Loading setup…",
  },
  state(
    "a new install",
    setupCard,
    { "/setup": json(fresh) },
    "Do phone",
    headline
  ),
  state(
    "after an update",
    setupCard,
    { "/setup": json(changed) },
    "Do connect",
    headline
  ),
  state(
    "done",
    setupCard,
    { "/setup": json(settled) },
    "Setup is done",
    headline
  ),
  state("the gate is away", setupCard, { "/setup": offline }, AWAY, alert),
  state(
    "the part that runs eido is away",
    setupCard,
    { "/setup": json(setup({ mac: "not-answering" })) },
    "The part that keeps eido running is not answering on the Mac.",
    alert
  ),
  state(
    "signed out",
    setupCard,
    { "/setup": () => refusal(401, "unauthenticated") },
    SIGNED_OUT,
    alert
  ),
  state(
    "an answer it cannot read",
    setupCard,
    { "/setup": json({ mac: 1 }) },
    UNREADABLE,
    alert
  ),
])

const healthCard = <HealthCard params={{}} size="card" />
const health = { selector: '[data-region="health"]' }
describeStates("HealthCard", [
  {
    state: "loading",
    render: () => healthCard,
    role: "status",
    message: "Checking eido…",
  },
  state(
    "all is well",
    healthCard,
    { "/setup": json(settled) },
    "Everything works",
    health
  ),
  state(
    "only something worth knowing",
    healthCard,
    { "/setup": json(setup({ problems: [problem({ level: "note" })] })) },
    "Everything works",
    health
  ),
  state(
    "one problem",
    healthCard,
    { "/setup": json(setup({ problems: [problem()] })) },
    "One thing needs you",
    health
  ),
  state(
    "the part that runs eido is away",
    healthCard,
    { "/setup": json(setup({ mac: "not-answering" })) },
    "Only half of eido is answering",
    health
  ),
  state("the gate is away", healthCard, { "/setup": offline }, AWAY, alert),
  state(
    "signed out",
    healthCard,
    { "/setup": () => refusal(401, "unauthenticated") },
    SIGNED_OUT,
    alert
  ),
])

const updateCard = <UpdateCard params={{}} size="card" />
const updating = (over: Partial<StackUpdate>): Table => ({
  "/update": json(update(over)),
  "/update/seen": json({}),
})
const looked = "2026-12-24T08:00:00.000Z"
/** A blocked card's sentence, which stands beside a mark. */
const blocked = (
  reason: NonNullable<StackUpdate["blocked"]>,
  message: string
): StateCase =>
  state(
    `blocked: ${reason}`,
    updateCard,
    updating({ blocked: reason }),
    message,
    {
      selector: "[data-region=blocked] p",
    }
  )
const ended = (
  result: NonNullable<StackUpdate["last"]>["result"],
  why: NonNullable<StackUpdate["last"]>["why"],
  message: string
): StateCase =>
  state(
    `ended: ${result}, ${why ?? "no reason"}`,
    updateCard,
    updating({ last: last({ result, ...(why === undefined ? {} : { why }) }) }),
    message
  )
const MEANWHILE =
  "This takes a few minutes. eido keeps working, and you can leave this page."
const GONE = "eido is away for about a minute. This page comes back by itself."
const WENT_BACK =
  "The last update did not work, so eido went back to the version before it.Nothing was lost."
const NOTHING = "The last update stopped before it changed anything."
const STUCK =
  "The last update did not finish, and eido could not go back by itself.Your data is safe, and there is a copy from before the update."

describeStates("UpdateCard", [
  {
    state: "loading",
    render: () => updateCard,
    role: "status",
    message: "Loading updates…",
  },
  state("never looked", updateCard, updating({}), ""),
  state(
    "up to date",
    updateCard,
    updating({ lookedAt: looked }),
    "eido is up to date"
  ),
  state(
    "looking",
    updateCard,
    updating({ looking: true }),
    "Looking for updates…"
  ),
  state(
    "an offer",
    updateCard,
    updating({ offer: offer() }),
    "A newer eido is ready"
  ),
  state(
    "offline",
    updateCard,
    updating({ lookProblem: "offline" }),
    "The Mac could not reach GitHubCheck the Mac's internet, then look again."
  ),
  state(
    "GitHub refused",
    updateCard,
    updating({ lookProblem: "github_refused" }),
    "GitHub gave no answer it could useIt limits how often anyone may ask. Look again in an hour or so."
  ),
  state(
    "still tested",
    updateCard,
    updating({ lookProblem: "checks_waiting" }),
    "A newer version is still being testedLook again later. That can take an hour."
  ),
  state(
    "did not pass",
    updateCard,
    updating({ lookProblem: "checks_failed" }),
    "The newest version did not pass its testsIt is not offered. The next one that passes will be."
  ),
  state(
    "not a released version",
    updateCard,
    updating({ lookProblem: "not_on_main" }),
    "The version on this Mac is not a released oneeido cannot update it here. Update it in Terminal on the Mac, the way it was installed."
  ),
  blocked(
    "split_plane",
    "This Mac runs eido under accounts of its own, so updates go in through Terminal."
  ),
  blocked(
    "no_login_agent",
    "eido can update itself once it starts when you log in."
  ),
  blocked("no_running_version", "eido does not know which version is running."),
  blocked("newer_node_needed", "The next eido needs a newer Node on this Mac."),
  blocked("disk_full", "There is too little room on the disk for an update."),
  blocked(
    "unsupported",
    "On this kind of computer updates go in through Terminal."
  ),
  ...(
    [
      ["getting", `Getting the new version${MEANWHILE}`],
      ["building", `Building the new version${MEANWHILE}`],
      ["stopping", `Stopping the old version${GONE}`],
      ["copying", `Copying your data, to be able to go back${GONE}`],
      ["trying", `Trying the new version${GONE}`],
      ["starting", `Starting the new version${GONE}`],
      ["going-back", `Going back to the version before${GONE}`],
    ] as const
  ).map(([phase, message]) =>
    state(
      `running: ${phase}`,
      updateCard,
      updating({ run: run(phase) }),
      message
    )
  ),
  ended("installed", undefined, "eido is updated"),
  ended(
    "nothing_changed",
    "download_failed",
    `${NOTHING} It could not be downloaded.`
  ),
  ended(
    "nothing_changed",
    "build_failed",
    `${NOTHING} It could not be built on this Mac.`
  ),
  ended(
    "went_back",
    "did_not_start",
    `${WENT_BACK} The new version did not start.`
  ),
  ended("went_back", undefined, `${WENT_BACK} eido does not know why.`),
  ended(
    "stuck",
    "did_not_answer",
    `${STUCK} The new version started and did not answer.`
  ),
  state("the gate is away", updateCard, { "/update": offline }, AWAY, alert),
  state(
    "the part that runs eido is away",
    updateCard,
    { "/update": () => refusal(503, "supervisor_unavailable") },
    "The part that keeps eido running is not answering on the Mac.",
    alert
  ),
  state(
    "signed out",
    updateCard,
    { "/update": () => refusal(401, "unauthenticated") },
    SIGNED_OUT,
    alert
  ),
])
