// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import DoneCard from "../components/things/done"
import { latestDeeds } from "../lib/activity"
import {
  EXECUTED_ID,
  INTENT_ID,
  autoRow,
  chainOk,
  entry,
  executedRow,
  history,
  intentRow,
  run,
} from "./fixtures/activity"
import { gmail, thingsUnavailable } from "./fixtures/connectors"
import { FAILED_ID, failedRow, refusedRow } from "./fixtures/exec-outcome"
import { pendingIntents } from "./fixtures/today"
import { buttonOf, linksOf } from "./sections"
import { serveAnswers, settled, type Answers } from "./thing-gate"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLElement
let root: Root
beforeEach(() => {
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
})

const AUDIT = "/api/gate/audit"
const NOT_RUN = "/api/gate/executions/not-run"
const CONNECTORS = "/api/gate/connector-settings"
const APPROVALS = "/api/gate/approvals"
const calm = (...entries: unknown[]): Answers => ({
  [AUDIT]: { entries },
  "/api/gate/audit/chain": chainOk,
  [NOT_RUN]: { items: [] },
  [CONNECTORS]: { connectors: [gmail] },
  [APPROVALS]: { intents: [] },
})
const show = (
  size: "card" | "full" = "card",
  params: Record<string, string> = {}
) => settled(() => root.render(<DoneCard params={params} size={size} />))
const uuid = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`
/** Something one of them did, which can be undone. */
const did = (seq: number, actor: "you" | "auto", description: string) =>
  entry(seq, {
    actor: "executor",
    displayActor: actor,
    action: "execute",
    target: uuid(seq),
    undo: "available",
    description,
  })
/** The rows of a list, without when each was. */
const list = (label: string) =>
  [...container.querySelectorAll(`ul[aria-label="${label}"] li`)].map((li) =>
    li.textContent?.replace(li.querySelector("time")?.textContent ?? "", "")
  )

test("first what stopped or waits, then what the owner did, then what went without asking", async () => {
  serveAnswers({
    ...calm(
      did(9, "you", "Moved the dentist"),
      did(8, "auto", "Marked 3 messages read"),
      did(7, "auto", "Archived 12 messages")
    ),
    [NOT_RUN]: { items: [failedRow] },
    [CONNECTORS]: { connectors: [thingsUnavailable] },
    [APPROVALS]: { intents: [...pendingIntents] },
  })
  await show()
  const words = container.textContent ?? ""
  const order = [
    "Did not go through",
    "Your Mac is signed out.",
    "2 waiting for you",
    "Moved the dentist",
    "2 done without asking",
  ].map((text) => words.indexOf(text))
  expect(order).not.toContain(-1)
  expect(order).toEqual([...order].sort((a, b) => a - b))
  expect(linksOf(container).slice(0, 2)).toEqual([
    [
      "ThingsYour Mac is signed out. Sign in there, and eido goes on.",
      "/?open=connections&connector=things",
    ],
    ["2 waiting for you", "/?open=waiting"],
  ])
  expect(words).not.toContain("Archived 12 messages")
  await settled(() => buttonOf(container, "2 done without asking")?.click())
  expect(list("Done without asking")).toEqual([
    "Marked 3 messages readUndo",
    "Archived 12 messagesUndo",
  ])
})

test("what only waits, was let go or was read is not done, and leaves a run its Undo", async () => {
  const of = run({ id: uuid(1), changes: 2, undoIds: [uuid(2), uuid(1)] })
  const step = (seq: number, action: string, description: string) =>
    entry(seq, {
      actor: "policy",
      displayActor: "auto",
      action,
      target: uuid(seq),
      description,
    })
  serveAnswers({
    ...calm(),
    [AUDIT]: {
      entries: [
        ...[20, 19, 18, 17, 16, 15].map((seq) =>
          step(seq, "intent.transition", "Asked for your approval")
        ),
        step(14, "intent.transition", "Not allowed by your rules"),
        entry(13, {
          displayActor: "auto",
          action: "audit.access.inference_use",
        }),
        // Sent without asking, and nothing can take it back.
        { ...did(12, "auto", "Sent an email from Gmail"), undo: "none" },
        { ...did(2, "auto", "Added a to-do in Things"), run: of.id },
        { ...did(1, "auto", "Added a to-do in Things"), run: of.id },
      ],
      runs: [of],
    },
  })
  await show()
  await settled(() => buttonOf(container, "3 done without asking")?.click())
  const done = list("Done without asking")
  expect(done).toHaveLength(2)
  expect(done[0]).toBe("Sent an email from Gmail")
  expect(done[1]).toContain("Undo")
  expect(container.textContent).not.toContain("Asked for your approval")
})

test("a sent email names who it went to, when the gate says", async () => {
  serveAnswers(
    calm({
      ...did(9, "you", "Sent an email from Gmail"),
      title: "Email to dana@example.invalid and 2 more",
      undo: "none",
    })
  )
  await show()
  expect(list("What you did")).toEqual([
    "Email to dana@example.invalid and 2 moreSent an email from Gmail, ",
  ])
})

test("what waits is counted though nothing is done yet", async () => {
  serveAnswers({ ...calm(), [APPROVALS]: { intents: [pendingIntents[0]] } })
  await show()
  expect(linksOf(container)).toEqual([["1 waiting for you", "/?open=waiting"]])
  expect(container.textContent).toContain("Nothing done yet.")
})

test("Undo works in the card, and the record is read again", async () => {
  const answers = calm(did(9, "you", "Moved the dentist"))
  answers[`/api/gate/executions/${uuid(9)}/undo`] = {
    id: uuid(9),
    undone: true,
  }
  const asked = serveAnswers(answers)
  await show()
  asked.length = 0
  await settled(() => buttonOf(container, "Undo: Moved the dentist")?.click())
  expect(asked.map(({ url, method }) => [url.split("?")[0], method])).toEqual([
    [`/api/gate/executions/${uuid(9)}/undo`, "POST"],
    [AUDIT, "GET"],
  ])
  expect(list("What you did")).toEqual(["Moved the dentistUndone"])
})

test("the card keeps to three, and the rest is at full size", async () => {
  serveAnswers({
    ...calm(),
    [AUDIT]: {
      entries: [1, 2, 3, 4].map((n) =>
        did(10 - n, "you", `Lorem ${String(n)}`)
      ),
      nextBefore: 6,
    },
  })
  await show()
  expect(list("What you did")).toHaveLength(3)
  // The card's own header opens it at full size.
  expect(linksOf(container)).toEqual([])
})

test("signing in is only in the full record, and a refused one is on the card too", async () => {
  const session = (seq: number, action: string, description: string) =>
    entry(seq, {
      displayActor: "you",
      actor: "gate",
      action,
      target: `session-${String(seq)}`,
      description,
    })
  serveAnswers(
    calm(
      session(9, "session.created", "You signed in"),
      session(8, "session.login_refused.bad_signature", "Sign-in refused"),
      session(7, "session.logged_out", "You signed out"),
      did(6, "you", "Moved the dentist")
    )
  )
  await show()
  expect(container.textContent).not.toContain("You signed")
  expect(container.textContent).toContain("Sign-in refused")
  expect(list("What you did")).toHaveLength(2)
  await show("full")
  expect(container.textContent).toContain("You signed in")
  expect(container.textContent).toContain("You signed out")
})

test("how far back the count goes is said while the record goes on", async () => {
  const entries = [did(8, "auto", "Lorem")]
  serveAnswers({ ...calm(), [AUDIT]: { entries, nextBefore: 8 } })
  await show()
  expect(container.querySelector("button[aria-expanded]")?.textContent).toMatch(
    /^1 done without askingSince /
  )
})

test("a change that did not run is not listed as done", async () => {
  serveAnswers({
    ...calm(
      entry(9, {
        displayActor: "you",
        actor: "approver",
        target: FAILED_ID,
        description: "You approved it",
      })
    ),
    [NOT_RUN]: { items: [failedRow] },
  })
  await show()
  expect(container.textContent).toContain("Did not go through")
  expect(container.textContent).not.toContain("You approved it")
})

test.each(["card", "full"] as const)(
  "at %s size a gate that does not answer is said once, and Retry reads everything again",
  async (size) => {
    const answers: Answers = Object.fromEntries(
      Object.keys(calm()).map((path) => [path, "network"])
    )
    serveAnswers(answers)
    await show(size)
    const alerts = () =>
      [...container.querySelectorAll("[role=alert]")].map((a) => a.textContent)
    expect(alerts()).toEqual([
      "Offline. What eido did is not kept on this device.",
    ])
    Object.assign(answers, {
      ...calm(did(9, "you", "Moved the dentist")),
      [APPROVALS]: { intents: [...pendingIntents] },
    })
    const retry = [...container.querySelectorAll("button")]
      .filter((button) => button.textContent === "Retry")
      .at(-1)
    await settled(() => retry?.click())
    expect(alerts()).toEqual([])
    expect(container.textContent).toContain("Moved the dentist")
    expect(container.textContent).toContain("2 waiting for you")
  }
)

test("parts that could not be read are named together beside the record", async () => {
  const answers: Answers = {
    ...calm(did(9, "you", "Moved the dentist")),
    [NOT_RUN]: 503,
    [CONNECTORS]: 503,
    [APPROVALS]: 503,
  }
  serveAnswers(answers)
  await show()
  expect(container.querySelector("[role=alert]")?.textContent).toBe(
    "Couldn't load what did not run, your connections, and what waits for you."
  )
  Object.assign(answers, calm(did(9, "you", "Moved the dentist")), {
    [NOT_RUN]: { items: [failedRow] },
  })
  await settled(() => buttonOf(container, "Retry")?.click())
  expect(container.querySelector("[role=alert]")).toBeNull()
  expect(container.textContent).toContain("Did not go through")
})

test("a signed-out read of what waits goes to unlock", async () => {
  const replace = vi.fn()
  vi.stubGlobal("location", { pathname: "/", search: "?open=done", replace })
  serveAnswers({ ...calm(), [APPROVALS]: 401 })
  await show()
  expect(replace).toHaveBeenCalledWith(
    "/unlock?next=%2F%3Fopen%3Ddone&expired=1"
  )
})

test("full size has the record's check, the switch for reads, and every reason open", async () => {
  serveAnswers({ ...calm(autoRow), [NOT_RUN]: { items: [refusedRow] } })
  await show("full")
  expect(buttonOf(container, "Check again")).toBeDefined()
  expect(container.querySelector("[role=switch]")).not.toBeNull()
  expect(buttonOf(container, "Retry: Email · Send")).toBeDefined()
  expect(container.querySelector("li[data-kind]")).not.toBeNull()
})

test("one change opens with what can still be done about it and its steps", async () => {
  serveAnswers({
    ...calm({ ...intentRow, target: FAILED_ID }),
    [NOT_RUN]: { items: [refusedRow, failedRow] },
    [`/api/gate/approvals/${FAILED_ID}/history`]: {
      ...history,
      intentId: FAILED_ID,
    },
  })
  await show("card", { intent: FAILED_ID })
  expect(container.querySelectorAll("li[data-outcome]")).toHaveLength(1)
  expect(container.querySelector("[data-outcome-text]")).not.toBeNull()
  expect(container.querySelectorAll("ol > li")).toHaveLength(2)
})

test("a change is one row, the one that can be undone, whoever approved it", () => {
  const approved = entry(131, {
    actor: "approver",
    displayActor: "you",
    target: EXECUTED_ID,
  })
  const undone = { ...executedRow, undo: "done" } as const
  const undo = entry(140, {
    actor: "executor",
    displayActor: "you",
    action: "undo",
    target: EXECUTED_ID,
  })
  const alone = entry(100, { displayActor: "you", target: "settings" })
  const other = { ...intentRow, target: INTENT_ID }
  const entries = [undo, approved, undone, other, alone]
  expect(latestDeeds(entries, "auto")).toEqual([undone])
  expect(latestDeeds(entries, "you")).toEqual([other, alone])
  expect(latestDeeds(entries, "you", [INTENT_ID])).toEqual([alone])
})
