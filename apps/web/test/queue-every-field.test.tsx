// @vitest-environment happy-dom
import { createHash } from "node:crypto"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, describe, expect, test, vi } from "vitest"
import type { Intent } from "@eido/schemas"
import { CONFIRM_NOT_SHOWN } from "../components/queue-bodies"
import { QueueView } from "../components/queue-view"
import { ANSWER_NOT_SHOWN, NOT_SHOWN } from "../lib/queue/card"
import { FULL_INTENTS } from "./fixtures/approvals"
import { WAITING_TEST_TIMEOUT_MS, waitUntil } from "./wait-until"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

const KINDS = Object.keys(FULL_INTENTS) as Intent["kind"][]

/**
 * How a value reads on screen where it is not shown as it was sent: by kind and path, or by path
 * for every kind. Written by hand from the design, never taken from the code.
 */
const READS_AS: Readonly<Record<string, string>> = {
  sensitivity: "MarkedSensitive",
  "email.send connector": "owner@example.invalid (Gmail)",
  "email.send recipientDomains[0].kind": "dana@yard.example.invalid · Business",
  "email.send recipientDomains[1].kind": "copy@mail.example.invalid · Personal",
  "email.send replies.see": "Claude gets a short summary of the replies",
  "email.send replies.hide[0]": "with account numbers and amounts hidden",
  "email.send replies.hide[1]": "with account numbers and amounts hidden",
  "email.send replies.days": "for 21 days after it is sent",
  "email.reply connector": "FromProton Mail",
  "email.reply args.replyAll": "Reply to allYes",
  "email.forward connector": "FromGmail",
  "email.draft connector": "FromGmail",
  "email.label connector": "AccountGmail",
  "email.archive connector": "AccountGmail",
  "email.markRead connector": "AccountGmail",
  "email.markRead args.read": "Mark as readNo",
  "email.sort connector": "AccountGmail",
  "email.sort args.count": "Clear 4,812 emails",
  "email.sort args.groups[0].count": "2,900",
  "email.sort args.groups[0].change.to": "Archive, label “Reading”",
  "email.sort args.groups[0].change.read": "“Reading”, mark read",
  "email.sort args.groups[1].count": "1,912",
  "email.sort args.groups[1].change.to": "Move to “Paperwork”",
  // Nothing after the folder: it is not marked read.
  "email.sort args.groups[1].change.read": "Move to “Paperwork”1,912",
  "email.trash connector": "AccountGmail",
  "email.untrash connector": "AccountGmail",
  "calendar.create args.start": "Thu, Dec 24, 2026, 4:00 to 4:30 PM UTC",
  "calendar.create args.end": "Thu, Dec 24, 2026, 4:00 to 4:30 PM UTC",
  // Hours on the line are what an event that is not all day looks like.
  "calendar.create args.allDay": "4:00 to 4:30 PM",
  "calendar.edit args.start": "Mon, Dec 28 to Tue, Dec 29, 2026",
  "calendar.edit args.end": "Mon, Dec 28 to Tue, Dec 29, 2026",
  "calendar.edit args.allDay": "Dec 29, 2026, all day",
  // A text to one person: its conversation is the service and the number, each on its own row.
  "messages.send args.conversation": "+15550100",
  "reminder.create args.due": "DueWed, Dec 30, 2026, 2:00 PM UTC",
  "apple.event_create args.start": "Thu, Dec 24, 2026, 4:00 to 5:00 PM UTC",
  "apple.event_create args.end": "Thu, Dec 24, 2026, 4:00 to 5:00 PM UTC",
  "apple.event_create args.allDay": "4:00 to 5:00 PM",
  // Apple's end is the day after the last one.
  "apple.event_update args.start": "Mon, Dec 28 to Tue, Dec 29, 2026",
  "apple.event_update args.end": "Mon, Dec 28 to Tue, Dec 29, 2026",
  "apple.event_update args.allDay": "Dec 29, 2026, all day",
  "apple.event_update args.modifiedAt":
    "Last changedSun, Dec 20, 2026, 8:15 AM UTC",
  "apple.reminder_create args.due": "DueWed, Dec 30, 2026, 2:00 PM UTC",
  "things.add_todo args.when": "WhenWed, Dec 30, 2026",
  "things.add_todo args.deadline": "DeadlineFri, Jan 15, 2027",
  "things.update_todo args.when": "WhenSomeday",
  "things.update_todo args.deadline": "DeadlineSat, Jan 16, 2027",
  "things.schedule_todo args.when": "WhenTomorrow",
  "things.add_project args.when": "WhenToday",
  "things.add_project args.deadline": "DeadlineMon, Mar 1, 2027",
  "confirm.field args.field": "Amount",
  "confirm.field args.value.typed.amount_minor": "CHF 1,200.00",
  "confirm.field args.source.page": "page 3",
  "confirm.field args.source.line": "line 12",
  "confirm.field args.source.start": "start=281",
  "confirm.field args.source.end": "end=402",
  "confirm.field args.confidence": "71%",
  "confirm.field args.threshold": "asks below 80%",
}

/** Every leaf of a payload with its path: `args.to[0]`. The kind is the card's own title. */
function leaves(value: unknown, path = ""): [string, unknown][] {
  if (Array.isArray(value))
    return value.flatMap((item, index) =>
      leaves(item, `${path}[${String(index)}]`)
    )
  if (typeof value === "object" && value !== null)
    return Object.entries(value).flatMap(([key, item]) =>
      leaves(item, path === "" ? key : `${path}.${key}`)
    )
  return path === "kind" ? [] : [[path, value]]
}

/** The payload text as the gate stores it: the keys of every object in order. */
function stored(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stored).join(",")}]`
  if (typeof value === "object" && value !== null)
    return `{${Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, item]) => `${JSON.stringify(key)}:${stored(item)}`)
      .join(",")}}`
  return JSON.stringify(value)
}

let root: Root | undefined

async function openCard(kind: string, payload: string) {
  const hash = createHash("sha256").update(payload).digest("hex")
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) =>
      Promise.resolve(
        url.endsWith("/approvals")
          ? Response.json({
              intents: [
                {
                  id: "intent-a",
                  kind,
                  tier: "approval",
                  state: "pending",
                  origin: "reactive",
                  createdAt: "2026-12-24T10:00:00.000Z",
                },
              ],
            })
          : url.endsWith("/nonce")
            ? Response.json({
                intentId: "intent-a",
                kind,
                // Only a connector's email can ask to hear its replies.
                party: kind === "email.send" ? "claude" : "eido",
                origin: "reactive",
                state: "pending",
                payload,
                payloadHash: hash,
                nonce: "n".repeat(43),
                documentIds: [],
              })
            : new Response(null, { status: 404 })
      )
    )
  )
  const container = document.createElement("div")
  document.body.append(container)
  root = createRoot(container)
  act(() => root?.render(<QueueView />))
  await waitUntil(
    () =>
      container.querySelector("article dl, article [role=alert]") !== null &&
      container.querySelector('[aria-label="Loading name"]') === null,
    "the card never opened"
  )
  return container.querySelector("article")!
}

afterEach(() => {
  act(() => root?.unmount())
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  document.body.innerHTML = ""
})

/** What the owner can see, and where the links on the card lead. */
const onScreen = (card: Element) =>
  [
    card.textContent,
    ...[...card.querySelectorAll("a")].map((a) => a.getAttribute("href")),
  ]
    .join("\n")
    // A time has a narrow space before AM and PM.
    .replace(/\u202F/g, " ")

describe(
  "every field of the payload reaches the screen",
  { timeout: WAITING_TEST_TIMEOUT_MS },
  () => {
    test.each(KINDS)("%s", async (kind) => {
      vi.stubEnv("TZ", "UTC")
      const intent = FULL_INTENTS[kind]
      const card = await openCard(kind, stored(intent))
      const seen = onScreen(card)
      const missing = leaves(intent).filter(([path, value]) => {
        const name = path.replace(/^args\./, "")
        if (Object.hasOwn(NOT_SHOWN, name)) return false
        const answers = /^answers\.(\w+)/.exec(path)?.[1]
        if (answers !== undefined && Object.hasOwn(ANSWER_NOT_SHOWN, answers))
          return !seen.includes(
            "ConversationAn answer in one whose replies Claude hears"
          )
        if (kind === "confirm.field" && Object.hasOwn(CONFIRM_NOT_SHOWN, name))
          return false
        return !seen.includes(
          READS_AS[`${kind} ${path}`] ?? READS_AS[path] ?? String(value)
        )
      })
      expect(missing).toEqual([])
      expect(card.querySelector("[data-slot=not-shown]")).toBeNull()
    })

    test("a kind this version does not know shows all of its raw fields", async () => {
      const intent = {
        kind: "lights.dim",
        room: "Kitchen",
        args: { level: 40, scene: { name: "Evening", warm: true } },
      }
      const card = await openCard("lights.dim", stored(intent))
      expect(card.textContent).toContain("level40")
      expect(card.textContent).toContain('scene{"name":"Evening","warm":true}')
      expect(card.textContent).toContain("roomKitchen")
      expect(
        [...card.querySelectorAll("button")].map((b) => b.textContent)
      ).toContain("Approve with passkey")
    })

    test("a payload that names another kind than the gate says so", async () => {
      const card = await openCard(
        "email.archive",
        stored({ kind: "email.trash", args: { messageIds: ["m-1"] } })
      )
      expect(card.textContent).toContain("kindemail.trash")
    })
  }
)

type Schema = {
  properties?: Record<string, Schema>
  items?: Schema
  oneOf?: Schema[]
  const?: unknown
}

/** Every property a kind's schema names, as a path without list positions. */
function schemaPaths(schema: Schema, path = ""): string[] {
  return [
    ...Object.entries(schema.properties ?? {}).flatMap(([key, child]) => {
      const at = path === "" ? key : `${path}.${key}`
      return [at, ...schemaPaths(child, at)]
    }),
    ...(schema.items ? schemaPaths(schema.items, path) : []),
    ...(schema.oneOf ?? []).flatMap((child) => schemaPaths(child, path)),
  ]
}

const SCHEMAS = join(import.meta.dirname, "../../../packages/schemas/schemas")

test("the fixtures fill in every field the schemas allow, so a new one is noticed", () => {
  const unfilled = readdirSync(SCHEMAS)
    .filter((file) => /^intent-.+-.+\.schema\.json$/.test(file))
    .flatMap((file) => {
      const schema = JSON.parse(
        readFileSync(join(SCHEMAS, file), "utf8")
      ) as Schema
      const kind = String(schema.properties?.["kind"]?.const)
      const filled = new Set(
        leaves(FULL_INTENTS[kind as Intent["kind"]]).flatMap(([path]) => {
          const parts = path.replace(/\[\d+\]/g, "").split(".")
          return parts.map((_, index) => parts.slice(0, index + 1).join("."))
        })
      )
      return schemaPaths(schema)
        .filter((path) => path !== "kind" && !filled.has(path))
        .map((path) => `${kind} ${path}`)
    })
  expect(unfilled).toEqual([])
})
