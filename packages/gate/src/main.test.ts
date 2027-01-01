import {
  createECDH,
  createHash,
  generateKeyPairSync,
  randomBytes,
} from "node:crypto"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { createServer, request, globalAgent } from "node:http"
import { DatabaseSync } from "node:sqlite"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest"
import {
  BRIDGE_PASSWORD_KEY,
  MAX_MESSAGE_BYTES,
} from "./internal/bridge/bridge"
import {
  PROTON_CALENDAR_CONNECTOR,
  PROTON_CONNECTOR,
} from "./internal/bridge/config"
import { createMemoryCalendarTracker } from "./internal/bridge/calendar"
import { OWNER_CONFIG_FILE } from "./internal/policy"
import { append } from "./internal/audit"
import { openControlDb } from "./internal/control-db"
import { rawMessage, startFakeBridge } from "./internal/bridge/fake-bridge"
import { createTestCertificate } from "./internal/bridge/test-certificate"
import type { FakeBridge } from "./internal/bridge/fake-bridge"
import {
  GateRequestError,
  call,
  createHealthClient,
  createIntentClient,
  createAuditClient,
  createProtonMailClient,
  createConnectClient,
  createThingsClient,
} from "./internal/client"
import { runningGate } from "./internal/runtime"
import {
  TEST_OWNER_UID,
  socketDir,
  startFakeSessionBridge,
} from "./internal/session-bridge/fake-session-bridge.test-support"
import {
  CALENDAR_OPS,
  MAIL_OPS,
  OWNER,
  assertion,
  auditRows,
  controlAuthorization,
  deviceChallenge,
  loggedText,
  manifest,
  passkeyApprover,
  sample,
  signedAccess,
  signedPin,
  socketAddress,
  THINGS_OPS,
  testAuthenticator,
  WEBAUTHN,
} from "./internal/test-fixtures"
import { reloadPolicy } from "./internal/runtime"
import { validateGatePrepareApproval, validateSetupFacts } from "@eido/schemas"
import { ASSISTANT_TOKEN_KEY } from "./internal/assistant/link"
import { STAND_INS_DB_FILE } from "./internal/stand-ins/store"
import type { GateAccessInForce } from "@eido/schemas"
import { createAssistantWorkClient } from "./internal/work-client"
import { FileVault } from "./internal/vault/file-vault"
import { InMemoryVault } from "./internal/vault/vault"
import { vapidPublicKey } from "./internal/push-crypto"
import { propose } from "./internal/intents"
import {
  fakeMailbox,
  lost,
} from "./internal/mail-sort/fake-mailbox.test-support"
import { saveList } from "./internal/mail-sort/lists"
import {
  listOf,
  messages as sortMessages,
  twoGroups,
} from "./internal/mail-sort/sort-world.test-support"
import {
  preparePushRegistration,
  registerPushSubscription,
} from "./internal/push-subscriptions"
import {
  CONTROL_DB_FILE,
  GATE_LOG_FILE,
  gateConfig,
  runGate as startGate,
} from "./main"
import type { ConnectorManifest } from "@eido/schemas"
import type { GateConfig, RunningGate, VaultConfig } from "./main"

let dir: string
const openGates = new Set<RunningGate>()
const startingGates = new Set<Promise<RunningGate>>()

async function runGate(
  config: GateConfig,
  now?: () => Date
): Promise<RunningGate> {
  const started = startGate(config, now).then((gate) => {
    let closing: Promise<void> | undefined
    const tracked: RunningGate = {
      ...gate,
      close: () => {
        closing ??= gate.close().finally(() => {
          openGates.delete(tracked)
        })
        return closing
      },
    }
    openGates.add(tracked)
    return tracked
  })
  startingGates.add(started)
  try {
    return await started
  } finally {
    startingGates.delete(started)
  }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "eido-main-"))
})

afterEach(async () => {
  vi.unstubAllGlobals()
  await Promise.allSettled([...startingGates])
  try {
    await Promise.all([...openGates].map((gate) => gate.close()))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

function config(): GateConfig {
  return {
    dataDir: join(dir, "gate"),
    socketPath: socketAddress(dir, "gate.sock"),
    controlSocketPath: socketAddress(dir, "control.sock"),
    webAuthn: WEBAUTHN,
  }
}

type Answer = {
  status: number
  headers: Record<string, string | string[] | undefined>
  body: unknown
}

function send(
  port: number,
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: unknown
): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const text = body === undefined ? "" : JSON.stringify(body)
    const req = request(
      { host: "127.0.0.1", port, method, path, headers, setHost: false },
      (res) => {
        const chunks: Buffer[] = []
        res.on("data", (chunk: Buffer) => chunks.push(chunk))
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8")
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: raw === "" ? undefined : JSON.parse(raw),
          })
        })
      }
    )
    req.on("error", reject)
    req.end(text)
  })
}

it("finishes a cleared inbox that the last gate was stopped in", async () => {
  const box = fakeMailbox("mail", 10, sortMessages(45))
  const c: GateConfig = { ...config(), sorters: [box.sorter] }
  const first = await runGate(c)
  const { db } = runningGate()
  signedPin(db, manifest("mail", MAIL_OPS))
  reloadPolicy()
  const { policy } = runningGate()
  const groups = twoGroups(45, 5)
  const list = saveList(db, listOf(box, groups), new Date())
  const result = propose(db, policy, {
    intent: {
      kind: "email.sort",
      connector: "mail",
      args: {
        ...list,
        groups: groups.map(({ name, ids, change }) => ({
          name,
          count: ids.length,
          change,
        })),
      },
    },
    origin: "reactive",
  })
  if (!result.ok) throw new Error(result.errors.join("; "))
  passkeyApprover(db)(result.intentId)
  // Approved, and the gate stops before anything ran: nobody asks for it again.
  await first.close()
  expect(box.calls.apply).toEqual([])
  const left = () =>
    [...box.messages.values()].filter((m) => m.place === "inbox").length

  let steps = 0
  box.at = () => {
    if (++steps === 15) lost()
  }
  const second = await runGate(c)
  await vi.waitFor(() => expect(steps).toBe(15))
  // The connection is lost and the gate stops while it waits to try again.
  await second.close()
  expect(left()).toBeGreaterThan(5)

  box.at = () => undefined
  const third = await runGate(c)
  await vi.waitFor(() => expect(left()).toBe(5))
  await vi.waitFor(() =>
    expect(
      runningGate()
        .db.prepare("SELECT state FROM intents WHERE id = ?")
        .get(result.intentId)
    ).toEqual({ state: "executed" })
  )
  expect(Math.max(...box.changes.values())).toBe(1)
  await third.close()
}, 30_000)

describe("gateConfig", () => {
  it("requires a pinned absolute file helper path and accepts both values together", () => {
    const base = {
      EIDO_GATE_DATA_DIR: "/d",
      EIDO_GATE_SOCKET: "/d/gate.sock",
      EIDO_GATE_CONTROL_SOCKET: "/d/control.sock",
      EIDO_WEBAUTHN_RP_ID: WEBAUTHN.rpId,
      EIDO_WEBAUTHN_ORIGIN: WEBAUTHN.origin,
    }
    expect(() =>
      gateConfig({ ...base, EIDO_FILE_HELPER_PATH: "/opt/eido-file" })
    ).toThrow("must be set together")
    expect(() =>
      gateConfig({
        ...base,
        EIDO_FILE_HELPER_PATH: "relative",
        EIDO_FILE_HELPER_SHA256: "a".repeat(64),
      })
    ).toThrow("must be an absolute path")
    expect(() =>
      gateConfig({
        ...base,
        EIDO_FILE_HELPER_PATH: "/opt/eido-file",
        EIDO_FILE_HELPER_SHA256: "A".repeat(64),
      })
    ).toThrow("lowercase SHA-256")
    expect(
      gateConfig({
        ...base,
        EIDO_FILE_HELPER_PATH: "/opt/eido-file",
        EIDO_FILE_HELPER_SHA256: "a".repeat(64),
      }).fileHelper
    ).toEqual({
      path: "/opt/eido-file",
      sha256: "a".repeat(64),
    })
  })
  it("takes a password manager's command and its pin together, and only with a vault", () => {
    const base = {
      EIDO_GATE_DATA_DIR: "/d",
      EIDO_GATE_SOCKET: "/d/gate.sock",
      EIDO_GATE_CONTROL_SOCKET: "/d/control.sock",
      EIDO_WEBAUTHN_RP_ID: WEBAUTHN.rpId,
      EIDO_WEBAUTHN_ORIGIN: WEBAUTHN.origin,
      EIDO_PASS_CLI_PATH: "/opt/pass-cli",
    }
    expect(() => gateConfig(base)).toThrow("must be set together")
    expect(() =>
      gateConfig({ ...base, EIDO_PASS_CLI_SHA256: "a".repeat(64) })
    ).toThrow("EIDO_PASS_CLI_PATH needs a configured gate vault")
    const vault = {
      ...base,
      EIDO_PASS_CLI_PATH: "",
      EIDO_OP_CLI_PATH: "/opt/op",
      EIDO_OP_CLI_SHA256: "b".repeat(64),
      EIDO_DEV_VAULT: "1",
      EIDO_GATE_VAULT_FILE: "/d/vault",
      EIDO_BWS_SERVER_URL: "https://vault.bitwarden.eu",
    }
    expect(gateConfig(vault)).toMatchObject({
      passCommands: {
        onepassword: { path: "/opt/op", sha256: "b".repeat(64) },
      },
      bitwardenServerUrl: "https://vault.bitwarden.eu",
    })
    expect(() =>
      gateConfig({ ...vault, EIDO_BWS_SERVER_URL: "http://example.invalid" })
    ).toThrow("must be https")
  })
  it("takes the Google daily request budget from EIDO_GOOGLE_DAILY_REQUESTS and rejects anything but a positive integer", () => {
    const base = {
      EIDO_GATE_DATA_DIR: "/d",
      EIDO_GATE_SOCKET: "/d/gate.sock",
      EIDO_GATE_CONTROL_SOCKET: "/d/control.sock",
      EIDO_WEBAUTHN_RP_ID: WEBAUTHN.rpId,
      EIDO_WEBAUTHN_ORIGIN: WEBAUTHN.origin,
    }
    expect(gateConfig(base).googleDailyRequests).toBeUndefined()
    expect(
      gateConfig({ ...base, EIDO_GOOGLE_DAILY_REQUESTS: "" })
        .googleDailyRequests
    ).toBeUndefined()
    expect(
      gateConfig({ ...base, EIDO_GOOGLE_DAILY_REQUESTS: "1200" })
        .googleDailyRequests
    ).toBe(1200)
    for (const bad of ["0", "-5", "1.5", "lots"])
      expect(() =>
        gateConfig({ ...base, EIDO_GOOGLE_DAILY_REQUESTS: bad })
      ).toThrow("EIDO_GOOGLE_DAILY_REQUESTS must be a positive integer")
  })
  it("selects the gate vault for profile audit and validates rotation epochs", () => {
    const base = {
      EIDO_GATE_DATA_DIR: "/d",
      EIDO_GATE_SOCKET: "/d/gate.sock",
      EIDO_GATE_CONTROL_SOCKET: "/d/control.sock",
      EIDO_WEBAUTHN_RP_ID: WEBAUTHN.rpId,
      EIDO_WEBAUTHN_ORIGIN: WEBAUTHN.origin,
    }
    expect(
      gateConfig({
        ...base,
        EIDO_GATE_KEYCHAIN_PATH: "/private/gate.keychain-db",
      }).profileAudit
    ).toEqual({
      vault: { kind: "keychain", path: "/private/gate.keychain-db" },
      epoch: "1",
    })
    expect(
      gateConfig({
        ...base,
        EIDO_GATE_KEYCHAIN_PATH: "/private/gate.keychain-db",
        EIDO_PROFILE_AUDIT_EPOCH: "rotated_2",
      }).profileAudit?.epoch
    ).toBe("rotated_2")
    expect(() =>
      gateConfig({ ...base, EIDO_PROFILE_AUDIT_EPOCH: "bad:epoch" })
    ).toThrow("EIDO_PROFILE_AUDIT_EPOCH must be")
    expect(() =>
      gateConfig({ ...base, EIDO_PROFILE_AUDIT_EPOCH: "2" })
    ).toThrow("needs a configured gate vault")
  })
  it("reads the sockets, data dir and relying party from the environment", () => {
    expect(
      gateConfig({
        EIDO_GATE_DATA_DIR: "/d",
        EIDO_GATE_SOCKET: "/d/gate.sock",
        EIDO_GATE_CONTROL_SOCKET: "/d/control.sock",
        EIDO_WEBAUTHN_RP_ID: WEBAUTHN.rpId,
        EIDO_WEBAUTHN_ORIGIN: WEBAUTHN.origin,
      })
    ).toEqual({
      dataDir: "/d",
      socketPath: "/d/gate.sock",
      controlSocketPath: "/d/control.sock",
      webAuthn: WEBAUTHN,
      settingNames: [
        "EIDO_GATE_CONTROL_SOCKET",
        "EIDO_GATE_DATA_DIR",
        "EIDO_GATE_SOCKET",
        "EIDO_WEBAUTHN_ORIGIN",
        "EIDO_WEBAUTHN_RP_ID",
      ],
    })
  })
  it("reads where Headroom answers from EIDO_HEADROOM_URL or EIDO_HEADROOM_SOCKET, loopback only (#1056)", () => {
    const base = {
      EIDO_GATE_DATA_DIR: "/d",
      EIDO_GATE_SOCKET: "/d/gate.sock",
      EIDO_GATE_CONTROL_SOCKET: "/d/control.sock",
      EIDO_WEBAUTHN_RP_ID: WEBAUTHN.rpId,
      EIDO_WEBAUTHN_ORIGIN: WEBAUTHN.origin,
    }
    expect(
      gateConfig({ ...base, EIDO_HEADROOM_URL: "http://127.0.0.1:9000" })
        .headroom
    ).toEqual({ kind: "tcp", host: "127.0.0.1", port: 9000 })
    expect(
      gateConfig({ ...base, EIDO_HEADROOM_SOCKET: "/d/headroom.sock" }).headroom
    ).toEqual({ kind: "unix", socketPath: "/d/headroom.sock" })
    expect(() =>
      gateConfig({ ...base, EIDO_HEADROOM_URL: "http://192.0.2.7:8787" })
    ).toThrow("loopback")
  })
  // The same settings, with the same literals, are planned in infra/host/egress.test.ts (the pf
  // rule on the gate user's loopback port): the port the gate dials is the port pf opens (#1076).
  it.each([
    ["unset", {}, undefined],
    [
      "a URL with another port",
      { EIDO_HEADROOM_URL: "http://127.0.0.1:9100" },
      { kind: "tcp", host: "127.0.0.1", port: 9100 },
    ],
    [
      "a URL with no port",
      { EIDO_HEADROOM_URL: "http://127.0.0.1" },
      { kind: "tcp", host: "127.0.0.1", port: 8787 },
    ],
    [
      "an IPv6 loopback URL",
      { EIDO_HEADROOM_URL: "http://[::1]:9100/" },
      { kind: "tcp", host: "::1", port: 9100 },
    ],
    [
      "a Unix socket",
      { EIDO_HEADROOM_SOCKET: "/var/run/headroom.sock" },
      { kind: "unix", socketPath: "/var/run/headroom.sock" },
    ],
  ])(
    "dials Headroom as the pf plan expects: %s",
    (_name, setting, expected) => {
      expect(
        gateConfig({
          EIDO_GATE_DATA_DIR: "/d",
          EIDO_GATE_SOCKET: "/d/gate.sock",
          EIDO_GATE_CONTROL_SOCKET: "/d/control.sock",
          EIDO_WEBAUTHN_RP_ID: WEBAUTHN.rpId,
          EIDO_WEBAUTHN_ORIGIN: WEBAUTHN.origin,
          ...setting,
        }).headroom
      ).toEqual(expected)
    }
  )
  it("reads the calendar owner address from EIDO_PROTON_CALENDAR_OWNER_ADDRESS, then EIDO_OWNER_ADDRESS (#946)", () => {
    const base = {
      EIDO_GATE_DATA_DIR: "/d",
      EIDO_GATE_SOCKET: "/d/gate.sock",
      EIDO_GATE_CONTROL_SOCKET: "/d/control.sock",
      EIDO_WEBAUTHN_RP_ID: WEBAUTHN.rpId,
      EIDO_WEBAUTHN_ORIGIN: WEBAUTHN.origin,
    }
    const owner = (extra: Record<string, string>) =>
      gateConfig({ ...base, ...extra }).calendarOwnerAddress
    expect(owner({})).toBeUndefined()
    expect(owner({ EIDO_OWNER_ADDRESS: " owner@example.invalid " })).toBe(
      "owner@example.invalid"
    )
    expect(
      owner({
        EIDO_PROTON_CALENDAR_OWNER_ADDRESS: "calendar@example.invalid",
        EIDO_OWNER_ADDRESS: "owner@example.invalid",
      })
    ).toBe("calendar@example.invalid")
    expect(
      owner({
        EIDO_PROTON_CALENDAR_OWNER_ADDRESS: "  ",
        EIDO_OWNER_ADDRESS: "owner@example.invalid",
      })
    ).toBe("owner@example.invalid")
    expect(() => owner({ EIDO_OWNER_ADDRESS: "not an address" })).toThrow(
      "must be one email address"
    )
  })

  // Despite living under gateConfig, this starts a real gate (control DB, both sockets). Starting
  // a gate takes about 15 ms on a developer machine but 5.5 to 8.6 s on a loaded windows-latest
  // runner (#898), so the row gets a 60 s budget like the runGate rows below, in place of the 5 s
  // Vitest default. The budget bounds a hang, not a speed; no assertion depends on it.
  it("starts with the :8443 origin from ADR 0004", async () => {
    const base = config()
    const gate = await startGate(
      gateConfig({
        EIDO_GATE_DATA_DIR: base.dataDir,
        EIDO_GATE_SOCKET: base.socketPath,
        EIDO_GATE_CONTROL_SOCKET: base.controlSocketPath,
        EIDO_WEBAUTHN_RP_ID: "node.example.ts.net",
        EIDO_WEBAUTHN_ORIGIN: "https://node.example.ts.net:8443",
      })
    )
    expect(runningGate().webAuthn).toEqual({
      rpId: "node.example.ts.net",
      origin: "https://node.example.ts.net:8443",
    })
    await gate.close()
  }, 60_000)

  const BASE = {
    EIDO_GATE_DATA_DIR: "/d",
    EIDO_GATE_SOCKET: "/d/gate.sock",
    EIDO_GATE_CONTROL_SOCKET: "/d/control.sock",
    EIDO_WEBAUTHN_RP_ID: WEBAUTHN.rpId,
    EIDO_WEBAUTHN_ORIGIN: WEBAUTHN.origin,
  }

  it("reads the phone listener when its port is set", () => {
    expect(
      gateConfig({
        ...BASE,
        EIDO_GATE_PHONE_PORT: "8443",
        EIDO_GATE_PHONE_HOST: "::1",
        EIDO_GATE_PHONE_BASE_PATH: "/api/gate",
        EIDO_GATE_PHONE_ALLOWED_HOSTS:
          " mac.example.invalid , ,other.example.invalid",
      }).phone
    ).toEqual({
      host: "::1",
      port: 8443,
      basePath: "/api/gate",
      allowedHosts: ["mac.example.invalid", "other.example.invalid"],
    })
  })

  it("defaults the phone listener to 127.0.0.1, no base path and no extra hosts", () => {
    expect(gateConfig({ ...BASE, EIDO_GATE_PHONE_PORT: "0" }).phone).toEqual({
      host: "127.0.0.1",
      port: 0,
      basePath: "",
      allowedHosts: [],
    })
  })

  it.each(["0.0.0.0", "192.168.1.10", "localhost", "::"])(
    "refuses to bind the phone listener to %s",
    (host) => {
      expect(() =>
        gateConfig({
          ...BASE,
          EIDO_GATE_PHONE_PORT: "0",
          EIDO_GATE_PHONE_HOST: host,
        })
      ).toThrow("the phone listener binds to 127.0.0.1 or ::1 only")
    }
  )

  it.each(["http", "-1", "65536", "80.5"])(
    "refuses the phone port %j",
    (port) => {
      expect(() => gateConfig({ ...BASE, EIDO_GATE_PHONE_PORT: port })).toThrow(
        "EIDO_GATE_PHONE_PORT must be a port number"
      )
    }
  )

  it("refuses a base path with a trailing slash", () => {
    expect(() =>
      gateConfig({
        ...BASE,
        EIDO_GATE_PHONE_PORT: "0",
        EIDO_GATE_PHONE_BASE_PATH: "/api/gate/",
      })
    ).toThrow("the base path must look like /api/gate")
  })

  it("reads the supervisor socket when it is set, and refuses a relative path", () => {
    expect(gateConfig(BASE).supervisorSocketPath).toBeUndefined()
    expect(
      gateConfig({
        ...BASE,
        EIDO_GATE_SUPERVISOR_SOCKET: "/d/run/supervisor.sock",
      }).supervisorSocketPath
    ).toBe("/d/run/supervisor.sock")
    expect(() =>
      gateConfig({
        ...BASE,
        EIDO_GATE_SUPERVISOR_SOCKET: "run/supervisor.sock",
      })
    ).toThrow("EIDO_GATE_SUPERVISOR_SOCKET must be an absolute path")
  })

  it("reads no session bridge when neither of its variables is set, and refuses a relative path", () => {
    expect(gateConfig(BASE)).not.toHaveProperty("sessionBridge")
    expect(() =>
      gateConfig({
        ...BASE,
        EIDO_SESSION_BRIDGE_SOCKET: "run/session-bridge.sock",
        EIDO_SESSION_BRIDGE_UID: "501",
      })
    ).toThrow("EIDO_SESSION_BRIDGE_SOCKET must be an absolute path")
  })

  it.skipIf(process.platform === "win32")(
    "reads the session bridge from an owner-controlled directory, and refuses to start under a group-writable one",
    () => {
      const { dir, remove } = socketDir()
      try {
        const env = {
          ...BASE,
          EIDO_SESSION_BRIDGE_SOCKET: join(dir, "bridge.sock"),
          EIDO_SESSION_BRIDGE_UID: String(TEST_OWNER_UID),
        }
        expect(gateConfig(env).sessionBridge).toEqual({
          socketPath: join(dir, "bridge.sock"),
          ownerUid: TEST_OWNER_UID,
        })
        chmodSync(dir, 0o770)
        expect(() => gateConfig(env)).toThrow(
          "EIDO_SESSION_BRIDGE_SOCKET must be a socket owned by EIDO_SESSION_BRIDGE_UID"
        )
      } finally {
        remove()
      }
    }
  )

  it("names every missing or empty variable", () => {
    expect(() =>
      gateConfig({ EIDO_GATE_DATA_DIR: "/d", EIDO_GATE_SOCKET: "" })
    ).toThrow(
      "the gate needs EIDO_GATE_SOCKET, EIDO_GATE_CONTROL_SOCKET, EIDO_WEBAUTHN_RP_ID, EIDO_WEBAUTHN_ORIGIN"
    )
  })
})

describe("Web Push configuration", () => {
  const BASE = {
    EIDO_GATE_DATA_DIR: "/d",
    EIDO_GATE_SOCKET: "/d/gate.sock",
    EIDO_GATE_CONTROL_SOCKET: "/d/control.sock",
    EIDO_WEBAUTHN_RP_ID: WEBAUTHN.rpId,
    EIDO_WEBAUTHN_ORIGIN: WEBAUTHN.origin,
  }

  it("requires a vault and validates configured windows", () => {
    expect(() =>
      gateConfig({
        ...BASE,
        EIDO_PUSH_VAPID_SUBJECT: "mailto:ops@example.invalid",
      })
    ).toThrow("Web Push needs EIDO_GATE_KEYCHAIN_PATH")
    expect(() =>
      gateConfig({
        ...BASE,
        EIDO_PUSH_VAPID_SUBJECT: "mailto:ops@example.invalid",
        EIDO_GATE_VAULT_FILE: "/tmp/vault",
        EIDO_DEV_VAULT: "1",
        EIDO_PUSH_WINDOW_MS: "0",
      })
    ).toThrow("EIDO_PUSH_WINDOW_MS")
    expect(
      gateConfig({
        ...BASE,
        EIDO_PUSH_VAPID_SUBJECT: "mailto:ops@example.invalid",
        EIDO_GATE_VAULT_FILE: "/tmp/vault",
        EIDO_DEV_VAULT: "1",
        EIDO_PUSH_WINDOW_MS: "30000",
        EIDO_APPROVAL_NUDGE_THRESHOLD: "3",
        EIDO_APPROVAL_NUDGE_WINDOW_MS: "90000",
      }).push
    ).toEqual({
      vault: { kind: "file", path: "/tmp/vault", devFlag: true },
      subject: "mailto:ops@example.invalid",
      windowMs: 30000,
      nudgeThreshold: 3,
      nudgeWindowMs: 90000,
    })
  })

  it("creates and reuses its VAPID secret inside the gate vault", async () => {
    const vaultPath = join(dir, "vapid-vault.json")
    const c: GateConfig = {
      ...config(),
      push: {
        vault: { kind: "file", path: vaultPath, devFlag: true },
        subject: "mailto:ops@example.invalid",
        windowMs: 60_000,
        nudgeThreshold: 5,
        nudgeWindowMs: 120_000,
      },
    }
    const key = {
      connector: "eido-web-push",
      kind: "api_key",
      client: "write",
    } as const
    const gate = await runGate(c)
    const vault = new FileVault({ path: vaultPath, devFlag: true })
    const first = await vault.get(key)
    expect(typeof first).toBe("string")
    expect(vapidPublicKey(first ?? "")).toMatch(/^[A-Za-z0-9_-]+$/)
    await gate.close()
    const again = await runGate(c)
    expect(await vault.get(key)).toBe(first)
    await again.close()
  })

  it.each([
    ["no key in the vault", undefined, "apns_key_missing"],
    ["a vault entry that is no P-256 key", "not a key", "apns_key_invalid"],
  ])(
    "starts with APNs configured and %s, and logs which, never the entry",
    async (_name, stored, event) => {
      const vaultPath = join(dir, "apns-vault.json")
      const vault = new FileVault({ path: vaultPath, devFlag: true })
      if (stored !== undefined)
        await vault.set(
          { connector: "eido-apns", kind: "api_key", client: "write" },
          stored
        )
      const c: GateConfig = {
        ...config(),
        push: {
          vault: { kind: "file", path: vaultPath, devFlag: true },
          subject: "mailto:ops@example.invalid",
          windowMs: 60_000,
          nudgeThreshold: 5,
          nudgeWindowMs: 120_000,
          apns: {
            teamId: "ABCDE12345",
            keyId: "KEY1234567",
            topic: "invalid.example.eido",
            environment: "development",
          },
        },
      }
      const gate = await runGate(c)
      await gate.close()
      const logged = readFileSync(join(c.dataDir, GATE_LOG_FILE), "utf8")
      expect(logged).toContain(event)
      if (stored !== undefined) expect(logged).not.toContain(stored)
    },
    60_000
  )

  it("logs no APNs key event for a usable key", async () => {
    const vaultPath = join(dir, "apns-good-vault.json")
    const vault = new FileVault({ path: vaultPath, devFlag: true })
    const pem = generateKeyPairSync("ec", { namedCurve: "P-256" })
      .privateKey.export({ type: "pkcs8", format: "pem" })
      .toString()
    await vault.set(
      { connector: "eido-apns", kind: "api_key", client: "write" },
      pem
    )
    const c: GateConfig = {
      ...config(),
      push: {
        vault: { kind: "file", path: vaultPath, devFlag: true },
        subject: "mailto:ops@example.invalid",
        windowMs: 60_000,
        nudgeThreshold: 5,
        nudgeWindowMs: 120_000,
        apns: {
          teamId: "ABCDE12345",
          keyId: "KEY1234567",
          topic: "invalid.example.eido",
          environment: "production",
        },
      },
    }
    const gate = await runGate(c)
    await gate.close()
    expect(readFileSync(join(c.dataDir, GATE_LOG_FILE), "utf8")).not.toContain(
      "apns_key_"
    )
  }, 60_000)

  it("refuses an invalid VAPID subject before the phone listener starts", async () => {
    const c: GateConfig = {
      ...config(),
      push: {
        vault: {
          kind: "file" as const,
          path: join(dir, "bad-vapid-vault.json"),
          devFlag: true,
        },
        subject: "invalid-subject",
        windowMs: 60_000,
        nudgeThreshold: 5,
        nudgeWindowMs: 120_000,
      },
    }
    await expect(runGate(c)).rejects.toThrow("Invalid VAPID subject")
  })
})

describe.skipIf(process.platform === "win32")("when eido was away", () => {
  const inDb = <T>(c: GateConfig, work: (db: DatabaseSync) => T): T => {
    const db = new DatabaseSync(join(c.dataDir, "eido-control.db"))
    try {
      return work(db)
    } finally {
      db.close()
    }
  }
  const outages = (c: GateConfig) =>
    inDb(c, (db) =>
      db.prepare("SELECT started_at, ended_at, reason FROM outages").all()
    )
  const awake = (c: GateConfig) =>
    inDb(c, (db) => db.prepare("SELECT at, stopped FROM gate_awake").get())

  afterEach(() => {
    vi.useRealTimers()
  })

  it("writes down its stop, keeps a start that failed out of it, and names the time at the next start", async () => {
    let at = Date.parse("2026-12-21T10:00:00.000Z")
    const c = config()
    const now = () => new Date(at)
    const first = await runGate(c, now)
    expect(awake(c)).toEqual({ at: "2026-12-21T10:00:00.000Z", stopped: 0 })
    at += 60_000
    await first.close()
    const stopped = { at: "2026-12-21T10:01:00.000Z", stopped: 1 }
    expect(awake(c)).toEqual(stopped)
    at += 600_000
    await expect(
      runGate({ ...c, controlSocketPath: join(dir, "missing", "c.sock") }, now)
    ).rejects.toThrow()
    expect(awake(c)).toEqual(stopped)
    at += 600_000
    const second = await runGate(c, now)
    await second.close()
    expect(outages(c)).toEqual([
      {
        started_at: "2026-12-21T10:01:00.000Z",
        ended_at: "2026-12-21T10:21:00.000Z",
        reason: "stopped",
      },
    ])
  }, 60_000)

  it("hears from the assistant's link that the relay is out of reach", async () => {
    let at = Date.parse("2026-12-21T10:00:00.000Z")
    const now = () => new Date(at)
    const vaultPath = join(dir, "relay-vault.json")
    await new FileVault({ path: vaultPath, devFlag: true }).set(
      { connector: "assistant-relay", kind: "api_key", client: "read" },
      "synthetic-token"
    )
    const c: GateConfig = {
      ...config(),
      vault: { kind: "file", path: vaultPath, devFlag: true },
      // Nothing listens on this port.
      assistant: { host: "127.0.0.1", port: 9, surfaces: ["status"] },
    }
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] })
    const gate = await runGate(c, now)
    const log = join(c.dataDir, GATE_LOG_FILE)
    await vi.waitFor(
      () => {
        expect(readFileSync(log, "utf8")).toContain("relay_unreachable")
      },
      { timeout: 10_000 }
    )
    // Four minutes, with the minute's timer once in between, so the Mac was not asleep.
    at += 120_000
    vi.advanceTimersByTime(60_000)
    at += 120_000
    await gate.close()
    expect(outages(c)).toEqual([
      {
        started_at: "2026-12-21T10:00:00.000Z",
        ended_at: "2026-12-21T10:04:00.000Z",
        reason: "relay_unreachable",
      },
    ])
  }, 60_000)
})

describe.skipIf(process.platform === "win32")("the work channel", () => {
  it("tells a core that just started the rules in force and the owner's private words", async () => {
    const vaultPath = join(dir, "assistant-vault.json")
    const c: GateConfig = {
      ...config(),
      vault: { kind: "file", path: vaultPath, devFlag: true },
      assistant: { host: "127.0.0.1", port: 9, surfaces: ["status"] },
    }
    const gate = await runGate(c)
    const told: GateAccessInForce[] = []
    const client = createAssistantWorkClient({
      socketPath: c.socketPath,
      onAccess: (access) => told.push(access),
    })
    expect(await client.next()).toEqual([])
    expect(told).toHaveLength(1)
    expect(told[0]?.layers[0]?.dial).toBe(0)
    expect(told[0]?.terms.map(({ subject }) => subject)).toContain("health")
    await gate.close()
  }, 60_000)

  it("gives a remote assistant what stands for a hidden person, the same after a restart", async () => {
    const vaultPath = join(dir, "stand-ins-vault.json")
    await new FileVault({ path: vaultPath, devFlag: true }).set(
      ASSISTANT_TOKEN_KEY,
      "relay-token"
    )
    // The relay on this Mac: it hands out one message each time and keeps what comes back.
    const waiting: unknown[] = []
    const answers: string[] = []
    const relay = createServer((req, res) => {
      if (req.method === "GET") {
        const message = waiting.shift()
        setTimeout(() => {
          res.writeHead(message === undefined ? 204 : 200)
          res.end(message === undefined ? "" : JSON.stringify([message]))
        }, 20)
        return
      }
      let body = ""
      req.on("data", (chunk) => (body += String(chunk)))
      req.on("end", () => {
        answers.push(body)
        res.writeHead(200).end("{}")
      })
    })
    await new Promise<void>((resolve) =>
      relay.listen(0, "127.0.0.1", () => resolve())
    )
    const at = relay.address()
    const c: GateConfig = {
      ...config(),
      vault: { kind: "file", path: vaultPath, devFlag: true },
      assistant: {
        host: "127.0.0.1",
        port: typeof at === "object" && at !== null ? at.port : 0,
        surfaces: ["replies"],
      },
    }
    mkdirSync(c.dataDir, { recursive: true, mode: 0o700 })
    const seeded = openControlDb(join(c.dataDir, CONTROL_DB_FILE))
    signedAccess(seeded, {
      lines: [
        { party: "claude", thing: "area:email", see: 100, hide: ["people"] },
      ],
    })
    seeded.close()

    const standIns: (string | undefined)[] = []
    for (const id of [1, 2]) {
      const gate = await runGate(c)
      // Core asks for work first, as it does once eido runs.
      const core = createAssistantWorkClient({ socketPath: c.socketPath })
      let jobs = await core.next()
      waiting.push({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name: "reply_tracking", arguments: {} },
      })
      while (jobs.length === 0) jobs = await core.next()
      await core.answer(jobs[0]?.id ?? "", {
        owed: { count: 1, oldestDays: 1 },
        waiting: { count: 0, oldestDays: null },
        threads: [
          {
            direction: "owed",
            counterparty: "Dana Whitlock",
            person: { address: "dana@yard.example" },
            subject: "The roof",
            days: 1,
            sensitive: false,
            see: 100,
            hide: ["people"],
            mail: {
              id: "m1",
              addresses: ["dana@yard.example"],
              matches: { topics: [], unjudged: [] },
            },
          },
        ],
      })
      await vi.waitFor(
        () => {
          expect(
            answers.some((one) => one.includes(`"id":${String(id)}`))
          ).toBe(true)
        },
        { timeout: 20_000 }
      )
      standIns.push(
        /\[Person [A-Z]{3}13\]/.exec(
          answers.find((one) => one.includes(`"id":${String(id)}`)) ?? ""
        )?.[0]
      )
      await gate.close()
      // The next gate listens on the same path: a request sent before the client
      // sees this one hang up would go down its dead connection.
      await vi.waitFor(() => {
        expect(Object.keys(globalAgent.freeSockets)).toEqual([])
      })
    }
    relay.closeAllConnections()
    await new Promise((resolve) => relay.close(resolve))
    expect(standIns[0]).toBeDefined()
    expect(standIns[1]).toBe(standIns[0])
    expect(answers.join()).not.toMatch(/Dana|yard\.example/)
  }, 60_000)
})

describe("assistant relay configuration (#1186)", () => {
  const BASE = {
    EIDO_GATE_DATA_DIR: "/d",
    EIDO_GATE_SOCKET: "/d/gate.sock",
    EIDO_GATE_CONTROL_SOCKET: "/d/control.sock",
    EIDO_WEBAUTHN_RP_ID: WEBAUTHN.rpId,
    EIDO_WEBAUTHN_ORIGIN: WEBAUTHN.origin,
  }
  const VAULT = { EIDO_GATE_VAULT_FILE: "/tmp/vault", EIDO_DEV_VAULT: "1" }

  it("is off without its URL", () => {
    expect(gateConfig(BASE).assistant).toBeUndefined()
  })

  it("needs the gate vault, which holds its agent token", () => {
    expect(() =>
      gateConfig({
        ...BASE,
        EIDO_ASSISTANT_RELAY_URL: "http://127.0.0.1:23927",
      })
    ).toThrow("The assistant relay needs EIDO_GATE_KEYCHAIN_PATH")
  })

  it("leaves every surface to the access rules by default and narrows to the ones named", () => {
    expect(
      gateConfig({
        ...BASE,
        ...VAULT,
        EIDO_ASSISTANT_RELAY_URL: "http://127.0.0.1:23927",
      }).assistant
    ).toEqual({
      host: "127.0.0.1",
      port: 23927,
      surfaces: [
        "status",
        "things",
        "calendar_busy",
        "calendar",
        "reminders",
        "proposals",
        "replies",
        "answers",
        "email",
        "texts",
        "look",
      ],
    })
    expect(
      gateConfig({
        ...BASE,
        ...VAULT,
        EIDO_ASSISTANT_RELAY_URL: "http://127.0.0.1:23927",
        EIDO_ASSISTANT_SURFACES: "proposals,things,status",
      }).assistant?.surfaces
    ).toEqual(["status", "things", "proposals"])
  })

  it("dials loopback only", () => {
    expect(() =>
      gateConfig({
        ...BASE,
        ...VAULT,
        EIDO_ASSISTANT_RELAY_URL: "http://192.0.2.7:23927",
      })
    ).toThrow("loopback")
  })
})

describe("APNs configuration (#1176)", () => {
  const BASE = {
    EIDO_GATE_DATA_DIR: "/d",
    EIDO_GATE_SOCKET: "/d/gate.sock",
    EIDO_GATE_CONTROL_SOCKET: "/d/control.sock",
    EIDO_WEBAUTHN_RP_ID: WEBAUTHN.rpId,
    EIDO_WEBAUTHN_ORIGIN: WEBAUTHN.origin,
    EIDO_GATE_VAULT_FILE: "/tmp/vault",
    EIDO_DEV_VAULT: "1",
    EIDO_PUSH_VAPID_SUBJECT: "mailto:ops@example.invalid",
  }
  const APNS = {
    EIDO_APNS_TEAM_ID: "ABCDE12345",
    EIDO_APNS_KEY_ID: "KEY1234567",
    EIDO_APNS_TOPIC: "invalid.example.eido",
  }

  it("is off without the settings, and production by default when they are set", () => {
    expect(gateConfig(BASE).push?.apns).toBeUndefined()
    expect(gateConfig({ ...BASE, ...APNS }).push?.apns).toEqual({
      teamId: "ABCDE12345",
      keyId: "KEY1234567",
      topic: "invalid.example.eido",
      environment: "production",
    })
    expect(
      gateConfig({ ...BASE, ...APNS, EIDO_APNS_ENVIRONMENT: "development" })
        .push?.apns?.environment
    ).toBe("development")
  })

  it.each([
    [
      "a team id without the key id and topic",
      { EIDO_APNS_TEAM_ID: "ABCDE12345" },
      "must be set together",
    ],
    [
      "a topic without the ids",
      { EIDO_APNS_TOPIC: "invalid.example.eido" },
      "must be set together",
    ],
    [
      "a team id of the wrong shape",
      { ...APNS, EIDO_APNS_TEAM_ID: "abcde12345" },
      "EIDO_APNS_TEAM_ID must be",
    ],
    [
      "a key id of the wrong length",
      { ...APNS, EIDO_APNS_KEY_ID: "SHORT" },
      "EIDO_APNS_KEY_ID must be",
    ],
    [
      "a topic with a path in it",
      { ...APNS, EIDO_APNS_TOPIC: "invalid/example" },
      "EIDO_APNS_TOPIC must be",
    ],
    [
      "an unknown environment",
      { ...APNS, EIDO_APNS_ENVIRONMENT: "staging" },
      "EIDO_APNS_ENVIRONMENT must be production or development",
    ],
  ])("refuses %s", (_name, settings, message) => {
    expect(() => gateConfig({ ...BASE, ...settings })).toThrow(message)
  })

  it("needs the Web Push subject, whose vault and settings it rides", () => {
    expect(() =>
      gateConfig({ ...BASE, ...APNS, EIDO_PUSH_VAPID_SUBJECT: "" })
    ).toThrow("EIDO_APNS_TEAM_ID needs EIDO_PUSH_VAPID_SUBJECT")
  })
})

describe("runGate", () => {
  it("logs one audit_chain_broken line at startup for a tampered chain and still starts", async () => {
    const c = config()
    mkdirSync(c.dataDir, { recursive: true, mode: 0o700 })
    const path = join(c.dataDir, CONTROL_DB_FILE)
    const seeded = openControlDb(path)
    for (const target of ["a", "b", "c"]) {
      append(seeded, {
        actor: "system",
        action: "things.read.lists",
        target,
        detailHash: "0".repeat(64),
      })
    }
    seeded.close()
    const raw = new DatabaseSync(path)
    raw.exec(
      "DROP TRIGGER audit_log_no_update; UPDATE audit_log SET target = 'evil' WHERE seq = 2"
    )
    raw.close()
    const gate = await runGate(c)
    await gate.close()
    const logged = readFileSync(join(c.dataDir, GATE_LOG_FILE), "utf8")
    const broken = logged
      .trim()
      .split("\n")
      .filter((line) => line.includes("audit_chain_broken"))
    expect(broken).toHaveLength(1)
    expect(broken[0]).toContain('"brokenAtSeq":3')
    expect(logged).not.toContain("evil")
  })

  it("tells the doctor on its control socket what it and core know", async () => {
    const c = config()
    await runGate(c)
    const doctor = async () => {
      const answer = await call(
        { socketPath: c.controlSocketPath, timeoutMs: 5_000 },
        "GET",
        "/health/facts"
      )
      const checked = validateSetupFacts(answer.body)
      if (!checked.ok) throw new Error(checked.errors.join("; "))
      return checked.value.facts
    }
    const before = await doctor()
    expect(before).toEqual(
      expect.arrayContaining([
        { check: "activity.chain", code: "whole" },
        { check: "passkeys.count", code: "none" },
        { check: "claude.link", code: "off" },
        { check: "alerts.sender", code: "off" },
        { check: "gmail.client", code: "off" },
        { check: "password-managers.command", code: "off" },
      ])
    )
    const fact = { check: "gmail.sync", code: "failing" }
    expect(before).not.toContainEqual(fact)
    await createHealthClient({ socketPath: c.socketPath }).report([fact])
    expect(await doctor()).toContainEqual(fact)
  }, 60_000)

  it("keeps the stand-ins of hidden people in a file of their own, and starts without one it can't open", async () => {
    const c: GateConfig = {
      ...config(),
      vault: {
        kind: "file",
        path: join(dir, "stand-ins-vault.json"),
        devFlag: true,
      },
    }
    const path = join(c.dataDir, STAND_INS_DB_FILE)
    const gate = await runGate(c)
    await gate.close()
    // Closed with the gate, so nothing else holds it.
    const db = new DatabaseSync(path)
    db.exec("PRAGMA user_version = 2")
    db.close()
    const again = await runGate(c)
    await again.close()
    const logged = readFileSync(join(c.dataDir, GATE_LOG_FILE), "utf8")
    expect(logged.split("stand_ins_unavailable")).toHaveLength(2)
    expect(logged.split('"started"')).toHaveLength(3)
  }, 60_000)
  it.skipIf(process.platform === "win32")(
    "closes its data folder and database to other users at start, whatever they were before",
    async () => {
      const c = config()
      mkdirSync(c.dataDir, { recursive: true })
      const path = join(c.dataDir, CONTROL_DB_FILE)
      openControlDb(path).close()
      chmodSync(c.dataDir, 0o755)
      chmodSync(path, 0o644)
      const gate = await runGate(c)
      const modes = Object.fromEntries(
        readdirSync(c.dataDir)
          .filter((name) => name.startsWith(CONTROL_DB_FILE))
          .map((name) => [name, statSync(join(c.dataDir, name)).mode & 0o777])
      )
      expect(statSync(c.dataDir).mode & 0o777).toBe(0o700)
      expect(modes).toMatchObject({ [CONTROL_DB_FILE]: 0o600 })
      expect(new Set(Object.values(modes))).toEqual(new Set([0o600]))
      await gate.close()
    }
  )

  // These rows start real gates: see the note on the ADR 0004 row above (#898).
  it("opens the control DB, serves both sockets, logs to its own file and stops cleanly", async () => {
    const c = config()
    const gate = await runGate(c)
    expect(existsSync(join(c.dataDir, CONTROL_DB_FILE))).toBe(true)
    if (process.platform !== "win32") {
      expect(statSync(c.socketPath).mode & 0o777).toBe(0o660)
      expect(statSync(c.controlSocketPath).mode & 0o777).toBe(0o600)
    }
    expect(
      await createIntentClient({ socketPath: c.socketPath }).listPending()
    ).toEqual([])
    await gate.close()
    expect(() => runningGate()).toThrow("the gate is not started")
    const events = readFileSync(join(c.dataDir, GATE_LOG_FILE), "utf8")
      .trim()
      .split("\n")
      .map((line) => {
        const parsed: unknown = JSON.parse(line)
        return typeof parsed === "object" &&
          parsed !== null &&
          "event" in parsed
          ? parsed.event
          : undefined
      })
    expect(events).toEqual([
      "started",
      "request.start",
      "request.end",
      "stopped",
    ])
  }, 60_000)

  it("stops the gate again when a socket cannot be opened", async () => {
    const c = { ...config(), controlSocketPath: join(dir, "missing", "c.sock") }
    await expect(runGate(c)).rejects.toThrow()
    expect(() => runningGate()).toThrow("the gate is not started")
    const again = await runGate(config())
    await again.close()
  }, 60_000)

  it("runs the file helper from a private copy in the data directory, removed at stop and after a failed start", async () => {
    const source = join(realpathSync.native(dir), "eido-file-helper")
    writeFileSync(source, "synthetic helper bytes", { mode: 0o700 })
    const fileHelper = {
      path: source,
      sha256: createHash("sha256")
        .update("synthetic helper bytes")
        .digest("hex"),
    }
    const copies = (dataDir: string) =>
      readdirSync(dataDir).filter((name) =>
        name.startsWith("eido-file-helper.")
      )
    const c = { ...config(), fileHelper }
    mkdirSync(c.dataDir, { recursive: true, mode: 0o700 })
    const stale = "eido-file-helper.0123456789abcdef"
    mkdirSync(join(c.dataDir, stale), { mode: 0o700 })
    const gate = await runGate(c)
    const running = copies(c.dataDir)
    expect(running).toHaveLength(1)
    expect(running).not.toContain(stale)
    expect(
      readFileSync(join(c.dataDir, running[0] ?? "", "file-helper"), "utf8")
    ).toBe("synthetic helper bytes")
    await gate.close()
    expect(copies(c.dataDir)).toEqual([])

    await expect(
      runGate({ ...c, controlSocketPath: join(dir, "missing", "c.sock") })
    ).rejects.toThrow()
    expect(copies(c.dataDir)).toEqual([])
  }, 60_000)

  it("starts with a password manager off when its command no longer has the pinned bytes, and removes the copies it runs", async () => {
    const source = join(realpathSync.native(dir), "pass-cli")
    writeFileSync(source, "synthetic cli bytes", { mode: 0o700 })
    const other = join(realpathSync.native(dir), "op")
    writeFileSync(other, "synthetic op bytes", { mode: 0o700 })
    const pinned = (path: string, bytes: string) => ({
      path,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    })
    const c: GateConfig = {
      ...config(),
      passCommands: {
        proton_pass: pinned(source, "synthetic cli bytes"),
        onepassword: pinned(other, "synthetic op bytes"),
      },
    }
    const copies = () => readdirSync(join(c.dataDir, "proton-pass", "bin"))
    const others = () => readdirSync(join(c.dataDir, "onepassword", "bin"))
    const gate = await runGate(c)
    expect(copies()).toHaveLength(1)
    expect(others()).toHaveLength(1)
    await gate.close()
    expect(copies()).toEqual([])
    expect(others()).toEqual([])

    writeFileSync(source, "an update of the cli")
    const again = await runGate(c)
    expect(copies()).toEqual([])
    expect(others()).toHaveLength(1)
    await again.close()
  }, 60_000)

  it("serves the phone listener on loopback TCP, by Host, below its base path", async () => {
    const c: GateConfig = {
      ...config(),
      phone: {
        host: "127.0.0.1",
        port: 0,
        basePath: "/api/gate",
        allowedHosts: ["mac.example.invalid"],
      },
    }
    const gate = await runGate(c)
    try {
      const phone = gate.phone
      if (phone === undefined)
        throw new Error("the phone listener did not start")
      const listen = `127.0.0.1:${String(phone.port)}`
      expect(phone.allowedHosts).toEqual([listen, "mac.example.invalid"])
      const auth = testAuthenticator()
      runningGate()
        .db.prepare(
          "INSERT INTO credentials (credential_id, public_key, sign_count, created_at) VALUES (?, ?, 0, ?)"
        )
        .run(auth.credentialId, auth.publicKey, new Date().toISOString())
      const json = {
        host: "mac.example.invalid",
        "content-type": "application/json",
      }

      const misdirected = await send(
        phone.port,
        "GET",
        "/api/gate/passkey/status",
        {
          host: "evil.example.invalid",
        }
      )
      expect(misdirected.status).toBe(421)
      const audit = await send(phone.port, "GET", "/api/gate/audit/chain", json)
      expect(audit.status).toBe(401)
      const gated = await send(phone.port, "GET", "/api/gate/approvals", json)
      expect(gated.status).toBe(401)

      const options = await send(
        phone.port,
        "POST",
        "/api/gate/auth/login/options",
        json
      )
      const challenge =
        typeof options.body === "object" &&
        options.body !== null &&
        "challenge" in options.body
          ? String(options.body.challenge)
          : ""
      const login = await send(
        phone.port,
        "POST",
        "/api/gate/auth/login",
        json,
        {
          assertion: assertion(auth, challenge),
        }
      )
      expect(login.status).toBe(200)
      const setCookie = login.headers["set-cookie"]?.[0] ?? ""
      expect(setCookie).toContain(
        "; Path=/api/gate; HttpOnly; Secure; SameSite=Strict"
      )
      expect(login.headers["cache-control"]).toBe("no-store")

      const listed = await send(phone.port, "GET", "/api/gate/approvals", {
        host: listen,
        cookie: setCookie.split(";")[0] ?? "",
      })
      expect(listed).toMatchObject({ status: 200, body: { intents: [] } })
    } finally {
      await gate.close()
    }
  })

  it("has no TCP listener when the phone port is not set", async () => {
    const gate = await runGate(config())
    expect(gate.phone).toBeUndefined()
  })
})

describe("runGate with the production vault selection", () => {
  it("uses the injected Keychain vault instance for Web Push secrets", async () => {
    const selected: VaultConfig = {
      kind: "keychain",
      path: "/Users/gate/Library/Keychains/eido.keychain-db",
    }
    const vault = new InMemoryVault()
    const factory = vi.fn((selection: VaultConfig) => {
      expect(selection).toEqual(selected)
      return vault
    })
    const gate = await startGate(
      {
        ...config(),
        push: {
          vault: selected,
          subject: "mailto:ops@example.invalid",
          windowMs: 60_000,
          nudgeThreshold: 5,
          nudgeWindowMs: 120_000,
        },
      },
      () => new Date(),
      factory
    )
    try {
      expect(factory).toHaveBeenCalledTimes(1)
      const secret = await vault.get({
        connector: "eido-web-push",
        kind: "api_key",
        client: "write",
      })
      expect(typeof secret).toBe("string")
      expect(vapidPublicKey(secret ?? "")).toMatch(/^[A-Za-z0-9_-]+$/)
    } finally {
      await gate.close()
    }
  })
})

describe("gateConfig with Bridge", () => {
  const BASE = {
    EIDO_GATE_DATA_DIR: "/d",
    EIDO_GATE_SOCKET: "/d/gate.sock",
    EIDO_GATE_CONTROL_SOCKET: "/d/control.sock",
    EIDO_WEBAUTHN_RP_ID: WEBAUTHN.rpId,
    EIDO_WEBAUTHN_ORIGIN: WEBAUTHN.origin,
    EIDO_BRIDGE_HOST: "127.0.0.1",
    EIDO_BRIDGE_IMAP_PORT: "1143",
    EIDO_BRIDGE_SMTP_PORT: "1025",
    EIDO_BRIDGE_USERNAME: "assistant@example.invalid",
    EIDO_BRIDGE_CERT_PATH: "",
    EIDO_BRIDGE_CERT_SHA256: "",
  }
  let certificate: ReturnType<typeof createTestCertificate>
  // createTestCertificate runs openssl synchronously; on a loaded windows-latest runner the
  // equivalent hook in bridge.test.ts exceeded Vitest's 10 s hook default (#898).
  beforeAll(() => {
    certificate = createTestCertificate()
    BASE.EIDO_BRIDGE_CERT_PATH = certificate.certPath
    BASE.EIDO_BRIDGE_CERT_SHA256 = certificate.sha256
  }, 60_000)
  afterAll(() => certificate.cleanup())

  it("reads Bridge and its development vault, with no password in the config", () => {
    const config = gateConfig({
      ...BASE,
      EIDO_GATE_VAULT_FILE: "/vault/dev.json",
      EIDO_DEV_VAULT: "1",
    })
    expect(config.bridge).toEqual({
      config: {
        host: "127.0.0.1",
        imapPort: 1143,
        smtpPort: 1025,
        tls: "starttls",
        certificatePem: certificate.cert,
        certificateSha256: certificate.sha256,
        certificatePath: certificate.certPath,
        username: "assistant@example.invalid",
        searchFolders: ["INBOX"],
      },
      vault: { kind: "file", path: "/vault/dev.json", devFlag: true },
    })
  })

  it("selects the configured Keychain for Bridge", () => {
    const selected = gateConfig({
      ...BASE,
      EIDO_GATE_KEYCHAIN_PATH: "/Users/gate/Library/Keychains/eido.keychain-db",
    })
    expect(selected.bridge?.vault).toEqual({
      kind: "keychain",
      path: "/Users/gate/Library/Keychains/eido.keychain-db",
    })
  })

  it("leaves the development flag off unless it is exactly 1", () => {
    expect(() =>
      gateConfig({
        ...BASE,
        EIDO_GATE_VAULT_FILE: "/v.json",
        EIDO_DEV_VAULT: "true",
      })
    ).toThrow("EIDO_GATE_VAULT_FILE requires EIDO_DEV_VAULT=1")
  })

  it("refuses Bridge without a vault file", () => {
    expect(() => gateConfig(BASE)).toThrow(
      "Bridge needs EIDO_GATE_KEYCHAIN_PATH"
    )
  })

  it("has no Bridge when its host is not set", () => {
    expect(gateConfig({ ...BASE, EIDO_BRIDGE_HOST: "" }).bridge).toBeUndefined()
  })
})

describe("gateConfig with Gmail", () => {
  const BASE = {
    EIDO_GATE_DATA_DIR: "/d",
    EIDO_GATE_SOCKET: "/d/gate.sock",
    EIDO_GATE_CONTROL_SOCKET: "/d/control.sock",
    EIDO_WEBAUTHN_RP_ID: WEBAUTHN.rpId,
    EIDO_WEBAUTHN_ORIGIN: WEBAUTHN.origin,
  }

  it("enables the Gmail transport with a public client ID and vault path", () => {
    expect(
      gateConfig({
        ...BASE,
        EIDO_GMAIL_CLIENT_ID: "test-client-id",
        EIDO_GATE_VAULT_FILE: "/vault/dev.json",
        EIDO_DEV_VAULT: "1",
      }).gmail
    ).toEqual({
      clientId: "test-client-id",
      vault: { kind: "file", path: "/vault/dev.json", devFlag: true },
    })
  })

  it("requires a vault file when Gmail is enabled", () => {
    expect(() =>
      gateConfig({ ...BASE, EIDO_GMAIL_CLIENT_ID: "test-client-id" })
    ).toThrow("Gmail needs EIDO_GATE_KEYCHAIN_PATH")
  })

  it("selects an absolute Keychain path for all enabled gate services", () => {
    const selected = gateConfig({
      ...BASE,
      EIDO_GATE_KEYCHAIN_PATH: "/Users/gate/Library/Keychains/eido.keychain-db",
      EIDO_GMAIL_CLIENT_ID: "test-client-id",
      EIDO_PUSH_VAPID_SUBJECT: "mailto:ops@example.invalid",
    })
    const expected = {
      kind: "keychain",
      path: "/Users/gate/Library/Keychains/eido.keychain-db",
    }
    expect(selected.gmail?.vault).toEqual(expected)
    expect(selected.push?.vault).toEqual(expected)
  })

  it("rejects conflicting, relative and dev-flagged production vault selections", () => {
    const base = { ...BASE, EIDO_GMAIL_CLIENT_ID: "test-client-id" }
    expect(() =>
      gateConfig({
        ...base,
        EIDO_GATE_KEYCHAIN_PATH: "/Users/gate/eido.keychain-db",
        EIDO_GATE_VAULT_FILE: "/tmp/vault.json",
        EIDO_DEV_VAULT: "1",
      })
    ).toThrow("Set only one of EIDO_GATE_KEYCHAIN_PATH or EIDO_GATE_VAULT_FILE")
    expect(() =>
      gateConfig({
        ...base,
        EIDO_GATE_KEYCHAIN_PATH: "relative.keychain-db",
      })
    ).toThrow("EIDO_GATE_KEYCHAIN_PATH must be an absolute path")
    expect(() =>
      gateConfig({
        ...base,
        EIDO_GATE_KEYCHAIN_PATH: "/Users/gate/eido.keychain-db",
        EIDO_DEV_VAULT: "1",
      })
    ).toThrow("EIDO_DEV_VAULT=1 cannot be used with EIDO_GATE_KEYCHAIN_PATH")
  })
})

describe("gateConfig with Google sign-in (#662)", () => {
  const CALLBACK = `${WEBAUTHN.origin}/api/gate/connect/google/callback`
  const BASE = {
    EIDO_GATE_DATA_DIR: "/d",
    EIDO_GATE_SOCKET: "/d/gate.sock",
    EIDO_GATE_CONTROL_SOCKET: "/d/control.sock",
    EIDO_WEBAUTHN_RP_ID: WEBAUTHN.rpId,
    EIDO_WEBAUTHN_ORIGIN: WEBAUTHN.origin,
    EIDO_GATE_VAULT_FILE: "/vault/dev.json",
    EIDO_DEV_VAULT: "1",
  }

  it("is off without a redirect URI", () => {
    expect(gateConfig(BASE).google).toBeUndefined()
  })

  it("takes the redirect URI and each client id that is set", () => {
    expect(
      gateConfig({
        ...BASE,
        EIDO_GOOGLE_REDIRECT_URI: CALLBACK,
        EIDO_GMAIL_CLIENT_ID: "test-write-id",
        EIDO_DRIVE_CLIENT_ID: "test-drive-id",
        EIDO_GMAIL_READ_CLIENT_ID: "",
        EIDO_GATE_EGRESS_PORT: "8711",
      }).google
    ).toEqual({
      redirectUri: CALLBACK,
      clientIds: { gmail: "test-write-id", drive: "test-drive-id" },
    })
  })

  it("configures all Google targets and egress from EIDO_GOOGLE_CLIENT_ID when overrides are unset", () => {
    const config = gateConfig({
      ...BASE,
      EIDO_GOOGLE_REDIRECT_URI: CALLBACK,
      EIDO_GOOGLE_CLIENT_ID: "shared-google-id",
      EIDO_GATE_EGRESS_PORT: "8711",
    })
    expect(config.google).toEqual({
      redirectUri: CALLBACK,
      clientIds: {
        gmail: "shared-google-id",
        "gmail-read": "shared-google-id",
        drive: "shared-google-id",
      },
    })
    expect(config.gmail?.clientId).toBe("shared-google-id")
    expect(config.egress?.clientIds).toEqual({
      gmail: "shared-google-id",
      drive: "shared-google-id",
    })
  })

  it("lets per-target overrides take precedence over EIDO_GOOGLE_CLIENT_ID", () => {
    const config = gateConfig({
      ...BASE,
      EIDO_GOOGLE_REDIRECT_URI: CALLBACK,
      EIDO_GOOGLE_CLIENT_ID: "shared-google-id",
      EIDO_GMAIL_CLIENT_ID: "specific-write-id",
      EIDO_GMAIL_READ_CLIENT_ID: "specific-read-id",
      EIDO_DRIVE_CLIENT_ID: "specific-drive-id",
      EIDO_GATE_EGRESS_PORT: "8711",
    })
    expect(config.google).toEqual({
      redirectUri: CALLBACK,
      clientIds: {
        gmail: "specific-write-id",
        "gmail-read": "specific-read-id",
        drive: "specific-drive-id",
      },
    })
    expect(config.gmail?.clientId).toBe("specific-write-id")
    expect(config.egress?.clientIds).toEqual({
      gmail: "specific-read-id",
      drive: "specific-drive-id",
    })
  })

  it("needs a vault", () => {
    const noVault: Record<string, string> = { ...BASE }
    delete noVault["EIDO_GATE_VAULT_FILE"]
    delete noVault["EIDO_DEV_VAULT"]
    expect(() =>
      gateConfig({ ...noVault, EIDO_GOOGLE_REDIRECT_URI: CALLBACK })
    ).toThrow("Google sign-in needs EIDO_GATE_KEYCHAIN_PATH")
  })

  it.each([
    ["not a URL", "callback"],
    ["plain http", CALLBACK.replace("https:", "http:")],
    [
      "another origin",
      "https://other.example.invalid/api/gate/connect/google/callback",
    ],
    ["a query", `${CALLBACK}?x=1`],
    ["a fragment", `${CALLBACK}#x`],
    ["another path", `${WEBAUTHN.origin}/api/gate/callback`],
  ])("refuses a redirect URI with %s", (_name, uri) => {
    expect(() =>
      gateConfig({ ...BASE, EIDO_GOOGLE_REDIRECT_URI: uri })
    ).toThrow("EIDO_GOOGLE_REDIRECT_URI must be")
  })
})

describe("runGate with Gmail", () => {
  it("routes an auto mark read through the pinned Gmail connector and stores its inverse", async () => {
    const c = {
      ...config(),
      phone: {
        host: "127.0.0.1" as const,
        port: 0,
        basePath: "/api/gate",
        allowedHosts: [],
      },
      gmail: {
        vault: {
          kind: "file" as const,
          path: join(dir, "vault", "dev.json"),
          devFlag: true,
        },
        clientId: "test-client-id",
      },
    }
    await new FileVault({ path: c.gmail.vault.path, devFlag: true }).set(
      { connector: "gmail", kind: "access_token", client: "write" },
      "test-access-token"
    )
    const calls: string[] = []
    vi.stubGlobal("fetch", (input: string, init: RequestInit) => {
      expect(new Headers(init.headers).get("authorization")).toBe(
        "Bearer test-access-token"
      )
      calls.push(`${init.method} ${input}`)
      return Promise.resolve(
        init.method === "GET"
          ? Response.json({ labelIds: ["INBOX", "UNREAD"] })
          : new Response(null, { status: 204 })
      )
    })
    const gate = await runGate(c)
    try {
      const gmail = manifest("gmail", [MAIL_OPS[3]!])
      gmail.egress.hosts = [
        {
          host: "gmail.googleapis.com",
          methods: ["GET", "POST"],
          pathPrefixes: ["/gmail/v1/users/me"],
        },
      ]
      gmail.operations[0]!.routes = [
        {
          host: "gmail.googleapis.com",
          method: "POST",
          pathPattern: "/gmail/v1/users/me/messages/batchModify",
        },
      ]
      gmail.operations.push({
        name: "get_message",
        effect: "read",
        reversibility: "reversible",
        defaultTier: "auto",
        sensitivity: "normal",
        untrustedOutput: true,
        authScopes: ["write"],
        routes: [
          {
            host: "gmail.googleapis.com",
            method: "GET",
            pathPattern: "/gmail/v1/users/me/messages/{id}",
          },
        ],
      })
      signedPin(runningGate().db, gmail)
      reloadPolicy()
      const proposal = await createIntentClient({
        socketPath: c.socketPath,
      }).propose({
        intent: sample("email.markRead"),
        origin: "reactive",
      })
      expect(proposal).toMatchObject({ tier: "auto", state: "executed" })
      expect(calls).toEqual([
        "GET https://gmail.googleapis.com/gmail/v1/users/me/messages/msg-1?format=minimal",
        "POST https://gmail.googleapis.com/gmail/v1/users/me/messages/batchModify",
      ])
      expect(
        runningGate()
          .db.prepare("SELECT inverse_op FROM executions WHERE intent_id=?")
          .get(proposal.id)?.["inverse_op"]
      ).toBe(
        '{"args":{"messageIds":["msg-1"],"read":false},"connector":"gmail","kind":"email.markRead"}'
      )
      const phone = gate.phone
      if (phone === undefined) throw new Error("phone listener did not start")
      const host = `127.0.0.1:${String(phone.port)}`
      const headers = { host, "content-type": "application/json" }
      const authenticator = testAuthenticator()
      runningGate()
        .db.prepare(
          "INSERT INTO credentials (credential_id, public_key, sign_count, created_at) VALUES (?, ?, 0, ?)"
        )
        .run(
          authenticator.credentialId,
          authenticator.publicKey,
          new Date().toISOString()
        )
      const loginOptions = await send(
        phone.port,
        "POST",
        "/api/gate/auth/login/options",
        headers
      )
      const challenge =
        typeof loginOptions.body === "object" &&
        loginOptions.body !== null &&
        "challenge" in loginOptions.body
          ? String(loginOptions.body.challenge)
          : ""
      const login = await send(
        phone.port,
        "POST",
        "/api/gate/auth/login",
        headers,
        { assertion: assertion(authenticator, challenge) }
      )
      const setCookie = login.headers["set-cookie"]
      const cookie = Array.isArray(setCookie) ? setCookie[0] : setCookie
      if (typeof cookie !== "string")
        throw new Error("phone listener did not issue a session")
      const undone = await send(
        phone.port,
        "POST",
        `/api/gate/executions/${proposal.id}/undo`,
        { ...headers, cookie: cookie.split(";")[0] ?? "" },
        {}
      )
      expect(undone).toMatchObject({
        status: 200,
        body: { id: proposal.id, undone: true },
      })
      expect(calls).toEqual([
        "GET https://gmail.googleapis.com/gmail/v1/users/me/messages/msg-1?format=minimal",
        "POST https://gmail.googleapis.com/gmail/v1/users/me/messages/batchModify",
        "GET https://gmail.googleapis.com/gmail/v1/users/me/messages/msg-1?format=minimal",
        "POST https://gmail.googleapis.com/gmail/v1/users/me/messages/batchModify",
      ])
      expect(
        runningGate()
          .db.prepare("SELECT intent_id FROM execution_undos WHERE intent_id=?")
          .get(proposal.id)?.["intent_id"]
      ).toBe(proposal.id)
    } finally {
      await gate.close()
    }
  })
})

describe("gateConfig with read connectors", () => {
  const BASE = {
    EIDO_GATE_DATA_DIR: "/d",
    EIDO_GATE_SOCKET: "/d/gate.sock",
    EIDO_GATE_CONTROL_SOCKET: "/d/control.sock",
    EIDO_WEBAUTHN_RP_ID: WEBAUTHN.rpId,
    EIDO_WEBAUTHN_ORIGIN: WEBAUTHN.origin,
    EIDO_GATE_VAULT_FILE: "/vault/dev.json",
    EIDO_DEV_VAULT: "1",
  }

  it("runs the egress proxy with each configured read client", () => {
    expect(
      gateConfig({
        ...BASE,
        EIDO_GMAIL_READ_CLIENT_ID: "gmail-read-client",
        EIDO_DRIVE_CLIENT_ID: "drive-client",
        EIDO_GATE_EGRESS_PORT: "8417",
      }).egress
    ).toEqual({
      vault: { kind: "file", path: "/vault/dev.json", devFlag: true },
      port: 8417,
      clientIds: { gmail: "gmail-read-client", drive: "drive-client" },
    })
    expect(
      gateConfig({
        ...BASE,
        EIDO_DRIVE_CLIENT_ID: "drive-client",
        EIDO_GATE_EGRESS_PORT: "0",
      }).egress?.clientIds
    ).toEqual({ drive: "drive-client" })
  })

  it("runs the egress proxy for SimpleFIN alone, which needs no OAuth client", () => {
    expect(
      gateConfig({
        ...BASE,
        EIDO_GATE_SIMPLEFIN: "1",
        EIDO_GATE_EGRESS_PORT: "8417",
      }).egress
    ).toEqual({
      vault: { kind: "file", path: "/vault/dev.json", devFlag: true },
      port: 8417,
      clientIds: {},
      basicUrlConnectors: ["simplefin"],
    })
    expect(() => gateConfig({ ...BASE, EIDO_GATE_SIMPLEFIN: "1" })).toThrow(
      "a read connector needs EIDO_GATE_EGRESS_PORT"
    )
    expect(() =>
      gateConfig({
        ...BASE,
        EIDO_GATE_SIMPLEFIN: "yes",
        EIDO_GATE_EGRESS_PORT: "8417",
      })
    ).toThrow("EIDO_GATE_SIMPLEFIN must be 1 or unset")
  })

  it("runs no egress proxy without a read client", () => {
    expect(gateConfig(BASE).egress).toBeUndefined()
  })

  it("rejects a read client without a port, a port without a client, and a bad port", () => {
    expect(() =>
      gateConfig({ ...BASE, EIDO_DRIVE_CLIENT_ID: "drive-client" })
    ).toThrow("a read connector needs EIDO_GATE_EGRESS_PORT")
    expect(() =>
      gateConfig({ ...BASE, EIDO_GATE_EGRESS_PORT: "8417" })
    ).toThrow(
      "EIDO_GATE_EGRESS_PORT needs a read connector: EIDO_GMAIL_READ_CLIENT_ID or EIDO_DRIVE_CLIENT_ID or EIDO_GATE_SIMPLEFIN=1"
    )
    expect(() =>
      gateConfig({
        ...BASE,
        EIDO_DRIVE_CLIENT_ID: "drive-client",
        EIDO_GATE_EGRESS_PORT: "70000",
      })
    ).toThrow('EIDO_GATE_EGRESS_PORT must be a port number, not "70000"')
  })

  it("requires a vault for the egress proxy", () => {
    expect(() =>
      gateConfig({
        ...BASE,
        EIDO_GATE_VAULT_FILE: undefined,
        EIDO_DEV_VAULT: undefined,
        EIDO_DRIVE_CLIENT_ID: "drive-client",
        EIDO_GATE_EGRESS_PORT: "8417",
      })
    ).toThrow("The read egress proxy needs EIDO_GATE_KEYCHAIN_PATH")
  })
})

describe("runGate with a read connector", () => {
  const EXPIRED = "synthetic-expired-read-token"
  const FRESH = "synthetic-fresh-read-token"
  const REFRESH = "synthetic-read-refresh-token"
  const CLIENT_SECRET = "synthetic-read-client-secret"
  const SECRETS = [EXPIRED, FRESH, REFRESH, CLIENT_SECRET]

  function readManifest(
    name: string,
    host: string,
    prefix: string,
    patterns: readonly string[]
  ): ConnectorManifest {
    const pinned = manifest(name, [])
    pinned.egress.hosts = [{ host, methods: ["GET"], pathPrefixes: [prefix] }]
    pinned.operations = patterns.map((pathPattern, index) => ({
      name: `read_${String(index)}`,
      effect: "read",
      reversibility: "reversible",
      defaultTier: "auto",
      sensitivity: "normal",
      untrustedOutput: true,
      authScopes: ["write"],
      routes: [{ host, method: "GET", pathPattern }],
    }))
    return pinned
  }

  /** A fake Google: the token endpoint issues FRESH, and the APIs accept only `accepted`. */
  function fakeGoogle(accepted: readonly string[]) {
    const seen: string[] = []
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>((input, init) => {
        const url = input instanceof Request ? input.url : input.toString()
        seen.push(url)
        if (url === "https://oauth2.googleapis.com/token")
          return Promise.resolve(Response.json({ access_token: FRESH }))
        const authorization = new Headers(init?.headers).get("authorization")
        return Promise.resolve(
          accepted.some((token) => authorization === `Bearer ${token}`)
            ? Response.json({
                emailAddress: "owner@example.invalid",
                startPageToken: "42",
              })
            : new Response(null, { status: 401 })
        )
      })
    )
    return seen
  }

  async function readCredentials(
    path: string,
    connector: string,
    access?: string
  ): Promise<void> {
    const vault = new FileVault({ path, devFlag: true })
    const key = { connector, client: "read" } as const
    await vault.set({ ...key, kind: "refresh_token" }, REFRESH)
    await vault.set({ ...key, kind: "api_key" }, CLIENT_SECRET)
    if (access !== undefined)
      await vault.set({ ...key, kind: "access_token" }, access)
  }

  /** One request through the proxy over node:http, since `fetch` is the fake upstream. */
  function throughProxy(
    port: number,
    connector: string,
    target: string
  ): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      const req = request(
        {
          host: "127.0.0.1",
          port,
          agent: false,
          method: "GET",
          path: "/",
          headers: { "x-eido-connector": connector, "x-eido-target": target },
        },
        (res) => {
          const chunks: Buffer[] = []
          res.on("data", (chunk: Buffer) => chunks.push(chunk))
          res.on("end", () => {
            resolve({
              status: res.statusCode ?? 0,
              body: Buffer.concat(chunks).toString("utf8"),
            })
          })
        }
      )
      req.on("error", reject)
      req.end()
    })
  }

  it("alerts the phone when a connector stops and when a write that needs no asking does not run", async () => {
    const vaultPath = join(dir, "vault", "dev.json")
    await readCredentials(vaultPath, "drive", EXPIRED)
    const pushes: string[] = []
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>((input) => {
        const url = input instanceof Request ? input.url : input.toString()
        if (url.startsWith("https://web.push.apple.com/")) {
          pushes.push(url)
          return Promise.resolve(new Response(null, { status: 201 }))
        }
        return Promise.resolve(
          url === "https://oauth2.googleapis.com/token"
            ? Response.json({ error: "invalid_grant" }, { status: 400 })
            : new Response(null, { status: 401 })
        )
      })
    )
    const vault = { kind: "file", path: vaultPath, devFlag: true } as const
    const c: GateConfig = {
      ...config(),
      push: {
        vault,
        subject: "mailto:ops@example.invalid",
        windowMs: 60_000,
        nudgeThreshold: 5,
        nudgeWindowMs: 120_000,
      },
      egress: { vault, port: 0, clientIds: { drive: "synthetic-client" } },
    }
    const gate = await runGate(c)
    const { db } = runningGate()
    const receiver = createECDH("prime256v1")
    const subscription = {
      endpoint: "https://web.push.apple.com/send/phone",
      p256dh: receiver.generateKeys("base64url", "uncompressed"),
      auth: randomBytes(16).toString("base64url"),
    }
    registerPushSubscription(
      db,
      subscription,
      controlAuthorization(db, preparePushRegistration(db, subscription))
    )
    signedPin(
      db,
      readManifest("drive", "www.googleapis.com", "/drive/v3", [
        "/drive/v3/files/{id}",
      ])
    )
    signedPin(db, manifest("gmail", MAIL_OPS))
    const alerts = () =>
      auditRows(db)
        .map((row) => row.action)
        .filter((action) => /^push\.(connector|execution)_/.test(action))

    const read = await throughProxy(
      gate.egress?.port ?? 0,
      "drive",
      "https://www.googleapis.com/drive/v3/files/file-1"
    )
    expect(read.status).toBe(502)
    await vi.waitFor(() =>
      expect(alerts()).toEqual(["push.connector_sent.201"])
    )

    // Gmail has no transport in this gate, so the write fails after it is claimed.
    const proposed = await createIntentClient({
      socketPath: c.socketPath,
    }).propose({
      intent: { ...sample("email.label"), connector: "gmail" },
      origin: "reactive",
    })
    expect(proposed).toMatchObject({ tier: "auto", state: "failed" })
    await vi.waitFor(() =>
      expect(alerts()).toEqual([
        "push.connector_sent.201",
        "push.execution_sent.201",
      ])
    )
    expect(pushes).toHaveLength(2)
  }, 60_000)

  it("starts no egress proxy without a read connector", async () => {
    const gate = await runGate(config())
    expect(gate.egress).toBeUndefined()
  })

  it("starts the proxy, refreshes an expired read token, and probes the connector", async () => {
    const vaultPath = join(dir, "vault", "dev.json")
    await readCredentials(vaultPath, "drive", EXPIRED)
    const seen = fakeGoogle([FRESH])
    const c: GateConfig = {
      ...config(),
      egress: {
        vault: { kind: "file", path: vaultPath, devFlag: true },
        port: 0,
        clientIds: { drive: "synthetic-drive-client" },
      },
    }
    const gate = await runGate(c)
    signedPin(
      runningGate().db,
      readManifest("drive", "www.googleapis.com", "/drive/v3", [
        "/drive/v3/files/{id}",
        "/drive/v3/changes/startPageToken",
      ])
    )
    const port = gate.egress?.port
    if (port === undefined) throw new Error("the egress proxy did not start")
    const read = await throughProxy(
      port,
      "drive",
      "https://www.googleapis.com/drive/v3/files/file-1"
    )
    expect(read.status).toBe(200)
    expect(JSON.parse(read.body)).toMatchObject({ startPageToken: "42" })
    expect(seen).toEqual([
      "https://www.googleapis.com/drive/v3/files/file-1",
      "https://oauth2.googleapis.com/token",
      "https://www.googleapis.com/drive/v3/files/file-1",
    ])
    const checked = await createConnectClient({
      socketPath: c.controlSocketPath,
    }).connected("drive")
    // Three calls reached Google: the refused read, its retry with the refreshed token, and the
    // probe. Each took one request from Drive's daily budget (ADR 0014).
    expect(checked.connectors).toEqual([
      {
        name: "drive",
        health: "healthy",
        consecutiveFailures: 0,
        requestsToday: 3,
        requestLimit: 5000,
      },
    ])
    expect(seen.at(-1)).toBe(
      "https://www.googleapis.com/drive/v3/changes/startPageToken"
    )
    const logged = [
      read.body,
      JSON.stringify(checked),
      loggedText(runningGate().db),
      readFileSync(join(c.dataDir, GATE_LOG_FILE), "utf8"),
    ].join("\n")
    expect(logged).toContain(`"egressPort":${String(port)}`)
    for (const secret of SECRETS) expect(logged).not.toContain(secret)
    await gate.close()
    await expect(
      throughProxy(port, "drive", "https://www.googleapis.com/drive/v3/files/x")
    ).rejects.toThrow("ECONNREFUSED")
  })

  it("checks both Gmail clients when the compose and read clients are configured", async () => {
    const vaultPath = join(dir, "vault", "dev.json")
    await readCredentials(vaultPath, "gmail", FRESH)
    await new FileVault({ path: vaultPath, devFlag: true }).set(
      { connector: "gmail", kind: "access_token", client: "write" },
      "synthetic-write-token"
    )
    fakeGoogle(["synthetic-write-token", FRESH])
    const vault = { kind: "file" as const, path: vaultPath, devFlag: true }
    const c: GateConfig = {
      ...config(),
      gmail: { vault, clientId: "synthetic-compose-client" },
      egress: { vault, port: 0, clientIds: { gmail: "synthetic-read-client" } },
    }
    await runGate(c)
    signedPin(
      runningGate().db,
      readManifest("gmail", "gmail.googleapis.com", "/gmail/v1/users/me", [
        "/gmail/v1/users/me/profile",
      ])
    )
    const client = createConnectClient({ socketPath: c.controlSocketPath })
    // One probe for each client, the compose client's through the gate's own write transport.
    expect((await client.connected("gmail")).connectors).toEqual([
      {
        name: "gmail",
        health: "healthy",
        consecutiveFailures: 0,
        requestsToday: 2,
        requestLimit: 5000,
      },
    ])
    // The compose client still works; a read client the token endpoint stops honouring fails the check.
    fakeGoogle(["synthetic-write-token"])
    await new FileVault({ path: vaultPath, devFlag: true }).delete({
      connector: "gmail",
      kind: "refresh_token",
      client: "read",
    })
    const [failed] = (await client.connected("gmail")).connectors
    expect(failed).toMatchObject({ name: "gmail", lastError: "auth_failed" })
  })
})

describe("runGate with Bridge", () => {
  const USER = "assistant@example.invalid"
  const BRIDGE_SECRET = "synthetic-bridge-secret-5d20"
  const message = rawMessage({
    messageId: "<one@example.invalid>",
    subject: "One",
    body: "lorem ipsum",
  })
  let fake: FakeBridge | undefined
  afterEach(async () => {
    await fake?.close()
    fake = undefined
  })

  function pinProton(): void {
    const operations = MAIL_OPS.filter((op) =>
      [
        "email.draft",
        "email.send",
        "email.reply",
        "email.forward",
        "email.trash",
      ].includes(op.intentKind ?? "")
    )
    signedPin(runningGate().db, {
      ...manifest(PROTON_CONNECTOR, operations),
      auth: { type: "password", scopes: ["write"] },
      egress: { hosts: [] },
    })
    reloadPolicy()
  }

  async function bridged(
    vaultEntry: string,
    devVault = true,
    oversize = false
  ): Promise<GateConfig> {
    fake = await startFakeBridge({
      username: USER,
      password: BRIDGE_SECRET,
      mailboxes: {
        INBOX: {
          uidValidity: 1700000001,
          uidNext: oversize ? 6 : 5,
          messages: [
            { uid: 4, raw: message, flags: [] },
            ...(oversize
              ? [
                  {
                    uid: 5,
                    raw: Buffer.alloc(MAX_MESSAGE_BYTES + 1, 0x61),
                    flags: [],
                  },
                ]
              : []),
          ],
        },
        Drafts: { uidValidity: 1700000002, uidNext: 1, messages: [] },
        Trash: { uidValidity: 1700000003, uidNext: 1, messages: [] },
      },
    })
    const vaultPath = join(dir, "vault", "dev.json")
    await new FileVault({ path: vaultPath, devFlag: true }).set(
      BRIDGE_PASSWORD_KEY,
      vaultEntry
    )
    return {
      ...config(),
      bridge: {
        config: {
          host: "127.0.0.1",
          imapPort: fake.imapPort,
          smtpPort: fake.smtpPort,
          tls: "none",
          username: USER,
          searchFolders: ["INBOX"],
        },
        vault: { kind: "file", path: vaultPath, devFlag: devVault },
      },
    }
  }

  it("serves the mail reads to core over the data-plane socket", async () => {
    const c = await bridged(BRIDGE_SECRET)
    const gate = await runGate(c)
    try {
      pinProton()
      const mail = createProtonMailClient({ socketPath: c.socketPath })
      expect((await mail.listFolders()).sort()).toEqual([
        "Drafts",
        "INBOX",
        "Trash",
      ])
      expect(await mail.folderState("INBOX")).toEqual({
        uidValidity: "1700000001",
        uidNext: 5,
      })
      const page = await mail.fetchRaw("INBOX", 1, 10)
      expect(page.messages.map((entry) => entry.uid)).toEqual([4])
      expect(page.skipped).toEqual([])
      expect(Buffer.from(page.messages[0]?.raw ?? []).equals(message)).toBe(
        true
      )
      expect(await mail.listFlags("INBOX", "2026-10-01")).toMatchObject({
        messages: [{ seen: false }],
        truncated: false,
      })
      await expect(mail.folderState("Nope")).rejects.toMatchObject({
        status: 404,
        code: "not_found",
      })
    } finally {
      await gate.close()
    }
  })

  it("lets a waiting reply go at start when someone answered in its thread meanwhile", async () => {
    const c = await bridged(BRIDGE_SECRET)
    const first = await runGate(c)
    pinProton()
    const proposed = await createIntentClient({
      socketPath: c.socketPath,
    }).propose({
      intent: sample("email.reply", {
        messageId: "<one@example.invalid>",
        messageSha256: createHash("sha256").update(message).digest("hex"),
      }),
      origin: "reactive",
    })
    await first.close()
    expect(proposed).toMatchObject({ state: "pending" })
    fake?.mailboxes.get("INBOX")?.messages.push({
      uid: 5,
      raw: rawMessage({
        messageId: "<answer@example.invalid>",
        inReplyTo: "<one@example.invalid>",
        subject: "Re",
        body: "lorem ipsum",
      }),
      flags: [],
      received: new Date(Date.now() + 5000).toISOString(),
    })
    const again = await runGate(c)
    try {
      await vi.waitFor(
        () =>
          expect(
            runningGate().db.prepare("SELECT state, reason FROM intents").all()
          ).toEqual([{ state: "rejected", reason: "lapsed_moved_on" }]),
        { timeout: 10_000 }
      )
    } finally {
      await again.close()
    }
  }, 30_000)

  it("closes a due Proton breaker only after the gate observes a successful Bridge read", async () => {
    const c = await bridged(BRIDGE_SECRET)
    const gate = await runGate(c)
    try {
      pinProton()
      runningGate()
        .db.prepare(
          `UPDATE connectors SET health = 'open', consecutive_failures = 3,
           next_attempt_at = ?, last_error = 'handshake_failed' WHERE name = ?`
        )
        .run(new Date(Date.now() - 1).toISOString(), PROTON_CONNECTOR)

      const mail = createProtonMailClient({ socketPath: c.socketPath })
      expect(await mail.listFolders()).toContain("INBOX")
      expect(
        runningGate()
          .db.prepare(
            "SELECT health, consecutive_failures, next_attempt_at FROM connectors WHERE name = ?"
          )
          .get(PROTON_CONNECTOR)
      ).toMatchObject({
        health: "healthy",
        consecutive_failures: 0,
        next_attempt_at: null,
      })
      expect(
        fake?.imapCommands.filter((command) => command.startsWith("LOGIN"))
      ).toHaveLength(1)
    } finally {
      await gate.close()
    }
  })

  it("reopens a failed Proton probe and does not retry before its next attempt", async () => {
    const c = await bridged(BRIDGE_SECRET)
    const gate = await runGate(c)
    try {
      pinProton()
      runningGate()
        .db.prepare(
          `UPDATE connectors SET health = 'open', consecutive_failures = 3,
           next_attempt_at = ?, last_error = 'handshake_failed' WHERE name = ?`
        )
        .run(new Date(Date.now() - 1).toISOString(), PROTON_CONNECTOR)
      await fake?.close()
      fake = undefined

      const mail = createProtonMailClient({ socketPath: c.socketPath })
      await expect(mail.listFolders()).rejects.toMatchObject({
        code: "handshake_failed",
      })
      const health = runningGate()
        .db.prepare(
          "SELECT health, consecutive_failures, last_error, next_attempt_at FROM connectors WHERE name = ?"
        )
        .get(PROTON_CONNECTOR)
      expect(health).toMatchObject({
        health: "open",
        consecutive_failures: 4,
        last_error: "handshake_failed",
      })
      expect(Date.parse(String(health?.["next_attempt_at"]))).toBeGreaterThan(
        Date.now()
      )
      await expect(mail.listFolders()).rejects.toMatchObject({
        status: 503,
        code: "unavailable",
      })
    } finally {
      await gate.close()
    }
  })

  it("isolates three real Bridge handshake failures and recovers on one due read", async () => {
    const c = await bridged(BRIDGE_SECRET)
    const gate = await runGate(c)
    try {
      pinProton()
      signedPin(runningGate().db, manifest("gmail", MAIL_OPS))
      const imapPort = fake?.imapPort
      const smtpPort = fake?.smtpPort
      if (imapPort === undefined || smtpPort === undefined)
        throw new Error("fake Bridge did not start")
      await fake?.close()
      fake = undefined

      const mail = createProtonMailClient({ socketPath: c.socketPath })
      for (const attempt of [1, 2, 3]) {
        await expect(mail.listFolders()).rejects.toMatchObject({
          code: "handshake_failed",
        })
        if (attempt < 3) {
          runningGate()
            .db.prepare(
              "UPDATE connectors SET next_attempt_at = ? WHERE name = ?"
            )
            .run(new Date(0).toISOString(), PROTON_CONNECTOR)
        }
      }
      expect(
        runningGate()
          .db.prepare(
            "SELECT health, consecutive_failures FROM connectors WHERE name = ?"
          )
          .get(PROTON_CONNECTOR)
      ).toMatchObject({ health: "open", consecutive_failures: 3 })
      expect(
        runningGate()
          .db.prepare(
            "SELECT health, consecutive_failures FROM connectors WHERE name = 'gmail'"
          )
          .get()
      ).toMatchObject({ health: "healthy", consecutive_failures: 0 })

      fake = await startFakeBridge({
        host: "127.0.0.1",
        imapPort,
        smtpPort,
        username: USER,
        password: BRIDGE_SECRET,
      })
      runningGate()
        .db.prepare("UPDATE connectors SET next_attempt_at = ? WHERE name = ?")
        .run(new Date(0).toISOString(), PROTON_CONNECTOR)
      expect(await mail.listFolders()).toContain("INBOX")
      expect(
        runningGate()
          .db.prepare(
            "SELECT health, consecutive_failures, next_attempt_at FROM connectors WHERE name = ?"
          )
          .get(PROTON_CONNECTOR)
      ).toMatchObject({
        health: "healthy",
        consecutive_failures: 0,
        next_attempt_at: null,
      })
    } finally {
      await gate.close()
    }
  })

  it("passes an oversized UID through the client without returning its bytes", async () => {
    const c = await bridged(BRIDGE_SECRET, true, true)
    const gate = await runGate(c)
    try {
      pinProton()
      const mail = createProtonMailClient({ socketPath: c.socketPath })
      const page = await mail.fetchRaw("INBOX", 1, 10)
      expect(page.messages.map((entry) => entry.uid)).toEqual([4])
      expect(page.skipped).toEqual([5])
    } finally {
      await gate.close()
    }
  })

  it("executes an auto-tier draft through the running gate", async () => {
    const c = await bridged(BRIDGE_SECRET)
    const gate = await runGate(c)
    try {
      pinProton()
      const client = createIntentClient({ socketPath: c.socketPath })
      const proposal = await client.propose({
        intent: sample("email.draft", {
          to: ["guest@example.invalid"],
          subject: "Agenda",
          body: "Synthetic agenda",
        }),
        origin: "reactive",
      })
      expect(proposal).toMatchObject({ tier: "auto", state: "executed" })
      expect(fake?.mailboxes.get("Drafts")?.messages).toHaveLength(1)
      expect(fake?.sent).toEqual([])
      expect(await client.history(proposal.id)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ actor: "executor", to: "executed" }),
        ])
      )
    } finally {
      await gate.close()
    }
  })

  it.each([
    ["", null],
    // The Mac was offline: the breaker opened, and the next read is due but has not been made.
    [" right after the connector was unreachable", "open"],
  ])(
    "sends a signed approval through the running gate and records execute%s",
    async (_when, breaker) => {
      const c = await bridged(BRIDGE_SECRET)
      c.phone = {
        host: "127.0.0.1",
        port: 0,
        basePath: "",
        allowedHosts: [],
      }
      const gate = await runGate(c)
      try {
        pinProton()
        const phone = gate.phone
        if (phone === undefined) throw new Error("phone listener did not start")
        const host = `127.0.0.1:${String(phone.port)}`
        const headers = { host, "content-type": "application/json" }
        const auth = testAuthenticator()
        runningGate()
          .db.prepare(
            "INSERT INTO credentials (credential_id, public_key, sign_count, created_at) VALUES (?, ?, 0, ?)"
          )
          .run(auth.credentialId, auth.publicKey, new Date().toISOString())
        const loginOptions = await send(
          phone.port,
          "POST",
          "/auth/login/options",
          headers
        )
        const challenge =
          typeof loginOptions.body === "object" &&
          loginOptions.body !== null &&
          "challenge" in loginOptions.body
            ? String(loginOptions.body.challenge)
            : ""
        const login = await send(phone.port, "POST", "/auth/login", headers, {
          assertion: assertion(auth, challenge),
        })
        expect(login.status).toBe(200)
        const cookie = login.headers["set-cookie"]?.[0]?.split(";")[0] ?? ""
        const client = createIntentClient({ socketPath: c.socketPath })
        const proposal = await client.propose({
          intent: sample("email.send", {
            to: ["guest@example.invalid"],
            subject: "Agenda",
            body: "Synthetic agenda",
          }),
          origin: "reactive",
        })
        expect(proposal).toMatchObject({ tier: "approval", state: "pending" })
        if (breaker !== null)
          runningGate()
            .db.prepare(
              "UPDATE connectors SET health = ?, consecutive_failures = 3, last_error = 'unavailable', next_attempt_at = ? WHERE name = ?"
            )
            .run(
              breaker,
              new Date(Date.now() - 1_000).toISOString(),
              PROTON_CONNECTOR
            )
        const prepared = await send(
          phone.port,
          "POST",
          `/approvals/${proposal.id}/nonce`,
          { ...headers, cookie }
        )
        const checked = validateGatePrepareApproval(prepared.body)
        if (!checked.ok) throw new Error(checked.errors.join("; "))
        const decision = await send(
          phone.port,
          "POST",
          `/approvals/${proposal.id}/decision`,
          { ...headers, cookie },
          {
            intentId: proposal.id,
            decision: "approved",
            nonce: checked.value.nonce,
            assertion: assertion(
              auth,
              deviceChallenge(
                checked.value.payloadHash,
                proposal.id,
                checked.value.nonce
              )
            ),
          }
        )
        expect(decision.status).toBe(200)
        expect(fake?.sent).toEqual([
          expect.objectContaining({
            from: USER,
            to: ["guest@example.invalid"],
          }),
        ])
        expect(await client.status(proposal.id)).toMatchObject({
          state: "executed",
        })
        expect(
          runningGate()
            .db.prepare(
              "SELECT action FROM audit_log WHERE target=? ORDER BY seq"
            )
            .all(proposal.id)
            .map((row) => row["action"])
        ).toContain("execute")
      } finally {
        await gate.close()
      }
    }
  )

  it("records a failed Proton write when Bridge is not configured", async () => {
    const c = config()
    const gate = await runGate(c)
    try {
      pinProton()
      const client = createIntentClient({ socketPath: c.socketPath })
      const proposal = await client.propose({
        intent: sample("email.draft"),
        origin: "reactive",
      })
      expect(proposal).toMatchObject({ tier: "auto", state: "failed" })
      expect(await client.status(proposal.id)).toMatchObject({
        state: "failed",
      })
      expect(
        runningGate()
          .db.prepare(
            "SELECT action FROM audit_log WHERE target=? ORDER BY seq"
          )
          .all(proposal.id)
          .map((row) => row["action"])
      ).toContain("execute.failed.upstream_error")
    } finally {
      await gate.close()
    }
  })

  it("raises auth_failed to core and keeps the password out of the log and audit", async () => {
    const wrong = "synthetic-wrong-secret-77b1"
    const c = await bridged(wrong)
    const gate = await runGate(c)
    let caught: unknown
    try {
      pinProton()
      const mail = createProtonMailClient({ socketPath: c.socketPath })
      caught = await mail.listFolders().catch((error: unknown) => error)
      expect(caught).toBeInstanceOf(GateRequestError)
      expect(caught).toMatchObject({ status: 502, code: "auth_failed" })
      await expect(mail.listFolders()).rejects.toMatchObject({
        status: 503,
        code: "unavailable",
      })
      expect(
        fake?.imapCommands.filter((command) => command.startsWith("LOGIN"))
      ).toHaveLength(1)
      expect(
        runningGate()
          .db.prepare("SELECT enabled FROM connectors WHERE name = ?")
          .get(PROTON_CONNECTOR)?.["enabled"]
      ).toBe(0)
      expect(loggedText(runningGate().db)).not.toContain(wrong)
    } finally {
      await gate.close()
    }
    const logged = readFileSync(join(c.dataDir, GATE_LOG_FILE), "utf8")
    expect(logged).toContain('"mail":"bridge"')
    expect(logged).not.toContain(wrong)
    expect(JSON.stringify(caught)).not.toContain(wrong)
    expect(caught instanceof Error ? caught.message : "").not.toContain(wrong)
  })

  it("does not start when the development vault flag is off", async () => {
    const c = await bridged(BRIDGE_SECRET, false)
    await expect(runGate(c)).rejects.toThrow(
      "FileVault is for development only"
    )
    expect(() => runningGate()).toThrow("the gate is not started")
  })

  function pinCalendar(): void {
    signedPin(runningGate().db, {
      ...manifest(PROTON_CALENDAR_CONNECTOR, CALENDAR_OPS),
      auth: { type: "password", scopes: ["write"] },
      egress: { hosts: [] },
    })
    reloadPolicy()
  }

  function writeOwnerConfig(
    dataDir: string,
    ownerAddresses: readonly string[] = [OWNER]
  ): void {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 })
    const path = join(dataDir, OWNER_CONFIG_FILE)
    writeFileSync(
      path,
      JSON.stringify({
        version: 1,
        ownerAddresses,
        allowedRoots: [],
      }),
      { mode: 0o600 }
    )
    chmodSync(path, 0o600)
  }

  it("runGate wires calendar record: owner-only calendar.delete is auto and guest is approval through gate API", async () => {
    const c = await bridged(BRIDGE_SECRET)
    writeOwnerConfig(c.dataDir, [OWNER])
    const tracker = createMemoryCalendarTracker()
    tracker.set("evt-owner", {
      sequence: 0,
      lastMethod: "REQUEST",
      event: {
        title: "Solo Sync",
        entity: "Astrea Labs LLC",
        guests: [],
      },
    })
    tracker.set("evt-guest", {
      sequence: 0,
      lastMethod: "REQUEST",
      event: {
        title: "Guest Meeting",
        entity: "Astrea Labs LLC",
        guests: ["guest@example.invalid"],
      },
    })
    c.calendarTracker = tracker
    c.calendarOwnerAddress = OWNER
    const gate = await runGate(c)
    try {
      pinCalendar()
      const client = createIntentClient({ socketPath: c.socketPath })

      const ownerProposal = await client.propose({
        intent: sample("calendar.delete", { eventUid: "evt-owner" }),
        origin: "reactive",
      })
      expect(ownerProposal.tier).toBe("auto")
      expect(ownerProposal.state).toBe("executed")

      const guestProposal = await client.propose({
        intent: sample("calendar.delete", { eventUid: "evt-guest" }),
        origin: "reactive",
      })
      expect(guestProposal.tier).toBe("approval")
      expect(guestProposal.state).toBe("pending")
    } finally {
      await gate.close()
    }
  })

  it("registers no calendar writer without an owner address, so a calendar write is refused before anyone is asked to sign it (#946, #1409)", async () => {
    const c = await bridged(BRIDGE_SECRET)
    writeOwnerConfig(c.dataDir, [OWNER])
    const tracker = createMemoryCalendarTracker()
    tracker.set("evt-owner", {
      sequence: 0,
      lastMethod: "REQUEST",
      event: { title: "Solo Sync", entity: "Astrea Labs LLC", guests: [] },
    })
    c.calendarTracker = tracker
    const gate = await runGate(c)
    try {
      pinCalendar()
      const client = createIntentClient({ socketPath: c.socketPath })

      const proposal = await client.propose({
        intent: sample("calendar.delete", { eventUid: "evt-owner" }),
        origin: "reactive",
      })

      expect(proposal).toMatchObject({
        tier: "forbidden",
        state: "rejected",
        reason: "no_writer",
      })
      expect(fake?.sent).toHaveLength(0)
    } finally {
      await gate.close()
    }
  })

  it("shows a read failure of the calendar record gives approval through gate API", async () => {
    const c = await bridged(BRIDGE_SECRET)
    writeOwnerConfig(c.dataDir, [OWNER])
    c.calendarTracker = {
      get: () => {
        throw new Error("ledger storage failure")
      },
      set: () => {},
      has: () => false,
    }
    c.calendarOwnerAddress = OWNER
    const gate = await runGate(c)
    try {
      pinCalendar()
      const client = createIntentClient({ socketPath: c.socketPath })

      const proposal = await client.propose({
        intent: sample("calendar.delete", { eventUid: "evt-owner" }),
        origin: "reactive",
      })
      expect(proposal.tier).toBe("approval")
      expect(proposal.state).toBe("pending")
    } finally {
      await gate.close()
    }
  })

  it("shows an unknown event in the calendar record gives approval through gate API", async () => {
    const c = await bridged(BRIDGE_SECRET)
    writeOwnerConfig(c.dataDir, [OWNER])
    c.calendarTracker = createMemoryCalendarTracker()
    c.calendarOwnerAddress = OWNER
    const gate = await runGate(c)
    try {
      pinCalendar()
      const client = createIntentClient({ socketPath: c.socketPath })

      const proposal = await client.propose({
        intent: sample("calendar.delete", { eventUid: "evt-unknown" }),
        origin: "reactive",
      })
      expect(proposal.tier).toBe("approval")
      expect(proposal.state).toBe("pending")
    } finally {
      await gate.close()
    }
  })
})

describe("production profile audit wiring", () => {
  const entry = {
    action: "entity.create",
    subjectHash: "ab".repeat(32),
    beforeHash: null,
    afterHash: "cd".repeat(32),
  } as const

  it("uses the configured vault and refuses writes after key loss", async () => {
    const c = config()
    c.profileAudit = {
      vault: { kind: "keychain", path: "/synthetic/gate.keychain-db" },
      epoch: "runtime",
    }
    const vault = new InMemoryVault()
    const factory = vi.fn(() => vault)
    const gate = await startGate(c, undefined, factory)
    try {
      const audit = createAuditClient({ socketPath: c.socketPath })
      await audit.record(entry)
      expect(factory).toHaveBeenCalledWith(c.profileAudit.vault)
      const row = runningGate()
        .db.prepare(
          "SELECT target FROM audit_log WHERE action='audit.profile.entity.create'"
        )
        .get()
      expect(row?.["target"]).toMatch(
        /^hmac:v1:runtime:[a-f0-9]{64}:[a-f0-9]{64}$/
      )
      const ref = {
        connector: "eido-profile-audit:runtime",
        kind: "api_key",
        client: "none",
      } as const
      const secret = await vault.get(ref)
      if (secret === undefined) throw new Error("missing key")
      await vault.delete(ref)
      await expect(audit.record(entry)).rejects.toMatchObject({ status: 503 })
      const logs = readFileSync(join(c.dataDir, GATE_LOG_FILE), "utf8")
      for (const value of [secret, entry.subjectHash, entry.afterHash])
        expect(logs).not.toContain(value)
    } finally {
      await gate.close()
    }
  })

  it("keeps other gate routes available when key initialization fails", async () => {
    const c = config()
    c.profileAudit = {
      vault: { kind: "keychain", path: "/synthetic/gate.keychain-db" },
      epoch: "runtime",
    }
    const vault = new InMemoryVault()
    vi.spyOn(vault, "get").mockRejectedValue(
      new Error("synthetic-secret-error")
    )
    const gate = await startGate(c, undefined, () => vault)
    try {
      await expect(
        createAuditClient({ socketPath: c.socketPath }).record(entry)
      ).rejects.toMatchObject({ status: 503 })
      await expect(
        createIntentClient({ socketPath: c.socketPath }).listPending()
      ).resolves.toEqual([])
      const logs = readFileSync(join(c.dataDir, GATE_LOG_FILE), "utf8")
      expect(logs).toContain("profile_audit_unavailable")
      expect(logs).not.toContain("synthetic-secret-error")
    } finally {
      await gate.close()
    }
  })
})

describe.skipIf(process.platform === "win32")(
  "runGate with the session bridge",
  () => {
    it("asks Things for one list at a time, whoever wants one", async () => {
      const { dir: bridgeDir, remove } = socketDir()
      const bridge = await startFakeSessionBridge(
        () => ({ hang: true }),
        join(bridgeDir, "bridge.sock")
      )
      const c: GateConfig = {
        ...config(),
        sessionBridge: {
          socketPath: bridge.socketPath,
          ownerUid: TEST_OWNER_UID,
        },
      }
      const gate = await runGate(c)
      try {
        signedPin(runningGate().db, {
          ...manifest("things", THINGS_OPS),
          egress: { hosts: [] },
        })
        const things = createThingsClient({ socketPath: c.socketPath })
        const reads = [
          things.listTodos("Today"),
          things.listTodos("Today"),
          things.listTodos("Inbox"),
        ].map((read) => read.catch(() => undefined))
        await vi.waitFor(() => expect(bridge.connections()).toBeGreaterThan(0))
        // Long enough for the other two to arrive, were they not kept waiting.
        await new Promise((resolve) => setTimeout(resolve, 200))
        expect(bridge.requests).toEqual([
          expect.objectContaining({ script: "list-todos", argv: ["Today"] }),
        ])
        await bridge.close()
        await Promise.all(reads)
      } finally {
        await gate.close()
        remove()
      }
    })
  }
)
