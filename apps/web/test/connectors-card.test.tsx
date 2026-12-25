// @vitest-environment happy-dom
import { fact } from "@eido/schemas"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, test } from "vitest"

import { ConnectorsSection } from "../components/connectors-card"
import { gmail, thingsUnavailable } from "./fixtures/connectors"
import { told } from "./fixtures/setup"
import { NOW } from "./fixtures/today"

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
})

function render(connectors: Parameters<typeof ConnectorsSection>[0]["state"]) {
  act(() => {
    root.render(
      <ConnectorsSection
        state={connectors}
        now={NOW}
        onRetry={() => undefined}
      />
    )
  })
}

const rows = () => [...container.querySelectorAll("li")]
const links = (row: Element) =>
  [...row.querySelectorAll("a")].map((a) => [
    a.textContent,
    a.getAttribute("href"),
  ])

test("on a fresh install every built-in connector is a row that reads Not connected", () => {
  render({ status: "ready", connectors: [], problems: [] })
  expect(rows().map((row) => row.textContent)).toEqual([
    "GmailNot connectedConnect",
    "Google DriveNot connectedConnect",
    "Proton Mail (Bridge)Not connectedConnect",
    "Proton Calendar (invitations via Bridge)Not connectedConnect",
    "SimpleFINNot connectedConnect",
    "Local foldersNot connectedConnect",
    "ThingsNot connectedConnect",
    "Apple Calendar & RemindersNot connectedConnect",
    "MessagesNot connected",
  ])
})

test("Connect opens that connection, and Messages has none", () => {
  render({ status: "ready", connectors: [], problems: [] })
  expect(links(rows()[0]!)).toEqual([
    ["Connect", "/?open=connections&connector=gmail"],
  ])
  expect(links(rows()[5]!)).toEqual([
    ["Connect", "/?open=connections&connector=files"],
  ])
  expect(links(rows()[6]!)).toEqual([
    ["Connect", "/?open=connections&connector=things"],
  ])
  expect(links(rows()[8]!)).toEqual([])
})

test("a reported connector shows the gate's state and no Connect link", () => {
  render({
    status: "ready",
    connectors: [gmail, thingsUnavailable],
    problems: told(fact("things.connection", "signed-out")),
  })
  expect(rows()[0]!.textContent).toBe("GmailSynced 32 min ago")
  expect(links(rows()[0]!)).toEqual([])
  expect(rows()[6]!.textContent).toMatch(
    /^ThingsStopped\. eido can read Things only while you are signed in on the Mac\./
  )
})

test("a connector turned off by a refused sign-in leads to the sign-in", () => {
  const problems = told(fact("gmail.connection", "refused"))
  expect(problems).toHaveLength(1)
  render({
    status: "ready",
    connectors: [
      { ...gmail, enabled: false, health: "open", lastError: "auth_failed" },
    ],
    problems,
  })
  expect(rows()[0]!.textContent).toBe(
    `GmailStopped. ${problems[0]?.says ?? ""} ${problems[0]?.means ?? ""}${problems[0]?.fix?.label ?? ""}`
  )
  expect(links(rows()[0]!)).toEqual([
    [problems[0]?.fix?.label, "/?open=connections&connector=gmail"],
  ])
})
