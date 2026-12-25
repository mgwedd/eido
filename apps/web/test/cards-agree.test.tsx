// @vitest-environment happy-dom
import { act } from "react"
import { afterEach, expect, test, vi } from "vitest"
import type { CoreApiTodayDueSoon } from "@eido/schemas"
import { ActivityView } from "../components/activity-view"
import { BillsCard } from "../components/bills-card"
import { TodayView } from "../components/needs-you"
import { QueueCountProvider, useQueueCount } from "../components/queue-count"
import { QueueView } from "../components/queue-view"
import { RepliesView } from "../components/replies-view"
import { clearTextDrafts } from "../lib/text-draft"
import { bill, NOW } from "./fixtures/ledger"
import { queued } from "./fixtures/queue"
import { replyIntent, YES } from "./fixtures/replies"
import {
  cancels,
  DECIDE,
  decided,
  NONCE,
  PROPOSE,
  proposed,
  serve,
  signs,
  waits,
} from "./replies-server"
import { stood } from "./stood"
import { cardPage } from "./thing-harness"
import { WAITING_TEST_TIMEOUT_MS, waitUntil } from "./wait-until"

// Cards that stand under each other in one conversation, over one gate and one core.

vi.setConfig({ testTimeout: WAITING_TEST_TIMEOUT_MS })

const page = cardPage()
afterEach(clearTextDrafts)

function Count() {
  const queue = useQueueCount()
  return (
    <output>{queue.status === "ready" ? queue.count : queue.status}</output>
  )
}
const count = () => page.el().querySelector("output")?.textContent
const waitingRows = () => page.el().querySelectorAll("[data-queue-row]").length

test("a reply that waits, goes out or is discarded is the same in Replies, Waiting and the header", async () => {
  cancels()
  /** What the gate holds. */
  let held = false
  const { to } = serve({
    [PROPOSE]: () => {
      held = true
      return proposed()
    },
    [NONCE]: waits(replyIntent(YES)),
    [DECIDE]: ({ body }: { body: unknown }) => {
      held = false
      return JSON.stringify(body).includes("rejected")
        ? { intentId: "i-1", state: "rejected" }
        : decided("executed")
    },
    "GET /api/gate/approvals": () => ({
      intents: held ? [{ ...queued[0], id: "i-1" }] : [],
    }),
  })
  await page.show(
    <QueueCountProvider>
      <Count />
      <RepliesView size="card" now={NOW} />
      <QueueView />
    </QueueCountProvider>
  )
  expect([count(), waitingRows()]).toEqual(["0", 0])
  const send = async () => {
    await page.press("Send with passkey")
  }
  act(() => page.el().querySelector<HTMLElement>("[data-reply-row]")?.click())
  await page.settle()
  await page.settle()

  await send()
  await waitUntil(
    () => count() === "1" && waitingRows() === 1,
    "a reply cancelled at the passkey is missing from what waits"
  )
  const reads = to("GET /api/gate/approvals").length
  await page.press("Discard")
  await waitUntil(
    () => count() === "0" && waitingRows() === 0,
    "a discarded reply still waits"
  )
  // One read for the header and the card.
  expect(to("GET /api/gate/approvals").length - reads).toBe(1)

  signs()
  await stood()
  await send()
  await waitUntil(() => to(DECIDE).length === 2, "it was never sent")
  await waitUntil(
    () => page.text().includes("Sent to"),
    "the reply card does not say it was sent"
  )
  expect([count(), waitingRows()]).toEqual(["0", 0])
})

test("a paid bill leaves My day, and comes back with Undo", async () => {
  let paid = false
  const due = (): CoreApiTodayDueSoon => ({
    timezone: "Europe/Berlin",
    fromDate: "2026-10-22",
    throughDate: "2027-01-20",
    entries: paid
      ? []
      : [
          {
            id: 1,
            action: "Slip fee",
            party: null,
            dueAt: "2026-10-26",
            direction: null,
            entity: { id: "e1", kind: "personal", name: "Home", tag: "home" },
            source: {
              documentId: "a".repeat(64),
              span: { start: 0, end: 5 },
            },
          },
        ],
    nextOffset: null,
  })
  serve({
    "GET /api/core/obligations": () => ({
      obligations: [bill(1, { action: "Slip fee" })],
      nextOffset: null,
    }),
    "GET /api/core/today/due-soon": due,
    "POST /api/core/obligations/1/done": () => {
      paid = true
      return { id: 1, status: "done" }
    },
    "POST /api/core/obligations/1/reopen": () => {
      paid = false
      return { id: 1, status: "open" }
    },
  })
  const onDay = () =>
    [...page.el().querySelectorAll("a")].some((link) =>
      link.textContent.startsWith("Slip fee, ")
    )
  await page.show(
    <>
      <BillsCard now={NOW} />
      <TodayView size="card" />
    </>
  )
  await waitUntil(onDay, "the bill was never on My day")
  await page.press("Paid: Slip fee")
  await waitUntil(() => !onDay(), "a paid bill stayed on My day")
  await page.press("Undo: Slip fee")
  await waitUntil(onDay, "a bill that is open again is not on My day")
})

test("what is decided in Waiting is read by What eido did", async () => {
  let done = false
  const { to } = serve({
    "GET /api/gate/approvals": () => ({
      intents: done ? [] : [{ ...queued[0], id: "i-1" }],
    }),
    [NONCE]: waits(replyIntent(YES)),
    [DECIDE]: () => {
      done = true
      return decided("executed")
    },
    "GET /api/gate/audit": { entries: [] },
  })
  signs()
  await page.show(
    <>
      <QueueView />
      <ActivityView size="card" />
    </>
  )
  const waitingLinks = () =>
    page.el().querySelectorAll('a[href="/?open=waiting"]').length
  const approve = () =>
    page.el().querySelector<HTMLButtonElement>("article button[data-strength]")
  await waitUntil(
    () => approve()?.disabled === false,
    "nothing could be approved"
  )
  expect(waitingLinks()).toBe(1)
  const reads = to("GET /api/gate/audit").length
  act(() => approve()?.click())
  await waitUntil(() => to(DECIDE).length === 1, "it was never approved")
  // One is the decided row's own, which asks whether there is an Undo.
  await waitUntil(
    () => to("GET /api/gate/audit").length === reads + 2,
    "the record was not read again"
  )
  await waitUntil(() => waitingLinks() === 0, "it still says one waits")
})
