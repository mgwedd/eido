// @vitest-environment happy-dom
import { readdirSync } from "node:fs"
import { join, relative, sep } from "node:path"
import type { ComponentType } from "react"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, test } from "vitest"
import { ConnectorsBody } from "../components/connectors-view"
import { ConnectorCardsSkeleton } from "../components/skeletons"
import ActivityLoading from "../app/(shell)/activity/loading"
import AdminConnectorsLoading from "../app/(shell)/admin/connectors/loading"
import AdminDevLoading from "../app/(shell)/admin/dev/loading"
import AdminDevicesLoading from "../app/(shell)/admin/devices/loading"
import AdminInferenceLoading from "../app/(shell)/admin/inference/loading"
import AdminStatusLoading from "../app/(shell)/admin/loading"
import AdminMessagesLoading from "../app/(shell)/admin/connectors/messages/loading"
import AdminMessagesReviewLoading from "../app/(shell)/admin/connectors/messages/review/loading"
import AdminModelLoading from "../app/(shell)/admin/model/loading"
import AskLoading from "../app/(shell)/ask/loading"
import ConnectorsLoading from "../app/(shell)/connectors/loading"
import DocumentLoading from "../app/(shell)/documents/[sha256]/loading"
import CollectionsLoading from "../app/(shell)/documents/collections/loading"
import DocumentsLoading from "../app/(shell)/documents/loading"
import LedgerLoading from "../app/(shell)/ledger/loading"
import RepliesLoading from "../app/(shell)/ledger/replies/loading"
import TransactionsLoading from "../app/(shell)/ledger/transactions/loading"
import TodayLoading from "../app/(shell)/loading"
import MailLoading from "../app/(shell)/mail/loading"
import ProfileLoading from "../app/(shell)/profile/loading"
import QueueLoading from "../app/(shell)/queue/loading"
import AssistantAccessLoading from "../app/(shell)/settings/assistant/loading"
import FolderLoading from "../app/(shell)/settings/folders/loading"
import SettingsLoading from "../app/(shell)/settings/loading"
import DriveLoading from "../app/(shell)/settings/drive/loading"
import PassLoading from "../app/(shell)/settings/pass/loading"
import RecoveryLoading from "../app/(shell)/settings/recovery/loading"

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

function show(Loading: ComponentType) {
  act(() => root.render(<Loading />))
}

/** The route directory (under `app/(shell)`, "" for Today) each loading file belongs to. */
const ROUTES = {
  "": TodayLoading,
  activity: ActivityLoading,
  ask: AskLoading,
  connectors: ConnectorsLoading,
  documents: DocumentsLoading,
  "documents/[sha256]": DocumentLoading,
  "documents/collections": CollectionsLoading,
  ledger: LedgerLoading,
  "ledger/replies": RepliesLoading,
  "ledger/transactions": TransactionsLoading,
  mail: MailLoading,
  profile: ProfileLoading,
  queue: QueueLoading,
  settings: SettingsLoading,
  "settings/assistant": AssistantAccessLoading,
  "settings/folders": FolderLoading,
  "settings/drive": DriveLoading,
  "settings/pass": PassLoading,
  "settings/recovery": RecoveryLoading,
  admin: AdminStatusLoading,
  "admin/connectors": AdminConnectorsLoading,
  "admin/connectors/messages": AdminMessagesLoading,
  "admin/connectors/messages/review": AdminMessagesReviewLoading,
  "admin/dev": AdminDevLoading,
  "admin/devices": AdminDevicesLoading,
  "admin/inference": AdminInferenceLoading,
  "admin/model": AdminModelLoading,
} as const satisfies Record<string, ComponentType>

describe.each(Object.entries(ROUTES))("loading for /%s", (_route, Loading) => {
  test("is a busy frame of skeleton blocks and nothing else", () => {
    show(Loading)
    expect(container.querySelector("[aria-busy=true]")).not.toBeNull()
    expect(
      container.querySelectorAll("[data-slot=skeleton]").length
    ).toBeGreaterThan(0)
    // No text and no controls: nothing a person could read as their data, or click.
    expect(container.textContent).toBe("")
    expect(
      container.querySelectorAll(
        "a, button, input, textarea, select, img, [role=status], [role=alert], [aria-live]"
      )
    ).toHaveLength(0)
  })

  test("pulses only while motion is allowed", () => {
    show(Loading)
    const pulsing = [
      ...container.querySelectorAll("[data-slot=skeleton]"),
    ].filter((el) => !el.classList.contains("motion-reduce:animate-none"))
    expect(pulsing).toHaveLength(0)
  })
})

describe("the Admin loading fills the tab body only", () => {
  test.each([
    ["status", AdminStatusLoading],
    ["connectors", AdminConnectorsLoading],
    ["model", AdminModelLoading],
    ["dev", AdminDevLoading],
    ["devices", AdminDevicesLoading],
    ["inference", AdminInferenceLoading],
  ] as const)("%s draws no title or tab bar of its own", (_tab, Loading) => {
    show(Loading)
    expect(container.querySelector("nav, header, h1")).toBeNull()
  })
})

describe("every page has a loading file", () => {
  const shell = join(import.meta.dirname, "..", "app", "(shell)")

  function walk(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory()
        ? walk(join(dir, entry.name))
        : [join(dir, entry.name)]
    )
  }

  const files = walk(shell).map((path) =>
    relative(shell, path).split(sep).join("/")
  )
  const pages = files
    .filter((file) => file.endsWith("page.tsx"))
    .map((file) => file.slice(0, -"page.tsx".length).replace(/\/$/, ""))

  /** The nearest loading file at or above the page's own segment. */
  function owner(page: string): string | undefined {
    for (
      let dir = page;
      ;
      dir = dir.slice(0, Math.max(0, dir.lastIndexOf("/")))
    ) {
      if (files.includes(dir === "" ? "loading.tsx" : `${dir}/loading.tsx`))
        return dir
      if (dir === "") return undefined
    }
  }

  test.each(pages)("/%s shows a loading file shaped for it", (page) => {
    const found = owner(page)
    expect(found).toBeDefined()
    // The folder editor and review share one loading file; every other page has its own.
    const shared = page.startsWith("settings/folders/")
    expect(found).toBe(shared ? "settings/folders" : page)
    expect(Object.keys(ROUTES)).toContain(found)
  })
})

describe("the route skeleton and the view's own loading look the same", () => {
  test("Connectors draws the same cards while it loads", () => {
    act(() =>
      root.render(
        <ConnectorsBody
          state={{ status: "loading" }}
          onRetry={() => undefined}
        />
      )
    )
    const inView = container.innerHTML
    act(() => root.render(<ConnectorCardsSkeleton />))
    expect(inView).toContain(container.innerHTML)
  })
})
