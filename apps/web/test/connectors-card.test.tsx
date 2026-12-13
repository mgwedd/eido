// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, expect, test } from "vitest"

import { ConnectorsCard } from "../components/connectors-card"
import { gmail, thingsUnavailable } from "./fixtures/connectors"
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

function render(connectors: Parameters<typeof ConnectorsCard>[0]["state"]) {
  act(() => {
    root.render(
      <ConnectorsCard state={connectors} now={NOW} onRetry={() => undefined} />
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
  render({ status: "ready", connectors: [] })
  expect(rows().map((row) => row.textContent)).toEqual([
    "GmailNot connectedConnect",
    "DriveNot connectedConnect",
    "Proton Mail (Bridge)Not connectedConnect",
    "Proton Calendar (invitations via Bridge)Not connectedConnect",
    "SimpleFINNot connectedConnect",
    "Local foldersNot connectedConnect",
    "ThingsNot connectedConnect",
    "Apple Calendar & RemindersNot connectedConnect",
    "MessagesNot connected",
  ])
})

test("Connect goes to the connector's card on the Admin page, and Messages has none", () => {
  render({ status: "ready", connectors: [] })
  expect(links(rows()[0]!)).toEqual([
    ["Connect", "/admin/connectors#connector-gmail"],
  ])
  expect(links(rows()[5]!)).toEqual([
    ["Connect", "/admin/connectors#connector-files"],
  ])
  expect(links(rows()[6]!)).toEqual([
    ["Connect", "/admin/connectors#connector-things"],
  ])
  expect(links(rows()[8]!)).toEqual([])
})

test("a reported connector shows the gate's state and no Connect link", () => {
  render({ status: "ready", connectors: [gmail, thingsUnavailable] })
  expect(rows()[0]!.textContent).toBe("GmailHealthySynced 32 min ago")
  expect(links(rows()[0]!)).toEqual([])
  expect(rows()[6]!.textContent).toBe("ThingsUnavailableSigned out on the Mac")
})
