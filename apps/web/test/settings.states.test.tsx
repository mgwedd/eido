// @vitest-environment happy-dom
import { vi } from "vitest"
import type { GatePasskeyRevokePrepared } from "@eido/schemas"
import { SettingsBody, type SettingsState } from "../components/settings-view"
import {
  activePasskey,
  currentPasskey,
  backupFresh,
  backupNeverRun,
  chainOk,
  permissions,
} from "./fixtures/settings"
import { NOW, recoveryFixtures } from "./fixtures/recovery"
import { signedRoots } from "./fixtures/file-roots"
import { fakeBrowser } from "./push-device"
import { describeStates } from "./render-states"
import { prepareControl, submitControl } from "../lib/admin/control"

const admin = vi.hoisted(() => ({ signed: vi.fn(), sessionEnded: vi.fn() }))
vi.mock("../components/admin-step-up", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useAdmin: () => ({
    elevatedUntil: null,
    elevated: vi.fn(),
    signed: admin.signed,
    sessionEnded: admin.sessionEnded,
  }),
}))
vi.mock("../lib/admin/control", () => ({
  prepareControl: vi.fn(),
  submitControl: vi.fn(),
}))

const revokePrepared: GatePasskeyRevokePrepared = {
  id: "ctl-1",
  purpose: "policy.set",
  target: "credential",
  payload: `{"action":"passkey.revoke","fingerprint":"${"a".repeat(64)}"}`,
  payloadHash: "e".repeat(64),
  nonce: "n".repeat(43),
  challenge: "c".repeat(43),
}

/** Clicks the first key's Revoke after the gate has been set to answer as given. */
async function revokeFirst(
  container: HTMLElement,
  prepare: Awaited<ReturnType<typeof prepareControl>>,
  submit: Awaited<ReturnType<typeof submitControl>> = {
    kind: "invalid",
  }
) {
  vi.mocked(prepareControl).mockResolvedValue(prepare)
  vi.mocked(submitControl).mockResolvedValue(submit)
  admin.signed.mockImplementation((_change: unknown, send: () => unknown) =>
    send()
  )
  container
    .querySelector<HTMLButtonElement>('[aria-label="Revoke passkey aaaaaaaa"]')
    ?.click()
  await Promise.resolve()
}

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
  permissions: { status: "ready", value: permissions },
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
      revokeFirst(
        container,
        { kind: "ok", status: 200, value: revokePrepared },
        {
          kind: "ok",
          status: 200,
          value: {
            passkeys: [
              { ...activePasskey, revokedAt: "2026-10-20T09:00:00.000Z" },
              currentPasskey,
            ],
          },
        }
      ),
    role: "status",
    selector: DEVICES_STATUS,
    message: "Revoked aaaaaaaa.",
  },
  {
    state: "revoke refused: last passkey",
    render: body(twoKeys()),
    interact: (container) =>
      revokeFirst(container, {
        kind: "refused",
        status: 409,
        code: "forbidden",
        message: "the last passkey can only be revoked on the Mac",
      }),
    role: "alert",
    selector: DEVICES_ALERT,
    message: "Not revoked: the last passkey can only be revoked on the Mac.",
  },
  {
    state: "revoke signature refused",
    render: body(twoKeys()),
    interact: (container) =>
      revokeFirst(
        container,
        { kind: "ok", status: 200, value: revokePrepared },
        {
          kind: "refused",
          status: 403,
          code: "verification_failed",
          message: "passkey revoke refused",
        }
      ),
    role: "alert",
    selector: DEVICES_ALERT,
    message: "Not revoked: the passkey signature was refused.",
  },
  {
    state: "revoke: gate unreachable",
    render: body(twoKeys()),
    interact: (container) => revokeFirst(container, { kind: "unreachable" }),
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
    render: body(loaded({ permissions: { status: "error" } })),
    role: "alert",
    message: "Could not read permissions from the gate.",
  },
])
