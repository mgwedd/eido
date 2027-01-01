// @vitest-environment happy-dom
import { fact } from "@eido/schemas"
import { act, type ReactNode } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import type { CoreApiTodayDueSoon } from "@eido/schemas"
import {
  QueueCountProvider,
  useRefreshQueueCount,
} from "../components/queue-count"
import { ThingTitleProvider } from "../components/things/context"
import DayCard from "../components/things/day"
import { useSettingsChanged } from "../hooks/use-settings-changed"
import { gmail, protonMailOpen } from "./fixtures/connectors"
import { failedRow, unknownRow } from "./fixtures/exec-outcome"
import { setup, told } from "./fixtures/setup"
import {
  coreRoutines,
  gateRoutines,
  inForce,
  run,
} from "./fixtures/from-routines"
import { briefWith, pendingIntents } from "./fixtures/today"
import { emptyEventsReply, eventsReply } from "./fixtures/today-events"
import { buttonOf, linksOf, sectionOf } from "./sections"
import { serveAnswers, settled, type Answers } from "./thing-gate"
import { waitUntil } from "./wait-until"

vi.mock("next/navigation", () => ({ usePathname: () => "/" }))

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLElement
let root: Root
let title: string | null = null
beforeEach(() => {
  vi.useFakeTimers({
    toFake: ["Date", "setInterval", "clearInterval"],
    now: new Date("2026-10-18T08:00:00.000Z"),
  })
  localStorage.clear()
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const bill = (
  id: number,
  action: string,
  dueAt: string,
  entity = "e1"
): CoreApiTodayDueSoon["entries"][number] => ({
  id,
  action,
  party: null,
  dueAt,
  direction: null,
  entity: { id: entity, kind: "personal", name: entity, tag: entity },
  source: { documentId: "a".repeat(64), span: { start: 0, end: 5 } },
})

const APPROVALS = "/api/gate/approvals"
const EVENTS = "/api/core/today/events"
const NOT_RUN = "/api/gate/executions/not-run"
const CONNECTORS = "/api/gate/connector-settings"
const ROUTINES = "/api/gate/routines"
const RUNS = "/api/core/routines"
const full = (): Answers => ({
  [APPROVALS]: { intents: [...pendingIntents] },
  [NOT_RUN]: { items: [] },
  [EVENTS]: eventsReply,
  "/api/core/brief/latest": briefWith([]),
  "/api/core/today/due-soon": {
    timezone: "Europe/Berlin",
    fromDate: "2026-10-18",
    throughDate: "2027-01-16",
    entries: [
      bill(2, "Lorem fee", "2026-10-20"),
      bill(1, "Dolor fee", "2026-10-19", "e2"),
    ],
    nextOffset: null,
  },
  "/api/core/entities": { entities: [] },
  [CONNECTORS]: { connectors: [gmail] },
  [ROUTINES]: gateRoutines({ suggested: [] }),
  [RUNS]: coreRoutines([]),
  "/api/gate/audit": { entries: [] },
})

const show = (
  params: Record<string, string> = {},
  size: "card" | "full" = "card",
  around: (card: ReactNode) => ReactNode = (card) => card
) =>
  settled(() =>
    root.render(
      around(
        <ThingTitleProvider value={(next) => void (title = next)}>
          <DayCard params={params} size={size} />
        </ThingTitleProvider>
      )
    )
  )
const chips = () =>
  linksOf(container).filter(([, href]) => !href?.startsWith("/?open=document"))

test("the card is the day and what asks for the owner, the brief one of them", async () => {
  serveAnswers(full())
  await show()
  expect(title).toBe("Sunday")
  expect(container.querySelector("[aria-current=time]")?.textContent).toBe(
    "Now, 10:00 AM"
  )
  expect(chips()).toEqual([
    ["2 waiting for you", "/?open=waiting"],
    ["Dolor fee, Tomorrow", "/?open=bills&obligation=1"],
    ["Morning brief, 1", "/?open=day&full=1"],
  ])
  expect(container.querySelector("h1, h2")).toBeNull()
  expect(container.querySelector("[role=alert]")).toBeNull()
})

test("what the brief says is overdue stays on the card, but for the bill a chip names", async () => {
  const overdue = (id: string) => ({
    kind: "overdue" as const,
    text: `Lorem ${id}: 3 days overdue`,
    ledger: { type: "obligation" as const, id },
    source: { documentId: "b".repeat(64), span: { start: 0, end: 4 } },
  })
  serveAnswers({
    ...full(),
    "/api/core/brief/latest": briefWith([
      overdue("1"),
      overdue("21"),
      { kind: "more", text: "4 more", count: 4, ledger: { type: "ledger" } },
    ]),
  })
  await show()
  expect(chips().slice(1)).toEqual([
    ["Dolor fee, Tomorrow", "/?open=bills&obligation=1"],
    ["Morning brief, 7", "/?open=day&full=1"],
    ["Lorem 21: 3 days overdue", "/?open=bills&obligation=21"],
  ])
})

test("what stopped comes first among the chips", async () => {
  const refused = { ...gmail, enabled: false, lastError: "auth_failed" }
  const answers: Answers = {
    ...full(),
    [NOT_RUN]: { items: [unknownRow] },
    [CONNECTORS]: { connectors: [refused] },
  }
  serveAnswers(answers)
  await show()
  expect(chips().slice(0, 3)).toEqual([
    ["1 change may not have gone through", "/?open=done"],
    ["Gmail stopped", "/?open=connections&connector=gmail"],
    ["2 waiting for you", "/?open=waiting"],
  ])

  act(() => root.unmount())
  root = createRoot(container)
  answers[CONNECTORS] = { connectors: [refused, protonMailOpen] }
  answers["/api/gate/setup"] = setup({
    problems: told(fact("proton-mail.connection", "not-answering")),
  })
  await show()
  expect(chips()[1]).toEqual([
    "Several connections stopped",
    "/?open=connections",
  ])
})

test("a routine that could not do a step and one that Claude suggests each lead to it", async () => {
  const at = "2026-10-17T20:00:00.000Z"
  const answers: Answers = {
    ...full(),
    [ROUTINES]: gateRoutines(),
    [RUNS]: coreRoutines([run({ at })]),
  }
  serveAnswers(answers)
  await show()
  expect(chips().slice(0, 3)).toEqual([
    [
      "A step did not run: Friday round-up",
      "/?open=routines&routine=friday-round-up",
    ],
    ["2 waiting for you", "/?open=waiting"],
    [
      "Claude suggests a routine: Reply to the surveyor",
      "/?open=routines&suggested=suggestion-1",
    ],
  ])

  act(() => root.unmount())
  root = createRoot(container)
  await show({}, "full")
  const needs = sectionOf(container, "Needs you")
  expect(linksOf(needs).map(([, href]) => href)).toEqual([
    "/?open=routines&routine=friday-round-up",
    "/?open=waiting&intent=intent-old",
    "/?open=waiting&intent=intent-new",
    "/?open=routines&suggested=suggestion-1",
  ])
  expect(needs?.textContent).toContain("4 items need you")
  expect(needs?.textContent).toContain(
    "Friday round-upA step did not run. Your rules no longer allow it"
  )
  expect(needs?.textContent).toContain(
    "Reply to the surveyorClaude suggests it. Nothing runs until you turn it on"
  )
})

test("a suggestion shows though core does not say how the routines ran", async () => {
  const answers: Answers = {
    ...full(),
    [ROUTINES]: gateRoutines(),
    [RUNS]: 503,
  }
  serveAnswers(answers)
  await show()
  const suggested = "/?open=routines&suggested=suggestion-1"
  expect(chips()).toContainEqual([
    "Claude suggests a routine: Reply to the surveyor",
    suggested,
  ])
  expect(container.querySelector("[role=alert]")?.textContent).toBe(
    "Couldn't load your routines."
  )

  act(() => root.unmount())
  root = createRoot(container)
  await show({}, "full")
  const needs = sectionOf(container, "Needs you")
  expect(linksOf(needs).at(-1)?.[1]).toBe(suggested)
  expect(needs?.querySelector("[role=alert]")?.textContent).toBe(
    "Couldn't check your routines."
  )
})

test("several routines that ask are one chip each way, which opens them all", async () => {
  const other = { id: "second", name: "Second" }
  const [suggested] = gateRoutines().suggested
  if (suggested === undefined) throw new Error("no suggestion")
  const history = [run({ at: "2026-10-17T20:00:00.000Z" })]
  serveAnswers({
    ...full(),
    [ROUTINES]: gateRoutines({
      routines: [inForce(), inForce(other)],
      suggested: [suggested, { ...suggested, id: "suggestion-2" }],
    }),
    [RUNS]: {
      ...coreRoutines(),
      routines: [
        ...coreRoutines(history).routines,
        ...coreRoutines(history, other.id).routines,
      ],
    },
  })
  await show()
  expect(chips().filter(([, href]) => href === "/?open=routines")).toEqual([
    ["Steps did not run in 2 routines", "/?open=routines"],
    ["Claude suggests 2 routines", "/?open=routines"],
  ])
})

test("what waits stays when the routines cannot be read, and Retry reads only them", async () => {
  const answers: Answers = { ...full(), [RUNS]: 503 }
  const asked = serveAnswers(answers)
  await show({}, "full")
  const needs = () => sectionOf(container, "Needs you")
  expect(needs()?.querySelectorAll("li")).toHaveLength(2)
  expect(needs()?.querySelector("[role=alert]")?.textContent).toBe(
    "Couldn't check your routines."
  )
  answers[RUNS] = coreRoutines([])
  asked.length = 0
  await settled(() => buttonOf(needs(), "Retry")?.click())
  expect(needs()?.querySelector("[role=alert]")).toBeNull()
  expect(asked.map(({ url }) => url).sort()).toEqual([RUNS, ROUTINES])
})

test("a change to the routines in another card is read here", async () => {
  const answers: Answers = { ...full(), [ROUTINES]: gateRoutines() }
  serveAnswers(answers)
  let changed = () => undefined as void
  function Other() {
    changed = useSettingsChanged(() => undefined)
    return null
  }
  await show({}, "card", (card) => (
    <>
      <Other />
      {card}
    </>
  ))
  const suggests = () => container.textContent?.includes("Claude suggests")
  expect(suggests()).toBe(true)
  answers[ROUTINES] = gateRoutines({ suggested: [] })
  await settled(changed)
  expect(suggests()).toBe(false)
})

test("the chips come together, so a late one never moves the one under the thumb", async () => {
  let connect = () => undefined as void
  const refused = { ...gmail, enabled: false, lastError: "auth_failed" }
  serveAnswers(full())
  const answered = globalThis.fetch
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>((url, init) =>
      typeof url === "string" && url.startsWith(CONNECTORS)
        ? new Promise((resolve) => {
            connect = () => resolve(Response.json({ connectors: [refused] }))
          })
        : answered(url, init)
    )
  )
  await show()
  const asks = () => chips().slice(0, 2)
  expect(container.textContent).not.toContain("waiting for you")
  expect(container.querySelector("[data-slot=skeleton]")).not.toBeNull()
  await settled(connect)
  expect(asks()).toEqual([
    ["Gmail stopped", "/?open=connections&connector=gmail"],
    ["2 waiting for you", "/?open=waiting"],
  ])
  expect(container.querySelector("[data-slot=skeleton]")).toBeNull()
})

test("a day that asks nothing is one line", async () => {
  serveAnswers({
    ...full(),
    [APPROVALS]: { intents: [] },
    [EVENTS]: emptyEventsReply,
    "/api/core/brief/latest": 404,
    "/api/core/today/due-soon": {
      timezone: "Europe/Berlin",
      fromDate: "2026-10-18",
      throughDate: "2027-01-16",
      entries: [],
      nextOffset: null,
    },
  })
  await show()
  expect(container.textContent).toBe("Nothing on your calendar today.")
})

test("with nothing answering the card says it once, and Retry reads what failed", async () => {
  const answers: Answers = Object.fromEntries(
    Object.keys(full()).map((path) => [path, "network"])
  )
  answers[EVENTS] = eventsReply
  const asked = serveAnswers(answers)
  await show()
  const alerts = () =>
    [...container.querySelectorAll("[role=alert]")].map((a) => a.textContent)
  expect(alerts()).toEqual([
    "Couldn't load what waits for you, your routines, the morning brief, what is due, and your connections.",
  ])
  Object.assign(answers, full())
  asked.length = 0
  await settled(() => buttonOf(container, "Retry")?.click())
  expect(alerts()).toEqual([])
  expect(chips()[0]?.[0]).toBe("2 waiting for you")
  expect(asked.some(({ url }) => url === EVENTS)).toBe(false)
})

test("a day of which nothing can be read says so in one short sentence", async () => {
  serveAnswers(
    Object.fromEntries(Object.keys(full()).map((path) => [path, "network"]))
  )
  await show()
  expect(
    [...container.querySelectorAll("[role=alert]")].map((a) => a.textContent)
  ).toEqual(["Couldn't load your day."])
})

test("says when it could not check whether changes went through", async () => {
  const answers: Answers = { ...full(), [NOT_RUN]: 503 }
  serveAnswers(answers)
  await show()
  expect(container.querySelector("[role=alert]")?.textContent).toBe(
    "Couldn't check whether your changes went through."
  )
  answers[NOT_RUN] = { items: [failedRow] }
  vi.setSystemTime(new Date(Date.parse(failedRow.at) + 60_000))
  await settled(() => buttonOf(container, "Retry")?.click())
  expect(chips()[0]?.[0]).toBe("1 change did not go through")
})

test("a signed-out card goes to unlock and shows no error", async () => {
  const replace = vi.fn()
  vi.stubGlobal("location", {
    pathname: "/",
    search: "?open=day",
    origin: "https://web.invalid",
    replace,
  })
  serveAnswers(
    Object.fromEntries(Object.keys(full()).map((path) => [path, 401]))
  )
  await show()
  expect(replace).toHaveBeenCalledWith(
    "/unlock?next=%2F%3Fopen%3Dday&expired=1"
  )
  expect(container.querySelector("[role=alert]")).toBeNull()
})

test("now moves on by the minute", async () => {
  serveAnswers(full())
  await show()
  act(() => void vi.advanceTimersByTime(5 * 60_000))
  expect(container.querySelector("[aria-current=time]")?.textContent).toBe(
    "Now, 10:05 AM"
  )
})

test("an approval decided in another card is no longer counted here", async () => {
  const answers = full()
  serveAnswers(answers)
  let recount = () => undefined as void
  function Other() {
    recount = useRefreshQueueCount()
    return null
  }
  await show({}, "card", (card) => (
    <QueueCountProvider>
      <Other />
      {card}
    </QueueCountProvider>
  ))
  expect(chips()[0]?.[0]).toBe("2 waiting for you")
  answers[APPROVALS] = { intents: [pendingIntents[0]] }
  await settled(recount)
  await waitUntil(
    () => chips()[0]?.[0] === "1 waiting for you",
    "the day still counts it"
  )
})

test("full size has every part, each under its name", async () => {
  serveAnswers(full())
  await show({}, "full")
  expect(title).toBe("Sunday, October 18")
  expect(
    [...container.querySelectorAll("h3")].map((h3) => h3.textContent)
  ).toEqual([
    "Needs you",
    "Morning brief",
    "Due soon",
    "Done on its own",
    "Connections",
  ])
})

const due = () =>
  [...(sectionOf(container, "Due soon")?.querySelectorAll("li a") ?? [])]
    .map((a) => a.textContent)
    .filter((text) => text !== "")

test("the business in the address is the one shown, and a pick is kept for next time", async () => {
  serveAnswers(full())
  await show({ entity: "e2" }, "full")
  expect(due()).toEqual(["Dolor fee"])
  await settled(() => buttonOf(container, "e1")?.click())
  expect(due()).toEqual(["Lorem fee"])
  act(() => root.unmount())
  root = createRoot(container)
  await show({}, "full")
  expect(due()).toEqual(["Lorem fee"])
})

test("another business named while the card is up is the one shown", async () => {
  serveAnswers(full())
  await show({ entity: "e2" }, "full")
  await show({ entity: "e1" }, "full")
  expect(due()).toEqual(["Lorem fee"])
})

test("the filter works where nothing can be stored", async () => {
  const blocked = () => {
    throw new Error("blocked")
  }
  vi.stubGlobal("localStorage", { getItem: blocked, setItem: blocked })
  serveAnswers(full())
  await show({}, "full")
  expect(due()).toHaveLength(2)
  await settled(() => buttonOf(container, "e2")?.click())
  expect(due()).toEqual(["Dolor fee"])
})
