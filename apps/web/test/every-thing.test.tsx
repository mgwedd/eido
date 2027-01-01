// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"
import { ChatShell } from "../components/chat-shell"
import { clearUserCaches } from "../lib/clear-user-caches"
import { readMessagesDraft, saveMessagesDraft } from "../lib/messages-draft"
import {
  openedThing,
  THINGS,
  thingHref,
  type ThingKind,
  type ThingParams,
} from "../lib/things"
import { hashOf } from "./batch-gate-stub"
import { accessView, passwordNotice, tryAnswer } from "./fixtures/access"
import { listeningView } from "./fixtures/assistant-listening"
import { chainOk, entry, intentRow } from "./fixtures/activity"
import { modelList } from "./fixtures/admin-model"
import { memory } from "./fixtures/memories"
import { running, stackAvailable } from "./fixtures/admin-status"
import { listOf, mainListed } from "./fixtures/ask-threads"
import { existingCollections, member } from "./fixtures/collections"
import { connector, driveSet, passSet } from "./fixtures/connections"
import { gmailSynced } from "./fixtures/connectors"
import { coreLog, gateLog, server, webLog } from "./fixtures/dev-panel"
import {
  preparedFor as preparedFolders,
  signedRoots,
} from "./fixtures/file-roots"
import { inbox } from "./fixtures/inbox"
import { capabilities } from "./fixtures/inference"
import { bill, businesses, NOW, PROPERTY, reply } from "./fixtures/ledger"
import {
  data as conversations,
  pendingDraft,
  preparedFor as preparedList,
  setup as messagesSetup,
} from "./fixtures/messages"
import {
  calendarToRental,
  gmailAccount,
  gmailToPersonal,
  owner,
} from "./fixtures/profile"
import { batchPrepared, batchQueue } from "./fixtures/queue-batch"
import { routineRuns, routinesView } from "./fixtures/routines"
import {
  activePasskey,
  backupFresh,
  currentPasskey,
  deviceKey,
  revokedPasskey,
} from "./fixtures/settings"
import { fresh, offer, update } from "./fixtures/setup"
import { AVERY, DANA, standIns } from "./fixtures/names"
import { briefWith } from "./fixtures/today"
import {
  kai,
  mailList,
  owes,
  preparedFor,
  thread,
  waitingTexts,
  waitsFor,
} from "./fixtures/replies"
import { eventsReply } from "./fixtures/today-events"
import { groceries, page, rent } from "./fixtures/transactions"
import { serveAnswers, settled, type Answers } from "./thing-gate"
import { WAITING_TEST_TIMEOUT_MS, waitUntil } from "./wait-until"

;(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true

vi.mock("next/navigation", async (original: () => Promise<object>) => ({
  ...(await original()),
  useRouter: () => ({ push: () => undefined }),
  usePathname: () => "/",
}))

const many = <T,>(count: number, make: (index: number) => T): T[] =>
  Array.from({ length: count }, (_, index) => make(index))
const sha = (index: number) => index.toString(16).padStart(64, "0")
const SHA = sha(1)
const slow = { timeout: WAITING_TEST_TIMEOUT_MS }

/** The whole of what eido has to show, with more of each than a card lists. */
const ANSWERS: Answers = {
  "/api/gate/passkey/status": {
    enrolled: true,
    revoked: false,
    sessionExpiresAt: null,
  },
  "/api/gate/auth/step-up": { expiresAt: null },
  "/api/gate/approvals": {
    intents: [
      batchQueue[0],
      ...many(6, (index) => ({
        ...batchQueue[1],
        id: `more-${String(index)}`,
      })),
    ],
  },
  "/api/gate/approvals/todo-1/nonce": batchPrepared("todo-1", hashOf("todo-1")),
  "/api/core/conversations": listOf(mainListed),
  "/api/core/conversations/ask": {
    id: "ask",
    conversationId: "ask",
    digest: null,
    turns: [],
  },
  "/api/core/password-notice": passwordNotice(),
  "/api/gate/executions/not-run": { items: [] },
  "/api/core/today/events": eventsReply,
  "/api/core/brief/latest": briefWith([]),
  "/api/core/today/due-soon": {
    timezone: "Europe/Berlin",
    fromDate: "2026-10-22",
    throughDate: "2027-01-20",
    entries: many(8, (index) => ({
      id: index + 1,
      action: `Fee ${String(index)}`,
      party: null,
      dueAt: "2026-10-26",
      direction: null,
      entity: { ...PROPERTY, kind: "property" },
      source: { documentId: SHA, span: { start: 0, end: 5 } },
    })),
    nextOffset: null,
  },
  "/api/core/entities": businesses,
  "/api/gate/connector-settings": {
    connectors: [
      connector("gmail"),
      connector("drive"),
      connector("proton-mail"),
      connector("messages"),
      connector("files"),
    ],
  },
  "/api/core/connectors/sync-status": { connectors: [gmailSynced] },
  "/api/gate/file-roots": signedRoots,
  "/api/gate/file-roots/prepare": preparedFolders(signedRoots),
  "/api/gate/pass": passSet,
  "/api/gate/proton-drive": driveSet,
  "/api/gate/messages/conversations": conversations,
  "/api/gate/messages/conversations/prepare": () =>
    preparedList(readMessagesDraft() ?? pendingDraft),
  "/api/gate/messages/setup": messagesSetup(),
  "/api/core/obligations": ({ searchParams }: URL) => ({
    obligations: searchParams.has("direction")
      ? many(9, (id) => reply(id + 20))
      : searchParams.get("status") === "done"
        ? []
        : many(9, (id) => bill(id + 1)),
    nextOffset: null,
  }),
  "/api/core/mail": {
    ...mailList,
    needsReply: many(9, (id) => owes([id + 20], kai.row)),
  },
  "/api/core/texts/waiting": waitingTexts(
    many(5, (index) =>
      waitsFor(`+1555010${String(index)}`, `Person ${String(index)}`, 20)
    )
  ),
  "/api/core/mail/thread": thread,
  "/api/core/replies/prepared": ({ searchParams }: URL) => ({
    replies: [preparedFor(Number(searchParams.get("ids")))],
  }),
  "/api/core/documents": {
    documents: many(8, (index) =>
      member(sha(index + 1), `Lease ${index}.pdf`, "Lease")
    ),
    nextOffset: null,
  },
  [`/api/core/documents/${SHA}`]: {
    document: member(SHA, "Slip 22 lease.pdf", "Lease"),
    lines: many(60, (index) => ({
      n: index + 1,
      start: index * 5,
      text: "Term",
    })),
    highlight: null,
    extractions: [],
  },
  "/api/core/collections": {
    collections: many(8, (index) => ({
      ...existingCollections[0],
      id: `${existingCollections[0]?.id.slice(0, -1)}${index}`,
      name: `Set ${index}`,
    })),
  },
  "/api/core/transactions": page(
    many(8, (index) => ({
      ...(index % 2 ? groceries : rent),
      id: `txn-${index}`,
    }))
  ),
  "/api/gate/audit": {
    entries: [intentRow, ...many(12, (index) => entry(100 - index))],
  },
  "/api/gate/audit/chain": chainOk,
  "/api/core/catch-up": inbox(),
  "/api/gate/mail/sort": { intentIds: [] },
  "/api/gate/access": accessView(),
  "/api/gate/assistant/listening": listeningView(),
  "/api/gate/clean/saved": { shares: [] },
  "/api/gate/stand-ins/find": standIns(
    many(7, (index) => ({
      ...(index % 2 ? AVERY : DANA),
      standIn: `[Person KQR${String(index)}]`,
    }))
  ),
  "/api/core/access/try": tryAnswer(),
  "/api/gate/routines": routinesView(),
  "/api/core/routines": routineRuns,
  "/api/core/profile": { profile: owner },
  "/api/core/entity-assignments": {
    assignments: [gmailToPersonal, calendarToRental],
  },
  "/api/core/default-entity": { entityId: null },
  "/api/core/connectors/accounts": { accounts: [gmailAccount] },
  "/api/core/memories": {
    memories: many(8, (index) => memory(index, `Likes ${String(index)}`)),
    most: 100,
  },
  "/api/gate/admin/models": modelList,
  "/api/gate/admin/stack": stackAvailable(running),
  "/api/gate/inference/capabilities": capabilities,
  "/api/core/ask/readers": { apple: false },
  "/api/gate/passkeys": {
    passkeys: [activePasskey, currentPasskey, deviceKey, revokedPasskey],
  },
  "/api/gate/push/subscriptions": { subscriptions: [] },
  "/api/gate/setup": fresh,
  "/api/gate/update": update({ offer: offer() }),
  "/api/gate/admin/login-item": { enabled: true },
  "/api/gate/backup/status": backupFresh,
  "/dev/diagnostics": server({ gate: gateLog, core: coreLog, web: webLog }),
  "/healthz": {},
  "/api/core/connectors/health": { connectors: [] },
  "/api/gate/audit/control": { enforced: false },
}

let container: HTMLElement
let root: Root
let asked: ReturnType<typeof serveAnswers>
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] })
  vi.setSystemTime(NOW)
  asked = serveAnswers(ANSWERS)
  saveMessagesDraft(pendingDraft)
  container = document.createElement("div")
  document.body.append(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  clearUserCaches()
  sessionStorage.clear()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

const layer = () => document.querySelector<HTMLElement>("[data-full-size]")
const cardOf = (kind: ThingKind) =>
  document.querySelector<HTMLElement>(`[data-thing="${kind}"]`)
const text = (kind: ThingKind) => cardOf(kind)?.textContent ?? ""

/** Opens an address in the app as it ships, and waits until the thing has `shows` on it. */
async function visit(address: string, kind: ThingKind, shows: string) {
  window.history.replaceState(null, "", address)
  await settled(() =>
    root.render(
      <ChatShell facts={{ runningCommit: undefined, devPanel: true }} />
    )
  )
  await loaded(kind, shows)
}
const loaded = (kind: ThingKind, shows: string) =>
  waitUntil(
    () =>
      text(kind).includes(shows) &&
      cardOf(kind)?.querySelector(
        '[aria-busy="true"], [data-slot=skeleton]'
      ) === null,
    `${kind} never showed "${shows}"`
  )

/** What each shows once it is read: something only its own answers hold. */
const SHOWS: Readonly<
  Record<ThingKind, { shows: string; full?: string; params?: ThingParams }>
> = {
  day: { shows: "Fee 0" },
  waiting: { shows: "Ask about the deposit." },
  bills: { shows: "Bill 1" },
  replies: { shows: "Kai Mercer" },
  documents: { shows: "Lease 0.pdf" },
  document: { shows: "Slip 22 lease.pdf", params: { id: SHA } },
  collections: { shows: "Set 0" },
  money: { shows: "Corner Market" },
  done: { shows: "waiting for you", full: "The record is complete" },
  chats: { shows: "Main chat" },
  inbox: { shows: "4,812 to clear", full: "People" },
  access: { shows: "Main dial" },
  routines: { shows: "Note to the landlord" },
  clean: { shows: "Find the details" },
  names: { shows: "[Person KQR0]" },
  connections: { shows: "of 10 connected" },
  folders: { shows: "/Users/owner.example/Notes", full: "Add folder" },
  "folders-review": { shows: "/Users/owner.example/Notes" },
  messages: {
    shows: "3 chats open · sends over iMessage and SMS",
    full: "Sam Rivera",
  },
  "messages-review": { shows: "Trip planning" },
  pass: { shows: "Work key" },
  passwords: { shows: "Garden papers" },
  drive: { shows: "Boat papers" },
  you: { shows: "Sam Example" },
  memories: { shows: "Likes 0" },
  model: { shows: "Gemma 4 26B A4B" },
  devices: { shows: "iPhone app" },
  look: { shows: "Dark" },
  setup: { shows: "Do phone" },
  update: { shows: "A newer eido is ready" },
  health: { shows: "Everything works", full: "Start at login" },
  dev: { shows: "Web, gate and core are answering." },
  recovery: { shows: "No recovery is under way" },
}
/** Nothing on it failed to read or to draw, and every link on it leads to a thing. */
function healthy(kind: ThingKind) {
  const card = cardOf(kind)
  expect(
    [...(card?.querySelectorAll('[role="alert"]') ?? [])].map(
      (alert) => alert.textContent
    )
  ).toEqual([])
  const leads = [...(card?.querySelectorAll("a[href]") ?? [])].map(
    (link) => link.getAttribute("href") ?? ""
  )
  expect(
    leads.filter(
      (href) =>
        href !== "/auth/logout" &&
        !href.startsWith("/api/core/documents/") &&
        !(href.startsWith("/?open=") && openedThing(href.slice(1)) !== null)
    )
  ).toEqual([])
}

const KINDS = THINGS.map(({ kind }) => kind)

describe("every thing, in the chat as it ships", slow, () => {
  test.each(KINDS)(
    "%s reads and shows, as a card and at full size",
    async (kind) => {
      const { shows, full = shows, params } = SHOWS[kind]
      await visit(thingHref(kind, params), kind, shows)
      expect(layer()).toBeNull()
      healthy(kind)
      await settled(() =>
        cardOf(kind)
          ?.querySelector<HTMLElement>('[aria-label="Open full size"]')
          ?.click()
      )
      await loaded(kind, full)
      expect(layer()?.contains(cardOf(kind))).toBe(true)
      healthy(kind)
      const unanswered = asked
        .map(({ url }) => new URL(url, window.location.origin).pathname)
        .filter((path) => !(path in ANSWERS))
      expect(unanswered).toEqual([])
    }
  )
})

const press = (kind: ThingKind, name: string) =>
  settled(() => {
    const found = [
      ...(cardOf(kind)?.querySelectorAll<HTMLElement>("button") ?? []),
    ].find(
      (control) =>
        control.getAttribute("aria-label") === name ||
        control.textContent === name
    )
    if (found === undefined) throw new Error(`no "${name}" in ${text(kind)}`)
    found.click()
  })

describe("Messages, in the chat as it ships", slow, () => {
  test("a link that asks to check sending shows that step and checks nothing", async () => {
    asked = serveAnswers({
      ...ANSWERS,
      "/api/gate/messages/setup": messagesSetup({
        open: 0,
        sending: "not_checked",
      }),
    })
    await visit("/?open=messages&check=sending", "messages", "Check sending")
    expect(text("messages")).toContain(
      "The Mac will ask to let eido control Messages. Nothing is sent."
    )
    expect(asked.filter(({ url }) => url.includes("/messages/"))).toEqual([
      { url: "/api/gate/messages/setup", method: "GET" },
    ])
  })

  test("a second change is reviewed afresh, though the first review is still open", async () => {
    await visit("/?open=messages&full=1", "messages", "Kim Osei")
    await press("messages", "Review")
    await loaded("messages-review", "Trip planning")
    await press("messages-review", "Cancel")
    await loaded("messages", "No changes")
    await press("messages", "Kim Osei +15555550109")
    await press("messages", "Review")
    await loaded("messages-review", "Opens 1")
    expect(layer()?.contains(cardOf("messages-review"))).toBe(true)
    expect(text("messages-review")).toContain("Kim Osei+15555550109")
    expect(text("messages-review")).not.toContain("Trip planning")
  })
})

/** What a card says stands where its rows end, and the thing that holds the rest. */
const MORE: readonly [ThingKind, string][] = [
  ["waiting", "2 more"],
  ["bills", "6 more"],
  ["replies", "6 more"],
  ["documents", "3 more"],
  ["collections", "3 more"],
  ["money", "3 more"],
  ["names", "2 more"],
  ["connections", "2 more"],
  ["you", "Addresses and businesses"],
  ["memories", "3 more"],
  ["model", "All models on your Mac"],
  ["devices", "Alerts, recovery and revoked keys"],
  ["look", "23 more shortcuts"],
  ["health", "Start at login and version"],
  ["dev", "Services, logs and config"],
]

describe("the rest of a list", slow, () => {
  test.each(MORE)("in %s, %s opens it at full size", async (kind, label) => {
    await visit(thingHref(kind), kind, SHOWS[kind].shows)
    const more = [
      ...(cardOf(kind)?.querySelectorAll<HTMLElement>("button, a") ?? []),
    ].find((control) => control.textContent.includes(label))
    if (more === undefined) throw new Error(`no "${label}" in ${text(kind)}`)
    await settled(() => more.click())
    await waitUntil(
      () => layer()?.contains(cardOf(kind)) === true,
      `"${label}" did not open full size`
    )
  })
})
