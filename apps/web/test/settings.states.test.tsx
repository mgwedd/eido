// @vitest-environment happy-dom
import { vi } from "vitest"
import { SettingsBody, type SettingsState } from "../components/settings-view"
import {
  activePasskey,
  currentPasskey,
  backupFresh,
  backupNeverRun,
  chainOk,
} from "./fixtures/settings"
import { NOW, recoveryFixtures } from "./fixtures/recovery"
import { signedRoots } from "./fixtures/file-roots"
import { fakeBrowser } from "./push-device"
import { describeStates } from "./render-states"

const admin = vi.hoisted(() => ({ tapped: vi.fn(), sessionEnded: vi.fn() }))
vi.mock("../components/admin-step-up", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useAdmin: () => ({
    elevatedUntil: null,
    elevated: vi.fn(),
    signed: vi.fn(),
    tapped: admin.tapped,
    sessionEnded: admin.sessionEnded,
  }),
}))
/** Clicks the first key's Revoke with the gate set to answer as given. */
async function revokeFirst(
  container: HTMLElement,
  answer: () => Promise<Response>
) {
  vi.stubGlobal("fetch", vi.fn(answer))
  admin.tapped.mockImplementation((_change: unknown, send: () => unknown) =>
    send()
  )
  container
    .querySelector<HTMLButtonElement>('[aria-label="Revoke passkey aaaaaaaa"]')
    ?.click()
  await Promise.resolve()
}
const refused = (status: number, code: string, message: string) => () =>
  Promise.resolve(Response.json({ code, message }, { status }))

const DEVICES_STATUS = '[aria-labelledby="settings-devices"] [role="status"]'
const DEVICES_ALERT = '[aria-labelledby="settings-devices"] [role="alert"]'
const twoKeys = () =>
  loaded({
    passkeys: { status: "ready", value: [activePasskey, currentPasskey] },
  })

const loaded = (
  over: Partial<Extract<SettingsState, { status: "loaded" }>>
): SettingsState => ({
  status: "loaded",
  recovery: { status: "ready", value: null },
  passkeys: { status: "ready", value: [activePasskey] },
  backup: { status: "ready", value: backupFresh },
  chain: { status: "ready", value: chainOk },
  fileRoots: { status: "ready", value: signedRoots },
  ...over,
})
const body =
  (
    state: SettingsState,
    about = { version: "1.0.0", buildId: null as string | null }
  ) =>
  () => (
    <SettingsBody
      state={state}
      onRetry={() => undefined}
      about={about}
      pushDevice={fakeBrowser({ supported: false }).device}
      now={NOW}
    />
  )

describeStates("Settings", [
  {
    state: "loading",
    render: body({ status: "loading" }),
    role: "status",
    message: "Loading settings…",
  },
  {
    state: "no passkey enrolled",
    render: body(loaded({ passkeys: { status: "ready", value: [] } })),
    role: "status",
    selector: '[aria-labelledby="settings-devices"] [role="status"]',
    message: "No passkey is enrolled.",
  },
  {
    state: "passkey revoked",
    render: body(twoKeys()),
    interact: (container) =>
      revokeFirst(container, () =>
        Promise.resolve(
          Response.json({
            passkeys: [
              { ...activePasskey, revokedAt: "2026-10-20T09:00:00.000Z" },
              currentPasskey,
            ],
          })
        )
      ),
    role: "status",
    selector: DEVICES_STATUS,
    message: "Revoked aaaaaaaa.",
  },
  {
    state: "revoke refused: last passkey",
    render: body(twoKeys()),
    interact: (container) =>
      revokeFirst(
        container,
        refused(
          409,
          "forbidden",
          "the last passkey can only be revoked on the Mac"
        )
      ),
    role: "alert",
    selector: DEVICES_ALERT,
    message: "Not revoked: the last passkey can only be revoked on the Mac.",
  },
  {
    state: "revoke: gate unreachable",
    render: body(twoKeys()),
    interact: (container) =>
      revokeFirst(container, () => Promise.reject(new TypeError("network"))),
    role: "alert",
    selector: DEVICES_ALERT,
    message: "Not revoked: can't reach the gate on the host.",
  },
  {
    state: "passkeys offline",
    render: body(loaded({ passkeys: { status: "offline" } })),
    role: "status",
    selector: DEVICES_STATUS,
    message: "Offline. Passkeys is not stored on this device.",
  },
  {
    state: "passkeys read failed",
    render: body(loaded({ passkeys: { status: "error" } })),
    role: "alert",
    selector: DEVICES_ALERT,
    message: "Could not read passkeys from the gate.",
  },
  {
    state: "no recovery pending",
    render: body(loaded({ recovery: { status: "ready", value: null } })),
    role: "status",
    selector: 'a[href="/settings/recovery"] [role="status"]',
    message: "No recovery pending",
  },
  {
    state: "recovery pending",
    render: body(
      loaded({
        recovery: { status: "ready", value: recoveryFixtures.pending },
      })
    ),
    role: "status",
    selector: 'a[href="/settings/recovery"] [role="status"]',
    message: "Pending · matures in 23h",
  },
  {
    state: "recovery matured",
    render: body(
      loaded({
        recovery: { status: "ready", value: recoveryFixtures.matured },
      })
    ),
    role: "status",
    selector: 'a[href="/settings/recovery"] [role="status"]',
    message: "Pending · matured",
  },
  {
    state: "backup never run",
    render: body(
      loaded({ backup: { status: "ready", value: backupNeverRun } })
    ),
    role: "status",
    selector: '[aria-labelledby="settings-data"] [role="status"]',
    message: "No backup yet",
  },
  {
    state: "gate unreachable",
    render: body(loaded({ chain: { status: "offline" } })),
    role: "status",
    selector: '[aria-labelledby="settings-security"] [role="status"]',
    message: "Offline. Audit chain status is not stored on this device.",
  },
  {
    state: "read failed",
    render: body(loaded({ backup: { status: "error" } })),
    role: "alert",
    message: "Could not read backup status from the gate.",
  },
])
