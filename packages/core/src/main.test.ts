import { generateKeyPairSync } from "node:crypto"
import {
  OWNER_COOKIE,
  ownerFetch,
  serveSignedIn,
} from "./api/session.test-support"
import type { AppleCalendarSelection } from "./connectors/apple-calendar/config"
import { execFile } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs"
import {
  createServer as createHttpServer,
  request as httpRequest,
} from "node:http"
import type { Server, ServerResponse } from "node:http"
import { EventEmitter } from "node:events"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { GateUnavailableError } from "@eido/gate"
import type { ThingsClient } from "@eido/gate"
import type { ConnectorHealthReader } from "./connectors/health-aware-sync"
import type { GateThingsTodoItem, LogFields } from "@eido/schemas"
import { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, it, test, vi } from "vitest"
import type { CoreApi } from "./api/index"
import { markSentComplete } from "./connectors/mail/sent"
import { ingestBatch } from "./index/ingest"
import { startStubModelServer } from "./inference/stub-server"
import { openIndex } from "./index/schema"
import { openDataDb } from "./ledger/db"
import { listObligations } from "./ledger/store"
import { createProfileStore } from "./profile/store"
import { createGmailClient } from "./connectors/gmail/client"
import { createDriveClient, DriveError } from "./connectors/drive/client"
import { createSyncStatusBoard } from "./connectors/sync-status"
import { fakeDrive } from "./connectors/drive/fake-drive.test-support"
import {
  MemorySource,
  plainMessage,
} from "./connectors/proton/memory-source.test-support"
import {
  createFakeGmail,
  rfc822,
} from "./connectors/gmail/fake-gmail.test-support"
import { search } from "./index/index"
import type { IndexedDocument } from "./index/ingest"
import { createParser } from "./parsers/index"
import { scheduleIngestedDigests } from "./digest/ingest"
import {
  jsonReply,
  markLookedThrough,
} from "./extraction/extraction.test-support"
import { DEFAULT_BACKFILL_CONFIG } from "./extraction/index"
import { DEFAULT_BRIEF_CONFIG, generateBrief } from "./brief/index"
import { WORD_SEARCH } from "./extraction/word-search"
import { HOLD_MS, ROUTINE_TICK_MS } from "./routines/schedule"
import {
  DAILY,
  NEW_YORK,
  TODO,
  fakeRoutineGate,
  inForce,
  routine,
} from "./routines/routines.test-support"
import type { FakeRoutineGate } from "./routines/routines.test-support"
import { startFakeBroker } from "./parsers/fake-broker.test-support"
import { textPdf } from "./parsers/fixtures.test-support"
import {
  DATA_DB_FILE,
  DATA_PLANE_LOG_FILE,
  SCRUBBED_FLAG,
  appleCalendarLabel,
  coreApiConfig,
  createAppleCalendarSyncRuntime,
  createDriveSyncRuntime,
  createGmailSyncRuntime,
  createProtonSyncRuntime,
  createThingsSyncRuntime,
  dataPlaneConfig,
  dataPlaneEnv,
  dataPlaneParser,
  forwardTo,
  holdUntilStopped,
  launchPlan,
  outsideAllowlist,
  runDataPlane,
  startConversationDigestTimer,
  CONVERSATION_DIGEST_SWEEP_INTERVAL_MS,
  DEFAULT_CORE_PORT,
  DRIVE_TICK_INTERVAL_MS,
  THINGS_FRESH_MS,
  THINGS_TICK_INTERVAL_MS,
  TRIAGE_TICK_INTERVAL_MS,
  FIRST_ENTITY_RETRY_INTERVAL_MS,
  derivedRepliesConfig,
} from "./main"
import type { DataPlaneConfig } from "./main"

/**
 * Closes a stub gate without waiting out keep-alive: the data plane's assistant work poll is
 * aborted at close, and on Node 24 the aborted connection holds `close` for the 5 s timeout.
 */
/** A time that stays inside the reply recency limit whenever the test runs. */
const daysAgo = (days: number): string =>
  new Date(Date.now() - days * 86_400_000).toISOString()

async function closeStubGate(gate: Server): Promise<void> {
  const closed = new Promise<void>((resolve) => gate.close(() => resolve()))
  gate.closeAllConnections()
  await closed
}

function field(value: unknown, name: string): unknown {
  return typeof value === "object" && value !== null && name in value
    ? Object.getOwnPropertyDescriptor(value, name)?.value
    : undefined
}

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "eido-core-main-"))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

/** Every connector the gate has pinned and reports healthy: an absent record means unpinned and is skipped. */
/** The local router's reply for an invoice question: a search route carrying its plan (#1286). */
const ROUTE_INVOICE_SEARCH = JSON.stringify({
  route: "search",
  terms: ["invoice"],
  wants: "find",
})

const ALL_PINNED = [
  "gmail",
  "proton-mail",
  "things",
  "drive",
  "apple-eventkit",
].map((name) => ({
  name,
  health: "healthy" as const,
  consecutiveFailures: 0,
}))

describe("the data plane's environment", () => {
  const parent = {
    EIDO_DATA_DIR: "/d",
    EIDO_GATE_SOCKET: "/d/gate.sock",
    EIDO_LLAMA_HOST: "127.0.0.1",
    EIDO_LLAMA_PORT: "",
    EIDO_GMAIL_PROXY_URL: "http://127.0.0.1:7801",
    EIDO_REPLIES_CONFIG: '{"me":["owner@example.com"]}',
    EIDO_PROTON_USERNAME: "assistant@example.com",
    EIDO_BRIDGE_PASSWORD: "synthetic",
    GMAIL_REFRESH_TOKEN: "synthetic",
    __CF_USER_TEXT_ENCODING: "0x0:0:0",
    HOME: "/home/someone",
  }

  it("keeps only the allowlisted, non-empty variables", () => {
    expect(dataPlaneEnv(parent)).toEqual({
      EIDO_DATA_DIR: "/d",
      EIDO_GATE_SOCKET: "/d/gate.sock",
      EIDO_LLAMA_HOST: "127.0.0.1",
      EIDO_GMAIL_PROXY_URL: "http://127.0.0.1:7801",
      EIDO_REPLIES_CONFIG: '{"me":["owner@example.com"]}',
      EIDO_PROTON_USERNAME: "assistant@example.com",
    })
  })

  it("keeps EIDO_PARSER_SOCKET, so the re-run process still knows its broker", () => {
    const env = { ...parent, EIDO_PARSER_SOCKET: "/run/eido/parser.sock" }
    expect(dataPlaneEnv(env)["EIDO_PARSER_SOCKET"]).toBe(
      "/run/eido/parser.sock"
    )
    expect(outsideAllowlist(env)).not.toContain("EIDO_PARSER_SOCKET")
  })

  it("names the variables outside the allowlist, ignoring what the OS adds", () => {
    expect(outsideAllowlist(parent)).toEqual([
      "EIDO_BRIDGE_PASSWORD",
      "GMAIL_REFRESH_TOKEN",
      "HOME",
    ])
  })
})

describe("DEFAULT_CORE_PORT", () => {
  it("is 8789, not 8787 which another app on the host uses", () => {
    expect(DEFAULT_CORE_PORT).toBe(8789)
  })
})

describe("dataPlaneConfig", () => {
  it("turns SimpleFIN sync on with a loopback proxy URL, passing its settings through", () => {
    const base = { EIDO_DATA_DIR: "/d", EIDO_GATE_SOCKET: "/s/gate.sock" }
    expect(dataPlaneConfig(base).simplefin).toBeUndefined()
    const env = {
      ...base,
      EIDO_SIMPLEFIN_PROXY_URL: "http://127.0.0.1:7801",
      EIDO_SIMPLEFIN_MAX_RANGE_DAYS: "30",
      EIDO_SIMPLEFIN_SYNC_TIME: "06:30",
    }
    expect(dataPlaneConfig(env).simplefin).toEqual({
      proxyUrl: "http://127.0.0.1:7801",
      config: { maxDateRangeDays: 30 },
      syncTime: { hour: 6, minute: 30 },
    })
    expect(outsideAllowlist(env)).toEqual([])
  })

  it("turns Drive sync on with a loopback proxy URL and rejects any other address", () => {
    const base = { EIDO_DATA_DIR: "/d", EIDO_GATE_SOCKET: "/s/gate.sock" }
    expect(dataPlaneConfig(base).drive).toBeUndefined()
    const env = { ...base, EIDO_DRIVE_PROXY_URL: "http://127.0.0.1:7802" }
    expect(dataPlaneConfig(env).drive).toEqual({
      checkEveryMs: 24 * 60 * 60_000,
      proxyUrl: "http://127.0.0.1:7802",
    })
    expect(outsideAllowlist(env)).toEqual([])
    expect(dataPlaneEnv(env)["EIDO_DRIVE_PROXY_URL"]).toBe(
      "http://127.0.0.1:7802"
    )
    expect(() =>
      dataPlaneConfig({
        ...base,
        EIDO_DRIVE_PROXY_URL: "https://www.googleapis.com",
      })
    ).toThrow("EIDO_DRIVE_PROXY_URL must be a loopback HTTP URL")
    expect(
      dataPlaneConfig({ ...env, EIDO_DRIVE_CHECK_HOURS: "6" }).drive
        ?.checkEveryMs
    ).toBe(6 * 60 * 60_000)
    expect(() =>
      dataPlaneConfig({ ...env, EIDO_DRIVE_CHECK_HOURS: "0" })
    ).toThrow("EIDO_DRIVE_CHECK_HOURS must be a positive integer")
  })

  it("opts in to local file indexing with a scrubbed nonsecret flag", () => {
    const base = { EIDO_DATA_DIR: "/d", EIDO_GATE_SOCKET: "/s/gate.sock" }
    expect(dataPlaneConfig({ ...base, EIDO_FILES_SYNC: "1" }).filesSync).toBe(
      true
    )
    expect(
      dataPlaneConfig({ ...base, EIDO_FILES_SYNC: "0" }).filesSync
    ).toBeUndefined()
    expect(
      dataPlaneEnv({ ...base, EIDO_FILES_SYNC: "1" })["EIDO_FILES_SYNC"]
    ).toBe("1")
    expect(() => dataPlaneConfig({ ...base, EIDO_FILES_SYNC: "yes" })).toThrow(
      "EIDO_FILES_SYNC must be 0 or 1"
    )
  })

  it("turns Apple calendar sync on only when EIDO_APPLE_CALENDARS names calendars", () => {
    const base = { EIDO_DATA_DIR: "/d", EIDO_GATE_SOCKET: "/s/gate.sock" }
    expect(dataPlaneConfig(base).appleCalendars).toBeUndefined()
    const env = { ...base, EIDO_APPLE_CALENDARS: "cal-a,cal-b" }
    expect(dataPlaneConfig(env).appleCalendars).toEqual({
      kind: "ids",
      ids: ["cal-a", "cal-b"],
    })
    expect(outsideAllowlist(env)).toEqual([])
    expect(dataPlaneEnv(env)["EIDO_APPLE_CALENDARS"]).toBe("cal-a,cal-b")
    expect(() =>
      dataPlaneConfig({ ...base, EIDO_APPLE_CALENDARS: "cal-a,," })
    ).toThrow("EIDO_APPLE_CALENDARS must be")
  })

  it("puts eido-data.db and the log in the data dir", () => {
    expect(
      dataPlaneConfig({ EIDO_DATA_DIR: "/d", EIDO_GATE_SOCKET: "/s/gate.sock" })
    ).toEqual({
      dataDir: "/d",
      dbPath: join("/d", "eido-data.db"),
      logPath: join("/d", "data-plane.log"),
      gateSocket: "/s/gate.sock",
      api: {
        host: "127.0.0.1",
        port: 8789,
        basePath: "",
        allowedHosts: [],
        conversationDigestIdleTtlMinutes: 60,
        digest: { sectionTokens: 2000 },
        triage: {},
        extractionBackfill: DEFAULT_BACKFILL_CONFIG,
      },
      thingsSyncMs: 10 * 60_000,
    })
  })

  it("names every missing or empty variable", () => {
    expect(() => dataPlaneConfig({ EIDO_GATE_SOCKET: "" })).toThrow(
      "the data plane needs EIDO_DATA_DIR, EIDO_GATE_SOCKET"
    )
  })
})

describe("conversation digest timer", () => {
  it("runs the sweep on its interval and stops when closed", async () => {
    vi.useFakeTimers()
    const sweep = vi.fn(() => Promise.resolve())
    try {
      const stop = startConversationDigestTimer(sweep)
      await vi.advanceTimersByTimeAsync(CONVERSATION_DIGEST_SWEEP_INTERVAL_MS)
      expect(sweep).toHaveBeenCalledTimes(1)
      stop()
      await vi.advanceTimersByTimeAsync(CONVERSATION_DIGEST_SWEEP_INTERVAL_MS)
      expect(sweep).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe("coreApiConfig", () => {
  test("reads the role public key, and refuses one that is not Ed25519", () => {
    const { publicKey } = generateKeyPairSync("ed25519")
    const der = publicKey.export({ format: "der", type: "spki" })
    const config = coreApiConfig({
      EIDO_CORE_ROLE_PUBLIC_KEY: der.toString("base64"),
    })
    expect(config.rolePublicKey?.asymmetricKeyType).toBe("ed25519")
    const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 })
    expect(() =>
      coreApiConfig({
        EIDO_CORE_ROLE_PUBLIC_KEY: rsa.publicKey
          .export({ format: "der", type: "spki" })
          .toString("base64"),
      })
    ).toThrow("Ed25519")
    expect(coreApiConfig({}).rolePublicKey).toBeUndefined()
  })

  test("reads the bind address, port, base path and extra hosts", () => {
    expect(
      coreApiConfig({
        EIDO_CORE_HOST: "::1",
        EIDO_CORE_PORT: "0",
        EIDO_CORE_BASE_PATH: "/api/core",
        EIDO_CORE_ALLOWED_HOSTS: " eido.example.invalid , ,127.0.0.1:9000",
      })
    ).toEqual({
      host: "::1",
      port: 0,
      basePath: "/api/core",
      allowedHosts: ["eido.example.invalid", "127.0.0.1:9000"],
      conversationDigestIdleTtlMinutes: 60,
      digest: { sectionTokens: 2000 },
      triage: {},
      extractionBackfill: DEFAULT_BACKFILL_CONFIG,
    })
  })

  test("builds a local model URL from the allowlisted llama host and port", () => {
    expect(
      coreApiConfig({ EIDO_LLAMA_HOST: "::1", EIDO_LLAMA_PORT: "8080" })
    ).toMatchObject({ modelBaseUrl: "http://[::1]:8080" })
  })

  test("reads the pinned model's chat template kwargs as a JSON object", () => {
    expect(
      coreApiConfig({
        EIDO_LLAMA_CHAT_TEMPLATE_KWARGS: '{"enable_thinking": false}',
      }).chatTemplateKwargs
    ).toEqual({ enable_thinking: false })
  })

  test("leaves chat template kwargs out when unset or empty", () => {
    expect(coreApiConfig({})).not.toHaveProperty("chatTemplateKwargs")
    expect(
      coreApiConfig({ EIDO_LLAMA_CHAT_TEMPLATE_KWARGS: "" })
    ).not.toHaveProperty("chatTemplateKwargs")
  })

  test.each(["not json", "[1]", '"x"', "null", "3"])(
    "stops startup when the chat template kwargs are %s, not a JSON object",
    (value) => {
      expect(() =>
        coreApiConfig({ EIDO_LLAMA_CHAT_TEMPLATE_KWARGS: value })
      ).toThrow("EIDO_LLAMA_CHAT_TEMPLATE_KWARGS must be a JSON object")
    }
  )

  test("accepts only a loopback Gmail egress proxy URL", () => {
    expect(
      coreApiConfig({ EIDO_GMAIL_PROXY_URL: "http://127.0.0.1:7801/" })
        .gmailProxyUrl
    ).toBe("http://127.0.0.1:7801")
    expect(() =>
      coreApiConfig({ EIDO_GMAIL_PROXY_URL: "https://proxy.example.com" })
    ).toThrow("EIDO_GMAIL_PROXY_URL must be a loopback HTTP URL")
  })

  test("reads the Proton account address, and leaves Proton sync off without one", () => {
    expect(
      coreApiConfig({ EIDO_PROTON_USERNAME: "assistant@example.com" })
        .protonUsername
    ).toBe("assistant@example.com")
    expect(coreApiConfig({}).protonUsername).toBeUndefined()
    expect(coreApiConfig({ EIDO_PROTON_USERNAME: "" }).protonUsername).toBe(
      undefined
    )
    expect(() => coreApiConfig({ EIDO_PROTON_USERNAME: "assistant" })).toThrow(
      "EIDO_PROTON_USERNAME must be an address"
    )
  })

  test("reads a positive conversation digest TTL, defaulting to 60 minutes", () => {
    expect(
      coreApiConfig({
        EIDO_CONVERSATION_DIGEST_IDLE_TTL_MINUTES: "25",
      }).conversationDigestIdleTtlMinutes
    ).toBe(25)
    expect(() =>
      coreApiConfig({ EIDO_CONVERSATION_DIGEST_IDLE_TTL_MINUTES: "0" })
    ).toThrow(
      "EIDO_CONVERSATION_DIGEST_IDLE_TTL_MINUTES must be a positive integer"
    )
  })

  test("reads the positive digest section token budget", () => {
    expect(
      coreApiConfig({ EIDO_DIGEST_SECTION_TOKENS: "1800" }).digest.sectionTokens
    ).toBe(1800)
    expect(() => coreApiConfig({ EIDO_DIGEST_SECTION_TOKENS: "0" })).toThrow(
      "EIDO_DIGEST_SECTION_TOKENS must be a positive integer"
    )
  })

  test("enables reply tracking only with configured owner addresses and supplies starting delays", () => {
    expect(
      coreApiConfig({
        EIDO_REPLIES_CONFIG: JSON.stringify({ me: ["owner@example.com"] }),
      }).replies
    ).toEqual({
      me: ["owner@example.com"],
      repliesOwed: { afterDays: 2 },
      waitingOn: { afterDays: 5 },
      excludeSenders: [],
    })
    expect(() =>
      coreApiConfig({
        EIDO_REPLIES_CONFIG: JSON.stringify({
          me: ["owner@example.com"],
          excludeSenders: ["["],
        }),
      })
    ).toThrow("invalid regular expression")
  })

  test("reads the triage budget overrides and refuses malformed ones", () => {
    expect(coreApiConfig({}).triage).toEqual({})
    expect(
      coreApiConfig({
        EIDO_TRIAGE_CONFIG: '{"perDay":3,"ledgerOnlyBelow":0.4}',
      }).triage
    ).toEqual({ perDay: 3, ledgerOnlyBelow: 0.4 })
    expect(() =>
      coreApiConfig({ EIDO_TRIAGE_CONFIG: '{"perDay":-1}' })
    ).toThrow("EIDO_TRIAGE_CONFIG")
  })

  test("leaves the extraction backfill off unless the owner turns it on, and refuses malformed settings", () => {
    expect(coreApiConfig({}).extractionBackfill).toEqual({
      enabled: false,
      perTick: 5,
      maxAgeDays: 30,
    })
    expect(
      coreApiConfig({
        EIDO_EXTRACTION_BACKFILL_CONFIG:
          '{"enabled":true,"perTick":8,"maxAgeDays":90}',
      }).extractionBackfill
    ).toEqual({ enabled: true, perTick: 8, maxAgeDays: 90 })
    expect(
      coreApiConfig({ EIDO_EXTRACTION_BACKFILL_CONFIG: "" }).extractionBackfill
    ).toEqual(DEFAULT_BACKFILL_CONFIG)
    expect(() =>
      coreApiConfig({ EIDO_EXTRACTION_BACKFILL_CONFIG: '{"perTick":0}' })
    ).toThrow("EIDO_EXTRACTION_BACKFILL_CONFIG")
  })

  test("requires a paired loopback model host and valid port", () => {
    expect(() => coreApiConfig({ EIDO_LLAMA_HOST: "127.0.0.1" })).toThrow(
      "EIDO_LLAMA_HOST and EIDO_LLAMA_PORT must be configured together"
    )
    expect(() =>
      coreApiConfig({
        EIDO_LLAMA_HOST: "192.168.1.20",
        EIDO_LLAMA_PORT: "8080",
      })
    ).toThrow("inference is local")
    expect(() =>
      coreApiConfig({ EIDO_LLAMA_HOST: "127.0.0.1", EIDO_LLAMA_PORT: "0" })
    ).toThrow("EIDO_LLAMA_PORT must be between 1 and 65535")
  })

  test("puts the small model on the main one's host, at its own port", () => {
    const llama = { EIDO_LLAMA_HOST: "::1", EIDO_LLAMA_PORT: "8080" }
    expect(
      coreApiConfig({ ...llama, EIDO_LLAMA_SMALL_PORT: "8081" })
    ).toMatchObject({
      modelBaseUrl: "http://[::1]:8080",
      smallModelBaseUrl: "http://[::1]:8081",
    })
    expect(
      coreApiConfig({ ...llama, EIDO_LLAMA_SMALL_PORT: "" })
    ).not.toHaveProperty("smallModelBaseUrl")
  })

  test.each([
    ["0", "EIDO_LLAMA_SMALL_PORT must be between 1 and 65535"],
    ["65536", "EIDO_LLAMA_SMALL_PORT must be a port number"],
    ["80a", "EIDO_LLAMA_SMALL_PORT must be a port number"],
    ["8080", "EIDO_LLAMA_SMALL_PORT must differ from EIDO_LLAMA_PORT"],
    ["08080", "EIDO_LLAMA_SMALL_PORT must differ from EIDO_LLAMA_PORT"],
  ])("refuses the small model port %j", (port, message) => {
    expect(() =>
      coreApiConfig({
        EIDO_LLAMA_HOST: "127.0.0.1",
        EIDO_LLAMA_PORT: "8080",
        EIDO_LLAMA_SMALL_PORT: port,
      })
    ).toThrow(message)
  })

  test("refuses a small model port with no llama host", () => {
    expect(() => coreApiConfig({ EIDO_LLAMA_SMALL_PORT: "8081" })).toThrow(
      "EIDO_LLAMA_SMALL_PORT needs EIDO_LLAMA_HOST"
    )
  })

  test.each(["0.0.0.0", "192.168.1.20", "localhost", "::"])(
    "refuses to bind %s",
    (host) => {
      expect(() => coreApiConfig({ EIDO_CORE_HOST: host })).toThrow(
        "core's API binds to 127.0.0.1 or ::1 only"
      )
    }
  )

  test.each(["eighty", "-1", "65536", "1.5"])("refuses the port %j", (port) => {
    expect(() => coreApiConfig({ EIDO_CORE_PORT: port })).toThrow(
      "EIDO_CORE_PORT must be a port number"
    )
  })

  test("refuses a malformed base path", () => {
    expect(() => coreApiConfig({ EIDO_CORE_BASE_PATH: "api/core/" })).toThrow(
      "the base path must look like /api/core"
    )
  })
})

describe("dataPlaneParser", () => {
  it("is absent on Windows without Gmail, so the plane starts without the sandbox", () => {
    expect(dataPlaneParser(undefined, undefined, "win32")).toBeUndefined()
  })

  it("is still required on Windows once Gmail is configured", () => {
    expect(() =>
      dataPlaneParser(undefined, "http://127.0.0.1:1", "win32")
    ).toThrow("Gmail sync requires EIDO_DATA_DIR to configure its parser")
  })

  it("is required elsewhere even without Gmail", () => {
    expect(() => dataPlaneParser(undefined, undefined, "darwin")).toThrow(
      "Gmail sync requires EIDO_DATA_DIR to configure its parser"
    )
  })

  it("sends parses to the broker at EIDO_PARSER_SOCKET and makes no local scratch dir", async () => {
    const broker = await startFakeBroker((request) => ({
      ok: true,
      sha256: request.header.sha256,
      trust: "untrusted",
      text: "from the broker",
      offsets: [{ offset: 0, line: 1 }],
      pages: 1,
    }))
    try {
      const dataDir = join(dir, "split-data")
      const parser = dataPlaneParser(
        dataDir,
        undefined,
        "darwin",
        broker.socketPath
      )
      const result = await parser?.parseBytes(
        textPdf([["Lorem"]]),
        "application/pdf"
      )
      expect(result?.ok && result.text).toBe("from the broker")
      expect(broker.requests).toHaveLength(1)
      expect(existsSync(join(dataDir, "parse-tmp"))).toBe(false)
    } finally {
      await broker.close()
    }
  })

  // Each row starts a real parse child (node, two --import loaders, the PDF parser). Its start
  // time depends on runner load, so the row gets the same 60 s budget as the other tests that
  // spawn one; the 5 s Vitest default made it fail on a loaded runner.
  it.each([
    { name: "unset", socket: undefined },
    { name: "empty", socket: "" },
  ])(
    "parses in a local child, never contacting a broker, when EIDO_PARSER_SOCKET is $name",
    async ({ name, socket }) => {
      const dataDir = join(dir, `local-data-${name}`)
      const parser = dataPlaneParser(dataDir, undefined, "darwin", socket)
      const result = await parser?.parseBytes(
        textPdf([["Lorem ipsum"]]),
        "application/pdf"
      )
      // A parse that went to a broker would not make this scratch dir and would not return text
      // from the local PDF parser (the broker case above asserts the opposite on both).
      expect(result?.ok && result.text).toContain("Lorem ipsum")
      expect(existsSync(join(dataDir, "parse-tmp"))).toBe(true)
    },
    60_000
  )

  it("refuses a broker socket that is not an absolute path", () => {
    expect(() =>
      dataPlaneParser(dir, undefined, "darwin", "parser.sock")
    ).toThrow("EIDO_PARSER_SOCKET must be an absolute path")
  })

  it("has no parser on Windows without Gmail even when a broker is set", () => {
    expect(
      dataPlaneParser(dir, undefined, "win32", "/run/parser.sock")
    ).toBeUndefined()
  })
})

describe("EIDO_THINGS_SYNC_MINUTES", () => {
  const base = { EIDO_DATA_DIR: "/data", EIDO_GATE_SOCKET: "/gate.sock" }
  it("is ten minutes unless it is set, and reaches the data plane", () => {
    expect(dataPlaneConfig(base).thingsSyncMs).toBe(10 * 60_000)
    const env = dataPlaneEnv({ ...base, EIDO_THINGS_SYNC_MINUTES: "30" })
    expect(dataPlaneConfig(env).thingsSyncMs).toBe(30 * 60_000)
    expect(() =>
      dataPlaneConfig({ ...base, EIDO_THINGS_SYNC_MINUTES: "0" })
    ).toThrow("EIDO_THINGS_SYNC_MINUTES must be a positive integer")
  })
})

describe("runDataPlane", () => {
  it.each([200, 503])(
    "runs the optional file sync against the gate and handles status %i",
    async (status) => {
      const requests: string[] = []
      let arrived: (() => void) | undefined
      const requested = new Promise<void>((resolve) => {
        arrived = resolve
      })
      const gate = createHttpServer((request, response) => {
        const url = request.url ?? ""
        // The Things sync runs beside the file sync; this test is about the file roots only.
        if (url !== "/file-roots") {
          response.writeHead(404, { "content-type": "application/json" })
          response.end(JSON.stringify({ code: "not_found", message: "n/a" }))
          return
        }
        requests.push(url)
        response.writeHead(status, { "content-type": "application/json" })
        response.end(
          JSON.stringify(
            status === 200
              ? { roots: [] }
              : { code: "unavailable", message: "synthetic-private-error" }
          )
        )
        arrived?.()
      })
      const socketPath = join(dir, "files-gate.sock")
      await new Promise<void>((resolve) => gate.listen(socketPath, resolve))
      const env = {
        EIDO_DATA_DIR: join(dir, "data"),
        EIDO_GATE_SOCKET: socketPath,
        EIDO_FILES_SYNC: "1",
      }
      const plane = runDataPlane(dataPlaneConfig(env), env)
      try {
        await requested
        await plane.close()
        expect(requests).toEqual(["/file-roots"])
        const log = readFileSync(
          join(env.EIDO_DATA_DIR, DATA_PLANE_LOG_FILE),
          "utf8"
        )
        if (status === 503) expect(log).toContain("files_sync_failed")
        else expect(log).not.toContain("files_sync_failed")
        expect(log).not.toContain("synthetic-private-error")
      } finally {
        await new Promise<void>((resolve, reject) =>
          gate.close((error) => (error ? reject(error) : resolve()))
        )
      }
    }
  )

  it("reads EIDO_PARSER_SOCKET from its environment when it builds the parser", () => {
    const env = {
      EIDO_DATA_DIR: join(dir, "data"),
      EIDO_GATE_SOCKET: join(dir, "gate.sock"),
      EIDO_PARSER_SOCKET: "relative.sock",
    }
    expect(() => runDataPlane(dataPlaneConfig(env), env)).toThrow(
      "EIDO_PARSER_SOCKET must be an absolute path"
    )
  })

  it("wires POST /intents through the real gate client", async () => {
    let received: unknown
    const gate = createHttpServer((request, response) => {
      if (request.method !== "POST" || request.url !== "/intents") {
        // The Things sync polls this gate too; only the proposal is under test.
        request.resume()
        response.writeHead(404, { "content-type": "application/json" })
        response.end(JSON.stringify({ code: "not_found", message: "n/a" }))
        return
      }
      let body = ""
      request.setEncoding("utf8")
      request.on("data", (chunk: string) => (body += chunk))
      request.on("end", () => {
        received = JSON.parse(body) as unknown
        response.writeHead(201, { "content-type": "application/json" })
        response.end(
          JSON.stringify({
            id: "intent-runtime",
            tier: "approval",
            state: "pending",
          })
        )
      })
    })
    const socketPath = join(dir, "proposal-gate.sock")
    await new Promise<void>((resolve) => gate.listen(socketPath, resolve))
    const env = servedEnv({ EIDO_GATE_SOCKET: socketPath })
    const config = dataPlaneConfig(env)
    const plane = runDataPlane(config, env)
    const api = await serveSignedIn(plane, config.api)
    try {
      const response = await ownerFetch(
        `http://127.0.0.1:${String(api.port)}/intents`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            intent: {
              kind: "email.archive",
              connector: "gmail",
              args: { messageIds: ["gm-runtime"] },
            },
            origin: "reactive",
          }),
        }
      )
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({
        id: "intent-runtime",
        tier: "approval",
        state: "pending",
      })
      expect(received).toEqual({
        intent: {
          kind: "email.archive",
          connector: "gmail",
          args: { messageIds: ["gm-runtime"] },
        },
        origin: "reactive",
        waits: true,
        sensitivity: "sensitive",
      })
    } finally {
      await api.close()
      await plane.close()
      await closeStubGate(gate)
    }
  })

  it("reports the configured Proton account before any sync has run", async () => {
    const env = {
      EIDO_DATA_DIR: join(dir, "data"),
      EIDO_GATE_SOCKET: join(dir, "missing.sock"),
      EIDO_PROTON_USERNAME: "assistant@example.com",
    }
    const plane = runDataPlane(dataPlaneConfig(env), env)
    expect(plane.connectorAccounts()).toEqual([
      {
        connector: "proton",
        healthName: "proton-mail",
        accountRef: "assistant@example.com",
        label: "Proton Mail",
      },
    ])
    await plane.close()
  })

  it("reports no accounts when no connector is configured", async () => {
    const env = {
      EIDO_DATA_DIR: join(dir, "data"),
      EIDO_GATE_SOCKET: join(dir, "missing.sock"),
    }
    const plane = runDataPlane(dataPlaneConfig(env), env)
    expect(plane.connectorAccounts()).toEqual([])
    await plane.close()
  })

  it("opens eido-data.db, logs variable names only, and reaches the gate through the client", async () => {
    const env = {
      EIDO_DATA_DIR: join(dir, "data"),
      EIDO_GATE_SOCKET: join(dir, "missing.sock"),
    }
    const plane = runDataPlane(dataPlaneConfig(env), env)
    const tables = plane.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((row) => String(row["name"]))
    expect(tables).toContain("documents")
    expect(tables).toContain("obligations")
    await expect(plane.gate.listPending()).rejects.toBeInstanceOf(
      GateUnavailableError
    )
    await plane.close()
    expect(plane.db.isOpen).toBe(false)

    const lines = readFileSync(
      join(env.EIDO_DATA_DIR, DATA_PLANE_LOG_FILE),
      "utf8"
    )
      .trim()
      .split("\n")
      .map((line): unknown => JSON.parse(line))
      // The syncs, the first entity and the health report name an unreachable gate on their own; this test is about start and stop.
      .filter(
        (line) =>
          !/^(things_|messages_|first_entity_|health_report_|assistant_work\.)/.test(
            String(field(line, "event"))
          )
      )
    expect(lines).toMatchObject([
      {
        event: "started",
        db: join(env.EIDO_DATA_DIR, DATA_DB_FILE),
        gateSocket: env.EIDO_GATE_SOCKET,
        env: "EIDO_DATA_DIR,EIDO_GATE_SOCKET",
      },
      { event: "stopped" },
    ])
  })

  describe("document extraction", () => {
    const BILL = [
      "Invoice INV-2041 from Example Supply Co.",
      "Payment of $4,800.00 is due by March 15, 2031.",
    ].join("\n")
    const TYPE_REPLY = jsonReply({ type: "Invoice" })
    const BILL_REPLY = jsonReply({
      nothing_found: false,
      items: [
        {
          action: { quote: "Payment of $4,800.00 is due" },
          party: { quote: "Example Supply Co." },
          amount: { quote: "$4,800.00" },
          due_date: { quote: "March 15, 2031" },
          reference_number: { quote: "INV-2041" },
        },
      ],
    })

    async function startPlane(
      replies: Parameters<typeof startStubModelServer>[0]["replies"],
      extraEnv: Record<string, string> = {},
      /** Stores more before the backfill's first tick looks. */
      alsoStored?: (db: DatabaseSync, entityId: string) => void
    ) {
      const model = await startStubModelServer({ contextTokens: 8192, replies })
      const env = {
        EIDO_DATA_DIR: join(dir, "extraction-data"),
        EIDO_GATE_SOCKET: join(dir, "missing.sock"),
        EIDO_LLAMA_HOST: "127.0.0.1",
        EIDO_LLAMA_PORT: new URL(model.url).port,
        ...extraEnv,
      }
      const config = dataPlaneConfig(env)
      const plane = runDataPlane(config, env)
      const entityId = "entity-extraction-test"
      plane.db
        .prepare(
          "INSERT INTO entities (id, kind, name, tag, created_at) VALUES (?, 'personal', ?, 'ME', ?)"
        )
        .run(entityId, "Extraction Test", "2030-01-01T00:00:00.000Z")
      const bill = {
        sha256: "c".repeat(64),
        source: "gmail",
        sourceRef: "gm-bill",
        mime: "message/rfc822",
        entityId,
        body: BILL,
        headers: { messageId: "bill@example.invalid" },
      }
      ingestBatch(plane.db, {
        connector: "gmail",
        stream: "INBOX",
        documents: [bill],
        nextCursor: "c1",
      })
      alsoStored?.(plane.db, entityId)
      const events = (): unknown[] =>
        existsSync(config.logPath)
          ? readFileSync(config.logPath, "utf8")
              .trim()
              .split("\n")
              .map((line): unknown => JSON.parse(line))
          : []
      const stop = async (): Promise<void> => {
        await plane.close()
        await model.close()
      }
      return { plane, model, bill, events, stop, config }
    }

    it("extracts a newly ingested bill into an extractions row and an obligation without calling the extractor", async () => {
      const { plane, model, bill, events, stop, config } = await startPlane([
        TYPE_REPLY,
        BILL_REPLY,
      ])

      plane.scheduleIngestedDocuments([bill])
      await vi.waitFor(() =>
        expect(events().map((e) => field(e, "event"))).toContain(
          "document_extracted"
        )
      )
      await stop()

      const db = openDataDb(config.dbPath)
      try {
        expect(
          db.prepare("SELECT doc_id, status, model FROM extractions").all()
        ).toEqual([
          { doc_id: bill.sha256, status: "extracted", model: "local" },
        ])
        expect(
          listObligations(db).map((o) => ({
            party: o.party,
            action: o.action,
            dueAt: o.dueAt,
            docId: o.docId,
          }))
        ).toEqual([
          {
            party: "Example Supply Co.",
            action: "Payment of $4,800.00 is due",
            dueAt: "2031-03-15",
            docId: bill.sha256,
          },
        ])
        expect(
          JSON.parse(
            String(
              db.prepare("SELECT fields_json FROM extractions").get()?.[
                "fields_json"
              ]
            )
          )
        ).toMatchObject({
          amount: {
            raw: "$4,800.00",
            value: { amount_minor: 480000, currency: "USD" },
          },
        })
      } finally {
        db.close()
      }
      expect(model.completions()).toHaveLength(2)
    })

    it("extracts nothing from a bill the owner sent from the configured account", async () => {
      const { plane, model, bill, events, stop, config } = await startPlane(
        [],
        { EIDO_PROTON_USERNAME: "owner@example.com" }
      )
      const sent: IndexedDocument = {
        ...bill,
        sha256: "f".repeat(64),
        sourceRef: "gm-sent-bill",
        addresses: [
          { role: "from", address: "owner@example.com" },
          { role: "to", address: "vendor@example.invalid" },
        ],
      }
      ingestBatch(plane.db, {
        connector: "gmail",
        stream: "SENT",
        documents: [sent],
        nextCursor: "c2",
      })

      markLookedThrough(plane.db, bill.sha256)

      plane.scheduleIngestedDocuments([sent])
      await vi.waitFor(() =>
        expect(events().map((e) => field(e, "event"))).toContain(
          "document_extracted"
        )
      )
      await stop()

      const db = openDataDb(config.dbPath)
      try {
        expect(
          db
            .prepare("SELECT status, model FROM extractions WHERE doc_id = ?")
            .all(sent.sha256)
        ).toEqual([{ status: "processed_empty", model: WORD_SEARCH }])
      } finally {
        db.close()
      }
      expect(model.completions()).toEqual([])
    })

    it("extracts the same document once when it is ingested twice", async () => {
      const { plane, model, bill, events, stop, config } = await startPlane([
        TYPE_REPLY,
        BILL_REPLY,
      ])

      plane.scheduleIngestedDocuments([bill])
      plane.scheduleIngestedDocuments([bill])
      await vi.waitFor(() =>
        expect(
          events().filter((e) => field(e, "event") === "document_extracted")
        ).toHaveLength(3)
      )
      const statuses = events()
        .filter((e) => field(e, "event") === "document_extracted")
        .map((e) => field(e, "status"))
      await stop()

      // The backfill's first tick finds it before its own ingest gets a turn.
      expect(statuses).toEqual(["ok", "already_processed", "already_processed"])
      expect(model.completions()).toHaveLength(2)
      const db = openDataDb(config.dbPath)
      try {
        expect(listObligations(db)).toHaveLength(1)
      } finally {
        db.close()
      }
    })

    it("runs the extraction's model calls behind an Ask on the plane's inference queue", async () => {
      const { plane, model, bill, events, stop } = await startPlane([
        TYPE_REPLY,
        BILL_REPLY,
      ])
      const queue = await plane.getInferenceQueue()
      let releaseHolder: () => void = () => undefined
      const holderRunning = new Promise<void>((resolve) => {
        releaseHolder = resolve
      })
      const holder = queue.run("foreground", () => holderRunning)

      plane.scheduleIngestedDocuments([bill])
      await vi.waitFor(() => expect(queue.pending.background).toBe(1))
      let completionsWhenAskRan = -1
      const ask = queue.run("foreground", () => {
        completionsWhenAskRan = model.completions().length
        return Promise.resolve()
      })
      releaseHolder()
      await Promise.all([holder, ask])
      // Background work starts a moment after the last foreground job.
      await vi.waitFor(
        () =>
          expect(events().map((e) => field(e, "event"))).toContain(
            "document_extracted"
          ),
        { timeout: 10_000 }
      )
      await stop()

      expect(completionsWhenAskRan).toBe(0)
      expect(model.completions()).toHaveLength(2)
    }, 30_000)

    it.each([
      { turned: "off", enabled: false, read: ["recent"] },
      { turned: "on", enabled: true, read: ["recent", "old"] },
    ])(
      "at start reads a recent bill that was never read, and an older one only with the backfill turned $turned",
      async ({ enabled, read }) => {
        const old = "e".repeat(64)
        const { events, stop, config } = await startPlane(
          [TYPE_REPLY, BILL_REPLY, TYPE_REPLY, BILL_REPLY],
          {
            EIDO_EXTRACTION_BACKFILL_CONFIG: JSON.stringify({
              enabled,
              perTick: 3,
              maxAgeDays: 3650,
            }),
          },
          (db, entityId) => {
            db.prepare(
              "INSERT INTO documents (sha256, source, source_ref, mime, entity_id, ingested_at) VALUES (?, 'gmail', 'gm-old', 'message/rfc822', ?, ?)"
            ).run(
              old,
              entityId,
              new Date(Date.now() - 90 * 86_400_000).toISOString()
            )
            db.prepare(
              "INSERT INTO document_text (sha256, body) VALUES (?, ?)"
            ).run(old, BILL)
          }
        )

        await vi.waitFor(() =>
          expect(events().map((e) => field(e, "event"))).toContain(
            "extraction_backfill_ticked"
          )
        )
        await stop()

        const ticked = events().find(
          (e) => field(e, "event") === "extraction_backfill_ticked"
        )
        expect(field(ticked, "extracted")).toBe(String(read.length))
        const db = openDataDb(config.dbPath)
        try {
          expect(
            db
              .prepare("SELECT doc_id FROM extractions ORDER BY id")
              .all()
              .map((row) => (row["doc_id"] === old ? "old" : "recent"))
          ).toEqual(read)
        } finally {
          db.close()
        }
      }
    )

    it("reads a bill that arrived while the model was away once core starts again, and briefs it once", async () => {
      const { plane, bill, events, stop, config } = await startPlane([
        { status: 503, deltas: [] },
      ])
      plane.scheduleIngestedDocuments([bill])
      await vi.waitFor(() =>
        expect(events().map((e) => field(e, "event"))).toContain(
          "extraction_failed"
        )
      )
      await stop()

      const again = await startStubModelServer({
        contextTokens: 8192,
        replies: [TYPE_REPLY, BILL_REPLY],
      })
      const env = {
        EIDO_DATA_DIR: join(dir, "extraction-data"),
        EIDO_GATE_SOCKET: join(dir, "missing.sock"),
        EIDO_LLAMA_HOST: "127.0.0.1",
        EIDO_LLAMA_PORT: new URL(again.url).port,
      }
      const restarted = runDataPlane(dataPlaneConfig(env), env)
      await vi.waitFor(() =>
        expect(listObligations(restarted.db)).toHaveLength(1)
      )
      const brief = await generateBrief(restarted.db, new Date(), {
        ...DEFAULT_BRIEF_CONFIG,
        timezone: "Etc/UTC",
      })
      await restarted.close()
      await again.close()

      expect(config.dbPath).toBe(dataPlaneConfig(env).dbPath)
      expect(brief.lines).toHaveLength(1)
      expect(brief.lines[0]?.text).toContain("Example Supply Co.")
      expect(brief.coverage).toMatchObject({
        messagesRead: 1,
        messagesTotal: 1,
      })
    })

    it("leaves a to-do alone and extracts the bill ingested with it", async () => {
      const { plane, model, bill, events, stop, config } = await startPlane([
        TYPE_REPLY,
        BILL_REPLY,
      ])
      const todo = {
        ...bill,
        sha256: "d".repeat(64),
        sourceRef: "things-todo",
        mime: "application/x-eido-things-todo",
        body: "Pay the invoice due by March 15, 2031.",
        headers: { messageId: "todo@example.invalid" },
      }
      ingestBatch(plane.db, {
        connector: "things",
        stream: "todos",
        documents: [todo],
        nextCursor: "c1",
      })

      plane.scheduleIngestedDocuments([todo, bill])
      await vi.waitFor(() =>
        expect(events().map((e) => field(e, "event"))).toContain(
          "document_extracted"
        )
      )
      await stop()

      expect(events().map((e) => field(e, "event"))).not.toContain(
        "extraction_failed"
      )
      const db = openDataDb(config.dbPath)
      try {
        expect(db.prepare("SELECT doc_id FROM extractions").all()).toEqual([
          { doc_id: bill.sha256 },
        ])
      } finally {
        db.close()
      }
      expect(model.completions()).toHaveLength(2)
    })

    it("logs the document when its extraction fails", async () => {
      const { plane, bill, events, stop } = await startPlane([
        { status: 500, deltas: [] },
      ])

      plane.scheduleIngestedDocuments([bill])
      await vi.waitFor(() =>
        expect(events().map((e) => field(e, "event"))).toContain(
          "extraction_failed"
        )
      )
      await stop()

      const failed = events().find(
        (e) => field(e, "event") === "extraction_failed"
      )
      expect(field(failed, "docId")).toBe(bill.sha256)
    })
  })

  it("uses one model-backed digest service and drains its build before closing the database", async () => {
    const model = await startStubModelServer({
      contextTokens: 8192,
      modelMetadataFailures: 1,
      replies: [
        {
          deltas: [
            JSON.stringify({
              lines: [
                {
                  text: "Stored summary",
                  cites: ["msg-runtime@example.invalid"],
                },
              ],
            }),
          ],
        },
      ],
    })
    const env = {
      EIDO_DATA_DIR: join(dir, "digest-data"),
      EIDO_GATE_SOCKET: join(dir, "missing.sock"),
      EIDO_LLAMA_HOST: "127.0.0.1",
      EIDO_LLAMA_PORT: new URL(model.url).port,
    }
    const config = dataPlaneConfig(env)
    const plane = runDataPlane(config, env)
    const entityId = "entity-digest-test"
    plane.db
      .prepare(
        "INSERT INTO entities (id, kind, name, tag, created_at) VALUES (?, 'personal', ?, 'ME', ?)"
      )
      .run(entityId, "Digest Test", "2030-01-01T00:00:00.000Z")
    const document = {
      sha256: "b".repeat(64),
      source: "gmail",
      sourceRef: "gm-runtime",
      mime: "message/rfc822",
      entityId,
      body: "The stored message has a checkable source id.",
      headers: {
        threadId: "thread-runtime",
        messageId: "msg-runtime@example.invalid",
      },
    }
    ingestBatch(plane.db, {
      connector: "gmail",
      stream: "INBOX",
      documents: [document],
      nextCursor: "c1",
    })
    // Extraction already ran for this message, so the model calls below are the digest's alone.
    markLookedThrough(plane.db, document.sha256)
    plane.scheduleIngestedDocuments([document])
    plane.scheduleIngestedDocuments([document])

    await plane.close()

    expect(
      model.requests.filter((request) => request.path === "/v1/models")
    ).toHaveLength(2)
    expect(model.completions()).toHaveLength(1)
    expect(plane.db.isOpen).toBe(false)
    expect(
      readFileSync(config.logPath, "utf8").includes("digest_schedule_failed")
    ).toBe(true)
    const db = openDataDb(config.dbPath)
    expect(
      db.prepare("SELECT model_id, lines_json FROM digests").get()
    ).toEqual({
      model_id: "local",
      lines_json: JSON.stringify([
        {
          text: "Stored summary",
          cites: [
            {
              messageId: "msg-runtime@example.invalid",
              injectionSuspected: false,
              reasons: [],
            },
          ],
        },
      ]),
    })
    db.close()
    await model.close()
  })

  it("logs failed digest scheduling and still closes when no local model is configured", async () => {
    const env = {
      EIDO_DATA_DIR: join(dir, "digest-without-model"),
      EIDO_GATE_SOCKET: join(dir, "missing.sock"),
    }
    const config = dataPlaneConfig(env)
    const plane = runDataPlane(config, env)
    const entityId = "entity-no-model"
    plane.db
      .prepare(
        "INSERT INTO entities (id, kind, name, tag, created_at) VALUES (?, 'personal', ?, 'ME', ?)"
      )
      .run(entityId, "No Model", "2030-01-01T00:00:00.000Z")
    const document = {
      sha256: "c".repeat(64),
      source: "gmail",
      sourceRef: "gm-no-model",
      mime: "message/rfc822",
      entityId,
      body: "A stored message without model configuration.",
      headers: {
        threadId: "thread-no-model",
        messageId: "no-model@example.invalid",
      },
    }
    ingestBatch(plane.db, {
      connector: "gmail",
      stream: "INBOX",
      documents: [document],
      nextCursor: "c1",
    })
    plane.scheduleIngestedDocuments([document])

    await plane.close()

    expect(plane.db.isOpen).toBe(false)
    expect(readFileSync(config.logPath, "utf8")).toContain(
      '"event":"digest_schedule_failed"'
    )
  })
})

describe("Gmail sync runtime", () => {
  it("fails data-plane startup clearly when Gmail has no parser data directory", () => {
    const dbPath = join(dir, "must-not-open.db")
    const config: DataPlaneConfig = {
      dataDir: "",
      dbPath,
      logPath: join(dir, "data-plane.log"),
      gateSocket: join(dir, "gate.sock"),
      api: {
        host: "127.0.0.1",
        port: 8789,
        basePath: "",
        allowedHosts: [],
        gmailProxyUrl: "http://127.0.0.1:7801",
        conversationDigestIdleTtlMinutes: 60,
        digest: { sectionTokens: 2000 },
        extractionBackfill: DEFAULT_BACKFILL_CONFIG,
      },
      thingsSyncMs: 10 * 60_000,
    }
    expect(() => runDataPlane(config, {})).toThrow(
      "Gmail sync requires EIDO_DATA_DIR to configure its parser"
    )
    expect(existsSync(dbPath)).toBe(false)
  })

  it("passes its data-dir parser into Gmail sync and indexes PDF text", async () => {
    const db = openDataDb(":memory:")
    const profile = createProfileStore(db, {
      audit: () => Promise.resolve(),
    })
    const entity = await profile.createEntity({
      kind: "personal",
      name: "Test Personal",
      tag: "ME",
    })
    await profile.setDefaultEntityId(entity.id)
    const gmail = createFakeGmail()
    gmail.add({
      id: "gm-runtime",
      threadId: "th-runtime",
      labelIds: ["INBOX"],
      raw: rfc822({
        messageId: "runtime@mail.example.invalid",
        subject: "Attached report",
        body: "See attached.",
        attachment: {
          filename: "report.pdf",
          mime: "application/pdf",
          content: textPdf([["Report page one"], ["Report page two"]]),
        },
      }),
    })
    const parser = createParser({ dataDir: join(dir, "parser-data") })
    const scheduleDigest = vi.fn()
    const scheduleReplies = vi.fn()
    const onAccount = vi.fn()
    const sync = createGmailSyncRuntime({
      db,
      gate: { getConnectorHealth: () => Promise.resolve(ALL_PINNED) },
      profile,
      client: createGmailClient(gmail.transport),
      parser,
      onIngested: (documents) =>
        scheduleIngestedDigests(db, { scheduleDigest }, documents),
      onBatchCommitted: scheduleReplies,
      onAccount,
      log: () => undefined,
    })

    await sync()
    expect(onAccount).toHaveBeenCalledWith("owner@example.com")
    const attachment = db
      .prepare(
        "SELECT t.body FROM document_text t JOIN documents d ON d.sha256 = t.sha256 WHERE t.attachment_of = ? AND d.source_ref = ?"
      )
      .get("gm-runtime", "gm-runtime#0")
    expect(attachment?.["body"]).toBe("Report page one\nReport page two")
    const storedPages = db
      .prepare(
        "SELECT page, text FROM document_pages WHERE sha256 = (SELECT sha256 FROM documents WHERE source_ref = ?) ORDER BY page"
      )
      .all("gm-runtime#0")
    expect(storedPages).toEqual([
      { page: 1, text: "Report page one" },
      { page: 2, text: "Report page two" },
    ])
    expect(
      db
        .prepare(
          "SELECT mailbox_id FROM mail_message_mailboxes WHERE sha256 = (SELECT sha256 FROM documents WHERE source_ref = ?)"
        )
        .get("gm-runtime")?.["mailbox_id"]
    ).toBe("owner@example.com")
    expect(scheduleDigest).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "document",
        pages: [
          { page: 1, text: "Report page one" },
          { page: 2, text: "Report page two" },
        ],
      })
    )
    // One committed batch for INBOX and one for SENT.
    expect(scheduleReplies).toHaveBeenCalledTimes(2)
    expect(scheduleDigest).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "thread",
        threadId: JSON.stringify(["gmail", entity.id, "th-runtime"]),
      })
    )
    db.close()
  }, 60_000)

  describe("sync status", () => {
    async function gmailRuntime(withDefaultEntity: boolean) {
      const db = openDataDb(":memory:")
      const profile = createProfileStore(db, {
        audit: () => Promise.resolve(),
      })
      if (withDefaultEntity) {
        const entity = await profile.createEntity({
          kind: "personal",
          name: "Test Personal",
          tag: "ME",
        })
        await profile.setDefaultEntityId(entity.id)
      }
      const gmail = createFakeGmail()
      gmail.add({
        id: "gm-status",
        threadId: "th-status",
        labelIds: ["INBOX"],
        raw: rfc822({
          messageId: "status@mail.example.invalid",
          subject: "Synthetic subject",
          body: "Lorem ipsum",
        }),
      })
      const status = createSyncStatusBoard(
        () => new Date("2030-01-01T10:00:00Z")
      )
      const sync = createGmailSyncRuntime({
        db,
        gate: { getConnectorHealth: () => Promise.resolve(ALL_PINNED) },
        profile,
        client: createGmailClient(gmail.transport),
        parser: createParser({ dataDir: join(dir, "parser-data-status") }),
        syncStatus: status.recorder,
        log: () => undefined,
      })
      return { db, status, sync }
    }

    it("records a finished sync", async () => {
      const { db, status, sync } = await gmailRuntime(true)
      await sync()
      expect(status.list()).toEqual([
        { name: "gmail", outcome: "synced", at: "2030-01-01T10:00:00.000Z" },
      ])
      db.close()
    }, 60_000)

    it("records the missing entity as a failure with its fixed reason", async () => {
      const { db, status, sync } = await gmailRuntime(false)
      await sync()
      expect(status.list()).toEqual([
        {
          name: "gmail",
          outcome: "failed",
          at: "2030-01-01T10:00:00.000Z",
          reason: "entity_required",
        },
      ])
      db.close()
    }, 60_000)
  })

  it("fails clearly when configured without a parser", () => {
    const db = openDataDb(":memory:")
    const profile = createProfileStore(db, {
      audit: () => Promise.resolve(),
    })
    expect(() =>
      createGmailSyncRuntime({
        db,
        gate: { getConnectorHealth: () => Promise.resolve(ALL_PINNED) },
        profile,
        client: createGmailClient(createFakeGmail().transport),
        log: () => undefined,
      })
    ).toThrow("Gmail sync requires a configured sandboxed document parser")
    db.close()
  })
})

describe("Proton sync runtime", () => {
  const ACCOUNT = "assistant@example.com"

  async function setup() {
    const db = openDataDb(":memory:")
    const profile = createProfileStore(db, {
      audit: () => Promise.resolve(),
    })
    const entity = await profile.createEntity({
      kind: "personal",
      name: "Test Personal",
      tag: "ME",
    })
    await profile.setDefaultEntityId(entity.id)
    const source = new MemorySource()
    source.addFolder("INBOX", "7", [
      { uid: 1, raw: plainMessage("p1", { subject: "First" }) },
      { uid: 2, raw: plainMessage("p2", { subject: "Second" }) },
    ])
    source.addFolder("Sent", "7", [])
    return { db, profile, source }
  }

  const indexedMessageIds = (db: DatabaseSync): string[] =>
    db
      .prepare(
        "SELECT message_id FROM document_text WHERE message_id IS NOT NULL ORDER BY message_id"
      )
      .all()
      .map((row) => String(row["message_id"]))

  it("indexes the configured account's inbox and schedules replies after the run", async () => {
    const { db, profile, source } = await setup()
    const scheduleReplies = vi.fn()
    const sync = createProtonSyncRuntime({
      db,
      gate: { getConnectorHealth: () => Promise.resolve(ALL_PINNED) },
      profile,
      source,
      username: ACCOUNT,
      onBatchCommitted: scheduleReplies,
      log: () => undefined,
    })

    await sync()

    expect(indexedMessageIds(db)).toEqual([
      "<p1@example.com>",
      "<p2@example.com>",
    ])
    expect(scheduleReplies).toHaveBeenCalledTimes(1)
    db.close()
  })

  it("reads a PDF attachment with the parser and hands the committed documents to onIngested", async () => {
    const { db, profile } = await setup()
    const source = new MemorySource()
    source.addFolder("Sent", "7", [])
    source.addFolder("INBOX", "7", [
      {
        uid: 1,
        raw: new TextEncoder().encode(
          rfc822({
            messageId: "pdf@example.com",
            subject: "Attached report",
            body: "See attached.",
            attachment: {
              filename: "report.pdf",
              mime: "application/pdf",
              content: textPdf([["Report page one"], ["Report page two"]]),
            },
          })
        ),
      },
    ])
    const onIngested = vi.fn<(documents: readonly IndexedDocument[]) => void>()
    const sync = createProtonSyncRuntime({
      db,
      gate: { getConnectorHealth: () => Promise.resolve(ALL_PINNED) },
      profile,
      source,
      username: ACCOUNT,
      parser: createParser({ dataDir: join(dir, "proton-parser-data") }),
      onIngested,
      log: () => undefined,
    })

    await sync()

    expect(onIngested).toHaveBeenCalledTimes(1)
    expect(
      (onIngested.mock.calls[0]?.[0] ?? []).map((d) => d.mime).sort()
    ).toEqual(["application/pdf", "message/rfc822"])
    expect(
      search(db, { text: "Report page two", source: "proton" })
    ).toHaveLength(1)
    db.close()
  }, 60_000)

  it("joins the run in flight instead of starting a second one", async () => {
    const { db, profile, source } = await setup()
    const sync = createProtonSyncRuntime({
      db,
      gate: { getConnectorHealth: () => Promise.resolve(ALL_PINNED) },
      profile,
      source,
      username: ACCOUNT,
      log: () => undefined,
    })

    await Promise.all([sync(), sync()])

    expect(
      source.calls.filter((call) => call.startsWith("folderState"))
    ).toEqual(["folderState INBOX", "folderState Sent"])
    db.close()
  })

  it("logs a failed run and lets the next one try again", async () => {
    const { db, profile, source } = await setup()
    source.failAll = new Error("bridge down")
    const log = vi.fn()
    const scheduleReplies = vi.fn()
    const sync = createProtonSyncRuntime({
      db,
      gate: { getConnectorHealth: () => Promise.resolve(ALL_PINNED) },
      profile,
      source,
      username: ACCOUNT,
      onBatchCommitted: scheduleReplies,
      log,
    })

    await sync()
    expect(log).toHaveBeenCalledWith("proton_sync_failed", {
      reason: "bridge down",
    })
    expect(scheduleReplies).not.toHaveBeenCalled()

    source.failAll = undefined
    await sync()
    expect(indexedMessageIds(db)).toEqual([
      "<p1@example.com>",
      "<p2@example.com>",
    ])
    db.close()
  })

  it("records a failed run without its error text, then the run that recovers it", async () => {
    const { db, profile, source } = await setup()
    const status = createSyncStatusBoard(() => new Date("2030-01-01T10:00:00Z"))
    const sync = createProtonSyncRuntime({
      db,
      gate: { getConnectorHealth: () => Promise.resolve(ALL_PINNED) },
      profile,
      source,
      username: ACCOUNT,
      syncStatus: status.recorder,
      log: () => undefined,
    })

    source.failAll = new Error("bridge down for synthetic user")
    await sync()
    expect(status.list()).toEqual([
      {
        name: "proton-mail",
        outcome: "failed",
        at: "2030-01-01T10:00:00.000Z",
        reason: "run_failed",
      },
    ])

    source.failAll = undefined
    await sync()
    expect(status.list()).toEqual([
      {
        name: "proton-mail",
        outcome: "synced",
        at: "2030-01-01T10:00:00.000Z",
      },
    ])
    db.close()
  })

  it("records the missing entity as a failure with its fixed reason", async () => {
    const db = openDataDb(":memory:")
    const profile = createProfileStore(db, {
      audit: () => Promise.resolve(),
    })
    const source = new MemorySource()
    source.addFolder("INBOX", "7", [
      { uid: 1, raw: plainMessage("p1", { subject: "First" }) },
    ])
    const status = createSyncStatusBoard(() => new Date("2030-01-01T10:00:00Z"))
    await createProtonSyncRuntime({
      db,
      gate: { getConnectorHealth: () => Promise.resolve(ALL_PINNED) },
      profile,
      source,
      username: ACCOUNT,
      syncStatus: status.recorder,
      log: () => undefined,
    })()
    expect(status.list()).toEqual([
      {
        name: "proton-mail",
        outcome: "failed",
        at: "2030-01-01T10:00:00.000Z",
        reason: "entity_required",
      },
    ])
    db.close()
  })

  it("does not reach the source while the gate reports the connector backing off", async () => {
    const { db, profile, source } = await setup()
    const status = createSyncStatusBoard()
    status.started("proton-mail", 60_000)
    const sync = createProtonSyncRuntime({
      db,
      gate: {
        getConnectorHealth: () =>
          Promise.resolve([
            {
              name: "proton-mail",
              health: "open",
              consecutiveFailures: 3,
              nextAttemptAt: new Date(Date.now() + 60_000).toISOString(),
            },
          ]),
      },
      profile,
      source,
      username: ACCOUNT,
      syncStatus: status.recorder,
      log: () => undefined,
    })

    await sync()

    expect(source.calls).toEqual([])
    // The gate says why itself, so the doctor hears no second problem.
    expect(status.records()).toMatchObject([{ idle: true, failures: 0 }])
    db.close()
  })
})

describe("eido-data.db at startup", () => {
  const env = (): { EIDO_DATA_DIR: string; EIDO_GATE_SOCKET: string } => ({
    EIDO_DATA_DIR: join(dir, "data"),
    EIDO_GATE_SOCKET: join(dir, "missing.sock"),
  })
  const quietAudit = { audit: () => Promise.resolve() }

  /** A file at the index schema holding one document stored before the ledger, with no entity. */
  async function fileWithUnassignedDocument(
    setDefault: boolean
  ): Promise<string> {
    const config = dataPlaneConfig(env())
    mkdirSync(config.dataDir, { recursive: true })
    const db = openIndex(config.dbPath)
    const profile = createProfileStore(db, quietAudit)
    const entity = await profile.createEntity({
      kind: "personal",
      name: "Test Personal",
      tag: "ME",
    })
    if (setDefault) await profile.setDefaultEntityId(entity.id)
    ingestBatch(db, {
      connector: "gmail",
      stream: "INBOX",
      documents: [
        {
          sha256: "a".repeat(64),
          source: "gmail",
          sourceRef: "gm-1",
          mime: "message/rfc822",
          body: "lorem",
        },
      ],
      nextCursor: "{}",
    })
    db.close()
    return entity.id
  }

  const entityOfDocument = (db: DatabaseSync): unknown =>
    db.prepare("SELECT entity_id FROM documents").get()?.["entity_id"]
  const hasLedger = (db: DatabaseSync): boolean =>
    db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'ledger_schema'"
      )
      .get() !== undefined

  it("backfills documents stored without an entity with the default entity", async () => {
    const entityId = await fileWithUnassignedDocument(true)
    const plane = runDataPlane(dataPlaneConfig(env()), env())
    expect(hasLedger(plane.db)).toBe(true)
    expect(entityOfDocument(plane.db)).toBe(entityId)
    await plane.close()
  })

  it("with no default entity it keeps the index schema, logs ledger_pending, and applies the ledger on the next start once a default is set", async () => {
    const entityId = await fileWithUnassignedDocument(false)
    const first = runDataPlane(dataPlaneConfig(env()), env())
    expect(hasLedger(first.db)).toBe(false)
    expect(entityOfDocument(first.db)).toBeNull()
    await first.close()
    const log = readFileSync(
      join(env().EIDO_DATA_DIR, DATA_PLANE_LOG_FILE),
      "utf8"
    )
    expect(log).toContain(
      '"event":"ledger_pending","reason":"default_entity_required"'
    )

    const db = openIndex(dataPlaneConfig(env()).dbPath)
    await createProfileStore(db, quietAudit).setDefaultEntityId(entityId)
    db.close()
    const second = runDataPlane(dataPlaneConfig(env()), env())
    expect(hasLedger(second.db)).toBe(true)
    expect(entityOfDocument(second.db)).toBe(entityId)
    await second.close()
  })
  it("does not swallow other ledger failures", async () => {
    const defaultEntityId = await fileWithUnassignedDocument(true)
    const db = openDataDb(dataPlaneConfig(env()).dbPath, { defaultEntityId })
    db.prepare("UPDATE ledger_schema SET version = 99").run()
    db.close()
    expect(() => runDataPlane(dataPlaneConfig(env()), env())).toThrow(
      "ledger schema version 99 is newer than supported"
    )
  })
})

describe("launchPlan", () => {
  const argv = ["/usr/bin/node", "/eido/core/src/main.ts"]
  const execArgv = ["--import", "./src/ts-hooks.ts"]

  it("re-runs once with only the allowlisted variables when the environment holds more", () => {
    expect(
      launchPlan(argv, execArgv, {
        EIDO_DATA_DIR: "/d",
        GMAIL_REFRESH_TOKEN: "synthetic",
      })
    ).toEqual({
      kind: "reexec",
      args: [
        "--import",
        "./src/ts-hooks.ts",
        "/eido/core/src/main.ts",
        SCRUBBED_FLAG,
      ],
      env: { EIDO_DATA_DIR: "/d" },
    })
  })

  it("runs in place when the environment is already the allowlist", () => {
    expect(
      launchPlan(argv, execArgv, {
        EIDO_DATA_DIR: "/d",
        __CF_USER_TEXT_ENCODING: "0x0:0:0",
      })
    ).toEqual({ kind: "run" })
  })

  it("never re-runs a process that was already re-run", () => {
    expect(
      launchPlan([...argv, SCRUBBED_FLAG], execArgv, { HOME: "/home/someone" })
    ).toEqual({ kind: "run" })
  })
})

/** GET `path` on the API with its listen address as Host; resolves status and parsed body. */
async function getJson(
  port: number,
  path: string
): Promise<{ status: number; body: unknown }> {
  const response = await ownerFetch(`http://127.0.0.1:${String(port)}${path}`)
  return { status: response.status, body: await response.json() }
}

function servedEnv(extra: Record<string, string> = {}) {
  return {
    EIDO_DATA_DIR: join(dir, "data"),
    EIDO_GATE_SOCKET: join(dir, "missing.sock"),
    EIDO_CORE_PORT: "0",
    ...extra,
  }
}

describe("serveDataPlane", () => {
  it("retries idle conversation sweeps after queue and summary failures without overlapping builds", async () => {
    const model = await startStubModelServer({
      contextTokens: 8192,
      replies: [
        { deltas: ["invalid summary"] },
        { deltas: [JSON.stringify({ summary: "Please track repairs." })] },
      ],
    })
    const env = servedEnv({
      EIDO_LLAMA_HOST: "127.0.0.1",
      EIDO_LLAMA_PORT: new URL(model.url).port,
    })
    const config = dataPlaneConfig(env)
    const plane = runDataPlane(config, env)
    const queue = vi
      .spyOn(plane, "getInferenceQueue")
      .mockRejectedValueOnce(new Error("model temporarily unavailable"))
    const log = vi.spyOn(plane, "log")
    const timers = vi.spyOn(globalThis, "setInterval")
    const api = await serveSignedIn(plane, config.api)
    try {
      const tick = timers.mock.calls.at(-1)?.[0]
      if (typeof tick !== "function") throw new Error("missing digest timer")
      const store = plane.conversation
      if (store === undefined) throw new Error("missing conversation store")
      await store.appendTurn("idle", {
        id: "old-turn",
        role: "user",
        text: "Please track repairs.",
        at: "2020-01-01T00:00:00.000Z",
        sources: [],
      })
      plane.db
        .prepare("UPDATE conversations SET last_activity_at = ? WHERE id = ?")
        .run("2020-01-01T00:00:00.000Z", "idle")
      tick()
      await vi.waitFor(() =>
        expect(log).toHaveBeenCalledWith("conversation_digest_sweep_failed", {
          count: "unknown",
        })
      )
      tick()
      tick()
      await vi.waitFor(() =>
        expect(log).toHaveBeenCalledWith("conversation_digest_sweep_failed", {
          count: "1",
        })
      )
      expect(model.completions()).toHaveLength(1)
      expect(store.getConversationDigest("idle")).toBeUndefined()
      // The next sweep leaves the one that failed alone; an hour on it is tried again.
      tick()
      await vi.waitFor(() => expect(queue).toHaveBeenCalledTimes(3))
      await new Promise((resolve) => setImmediate(resolve))
      expect(model.completions()).toHaveLength(1)
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 61 * 60_000 })
      tick()
      await vi.waitFor(() =>
        expect(store.getConversationDigest("idle")?.text).toContain(
          "Please track repairs."
        )
      )
      expect(model.completions()).toHaveLength(2)
      delete plane.conversation
      tick()
      expect(queue).toHaveBeenCalledTimes(4)
    } finally {
      vi.useRealTimers()
      timers.mockRestore()
      await api.close()
      await plane.close()
      await model.close()
    }
  })

  it("does not schedule a conversation sweep without a configured local model", async () => {
    const env = servedEnv()
    const config = dataPlaneConfig(env)
    const plane = runDataPlane(config, env)
    const queue = vi.spyOn(plane, "getInferenceQueue")
    const timers = vi.spyOn(globalThis, "setInterval")
    const api = await serveSignedIn(plane, config.api)
    try {
      const tick = timers.mock.calls.at(-1)?.[0]
      if (typeof tick !== "function") throw new Error("missing digest timer")
      tick()
      expect(queue).not.toHaveBeenCalled()
    } finally {
      timers.mockRestore()
      await api.close()
      await plane.close()
    }
  })

  it("keeps non-ask routes available when the local model is unavailable", async () => {
    const env = servedEnv({
      EIDO_LLAMA_HOST: "127.0.0.1",
      EIDO_LLAMA_PORT: "1",
    })
    const config = dataPlaneConfig(env)
    const plane = runDataPlane(config, env)
    const api = await serveSignedIn(plane, config.api)
    try {
      expect((await getJson(api.port, "/profile")).status).toBe(200)
      const response = await ownerFetch(
        `http://127.0.0.1:${String(api.port)}/ask`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ question: "anything?" }),
        }
      )
      expect(response.status).toBe(503)
      expect(await response.json()).toEqual({
        error: { code: "busy", message: "ask is temporarily unavailable" },
      })
    } finally {
      await api.close()
      await plane.close()
    }
  })

  it.each([
    [
      "serves POST /replies/draft when a local model is configured",
      true,
      "no such obligation",
    ],
    [
      "does not serve /replies/draft without a local model",
      false,
      "no such route",
    ],
  ])("%s", async (_name, withModel, message) => {
    const env = servedEnv(
      withModel ? { EIDO_LLAMA_HOST: "127.0.0.1", EIDO_LLAMA_PORT: "1" } : {}
    )
    const config = dataPlaneConfig(env)
    const plane = runDataPlane(config, env)
    const api = await serveSignedIn(plane, config.api)
    try {
      const response = await ownerFetch(
        `http://127.0.0.1:${String(api.port)}/replies/draft`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ obligationId: 1 }),
        }
      )
      expect(response.status).toBe(404)
      expect(await response.json()).toEqual({
        error: { code: "not_found", message },
      })
    } finally {
      await api.close()
      await plane.close()
    }
  })

  it.each([
    [
      "sends the configured chat template kwargs on every /apply-template",
      '{"enable_thinking": false}',
    ],
    ["sends no chat_template_kwargs when none are configured", undefined],
  ])("%s", async (_name, kwargs) => {
    const model = await startStubModelServer({
      contextTokens: 8192,
      replies: [],
    })
    const env = servedEnv({
      EIDO_LLAMA_HOST: "127.0.0.1",
      EIDO_LLAMA_PORT: new URL(model.url).port,
      ...(kwargs === undefined
        ? {}
        : { EIDO_LLAMA_CHAT_TEMPLATE_KWARGS: kwargs }),
    })
    const plane = runDataPlane(dataPlaneConfig(env), env)
    try {
      await plane.getInferenceQueue()
      const bodies = model.requests
        .filter((request) => request.path === "/apply-template")
        .map((request) => JSON.parse(request.body) as Record<string, unknown>)
      expect(bodies.length).toBeGreaterThan(0)
      for (const body of bodies) {
        if (kwargs === undefined)
          expect(body).not.toHaveProperty("chat_template_kwargs")
        else
          expect(body.chat_template_kwargs).toEqual({ enable_thinking: false })
      }
    } finally {
      await plane.close()
      await model.close()
    }
  })

  it("serves POST /ask through the configured data plane and local model client", async () => {
    const model = await startStubModelServer({
      contextTokens: 8192,
      // Each turn is routed first (#1286): the search route carries the plan.
      replies: [
        { deltas: [ROUTE_INVOICE_SEARCH] },
        { deltas: ["The invoice was paid [M1]."] },
        { deltas: [ROUTE_INVOICE_SEARCH] },
        { deltas: ["It was paid on January 4 [M1]."] },
      ],
    })
    const port = new URL(model.url).port
    const env = servedEnv({
      EIDO_LLAMA_HOST: "127.0.0.1",
      EIDO_LLAMA_PORT: port,
    })
    const config = dataPlaneConfig(env)
    let plane = runDataPlane(config, env)
    plane.db
      .prepare(
        "INSERT INTO entities (id, kind, name, tag, created_at) VALUES (?, 'personal', ?, 'ME', ?)"
      )
      .run("entity-test", "Test Personal", "2030-01-01T00:00:00.000Z")
    plane.db
      .prepare("INSERT INTO default_entity (id, entity_id) VALUES (1, ?)")
      .run("entity-test")
    ingestBatch(plane.db, {
      connector: "gmail",
      stream: "INBOX",
      documents: [
        {
          sha256: "a".repeat(64),
          source: "gmail",
          sourceRef: "gm-1",
          mime: "message/rfc822",
          entityId: "entity-test",
          title: "Invoice",
          body: "The invoice was paid on 2030-01-04.",
          occurredAt: "2030-01-04T00:00:00.000Z",
        },
      ],
      nextCursor: "{}",
    })
    markLookedThrough(plane.db, "a".repeat(64))
    const digest = vi.spyOn(plane, "getDigestService")
    let api: CoreApi | undefined
    try {
      api = await serveSignedIn(plane, config.api)
      const response = await ownerFetch(
        `http://127.0.0.1:${String(api.port)}/ask`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ question: "When was the invoice paid?" }),
        }
      )
      expect(response.status).toBe(200)
      // Ask reads thread digests through the plane's digest service (#475).
      expect(digest).toHaveBeenCalled()
      expect(await response.json()).toMatchObject({
        status: "answered",
        answer: "The invoice was paid [M1].",
        followUps: [
          {
            label: "Archive matching emails",
            intent: {
              kind: "email.archive",
              connector: "gmail",
              args: { messageIds: ["gm-1"] },
            },
          },
          {
            label: "Mark matching emails as read",
            intent: {
              kind: "email.markRead",
              connector: "gmail",
              args: { messageIds: ["gm-1"], read: true },
            },
          },
        ],
        citations: [{ tag: "M1", sourceRef: "gm-1" }],
        coverage: {
          searched: 1,
          matched: 1,
          readInFull: 1,
          label: "read 1 of 1 matching messages in full",
        },
      })
      const followup = await ownerFetch(
        `http://127.0.0.1:${String(api.port)}/ask`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ question: "What day was it?" }),
        }
      )
      expect(await followup.json()).toMatchObject({
        status: "answered",
        answer: "It was paid on January 4 [M1].",
      })
      const followupPrompt =
        model
          .completions()[3]
          ?.turns.map((turn) => turn.content)
          .join("\n") ?? ""
      expect(followupPrompt).toContain("When was the invoice paid?")
      expect(followupPrompt.match(/Question: What day was it\?/g)).toHaveLength(
        1
      )
      const compact = await ownerFetch(
        `http://127.0.0.1:${String(api.port)}/ask`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ question: "/compact" }),
        }
      )
      expect(await compact.json()).toMatchObject({
        status: "answered",
        answer: "Nothing to compact yet",
      })
      expect(plane.conversation?.sourceTags("ask")).toEqual([
        { tag: "M1", sourceRef: "gm-1" },
      ])
      await api.close()
      api = undefined
      await plane.close()
      plane = runDataPlane(config, env)
      expect(plane.conversation?.getTurns("ask")).toHaveLength(4)
      expect(plane.conversation?.sourceTags("ask")).toEqual([
        { tag: "M1", sourceRef: "gm-1" },
      ])
      expect(
        plane.conversation?.searchConversations("invoice", { kind: "raw" })
      ).toHaveLength(2)
    } finally {
      await api?.close()
      await plane.close()
      await model.close()
    }
  })

  it("answers a conversation bound to a collection from its members only, and routes chat locally", async () => {
    const model = await startStubModelServer({
      contextTokens: 8192,
      replies: [
        { deltas: [ROUTE_INVOICE_SEARCH] },
        { deltas: ["The invoice was paid [M1]. Another one is open [M2]."] },
        {
          deltas: [
            JSON.stringify({
              route: "search",
              terms: ["receipt"],
              wants: "find",
            }),
          ],
        },
        { deltas: ["You're welcome."] },
      ],
    })
    const env = servedEnv({
      EIDO_LLAMA_HOST: "127.0.0.1",
      EIDO_LLAMA_PORT: new URL(model.url).port,
    })
    const config = dataPlaneConfig(env)
    const plane = runDataPlane(config, env)
    plane.db
      .prepare(
        "INSERT INTO entities (id, kind, name, tag, created_at) VALUES (?, 'personal', ?, 'ME', ?)"
      )
      .run("entity-test", "Test Personal", "2030-01-01T00:00:00.000Z")
    plane.db
      .prepare("INSERT INTO default_entity (id, entity_id) VALUES (1, ?)")
      .run("entity-test")
    const doc = (n: string, body: string) => ({
      sha256: n.repeat(64),
      source: "gmail",
      sourceRef: `gm-${n}`,
      mime: "message/rfc822",
      entityId: "entity-test",
      title: "Invoice",
      body,
      occurredAt: "2030-01-04T00:00:00.000Z",
    })
    ingestBatch(plane.db, {
      connector: "gmail",
      stream: "INBOX",
      documents: [
        doc("a", "The invoice was paid on 2030-01-04."),
        doc(
          "b",
          "The invoice from the other vendor is open; the receipt is attached."
        ),
      ],
      nextCursor: "{}",
    })
    markLookedThrough(plane.db, "a".repeat(64), "b".repeat(64))
    let api: CoreApi | undefined
    try {
      api = await serveSignedIn(plane, config.api)
      const base = `http://127.0.0.1:${String(api.port)}`
      const send = async (method: string, path: string, body: unknown) => {
        const response = await ownerFetch(`${base}${path}`, {
          method,
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        })
        return {
          status: response.status,
          body: (await response.json()) as unknown,
        }
      }
      const collection = await send("POST", "/collections", { name: "Paid" })
      expect(collection.status).toBe(201)
      const collectionId = field(collection.body, "id")
      if (typeof collectionId !== "string") throw new Error("no collection id")
      expect(
        (
          await send("PUT", `/collections/${collectionId}/members`, {
            sha256s: ["a".repeat(64)],
          })
        ).status
      ).toBe(200)
      const created = await send("POST", "/conversations", {
        collectionId,
        title: "Paid invoices",
      })
      expect(created.status).toBe(201)
      expect(created.body).toMatchObject({
        collectionId,
        title: "Paid invoices",
      })
      const conversationId = field(created.body, "id")

      const bound = await send("POST", "/ask", {
        question: "Which invoices were paid?",
        conversationId,
      })
      expect(bound.status).toBe(200)
      expect(bound.body).toMatchObject({
        status: "answered",
        route: "search",
        // [M2] names no pack member: the non-member invoice was never read.
        answer: "The invoice was paid [M1]. Another one is open.",
        citations: [{ tag: "M1", sourceRef: "gm-a" }],
        coverage: { searched: 1, matched: 1, readInFull: 1 },
      })
      const answerPrompt =
        model
          .completions()[1]
          ?.turns.map((turn) => turn.content)
          .join("\n") ?? ""
      expect(answerPrompt).toContain("The invoice was paid on 2030-01-04.")
      expect(answerPrompt).not.toContain("other vendor")

      const scopedMiss = await send("POST", "/ask", {
        question: "Where is the receipt?",
        conversationId,
      })
      expect(scopedMiss.body).toMatchObject({
        status: "no_match",
        answer:
          'No match found for "receipt" in this collection\'s 1 document.',
      })

      // The second turn's router call read the first exchange; the first turn's had no history.
      const routePrompt = (n: number): string =>
        model
          .completions()
          [n]?.turns.map((turn) => turn.content)
          .join("\n") ?? ""
      expect(routePrompt(0)).not.toContain("Conversation so far")
      expect(routePrompt(2)).toContain("[user ")
      expect(routePrompt(2)).toContain("] Which invoices were paid?")
      expect(routePrompt(2)).toContain("route=search]")
      expect(routePrompt(2)).toContain("The invoice was paid [M1].")
      // Each reply is stored with the route it took.
      expect(
        plane.conversation
          ?.getTurns(String(conversationId))
          .map((t) => [t.role, t.route])
      ).toEqual([
        ["user", undefined],
        ["assistant", "search"],
        ["user", undefined],
        ["assistant", "search"],
      ])

      const chat = await send("POST", "/ask", { question: "Thanks!" })
      expect(chat.body).toMatchObject({
        status: "answered",
        route: "chat",
        answer: "You're welcome.",
      })
      // Thanks needs no routing call: the reply is the turn's one model call.
      expect(model.completions()).toHaveLength(4)
      expect(plane.conversation?.getTurns(String(conversationId))).toHaveLength(
        4
      )
      expect(
        plane.conversation?.getTurns("ask").map((t) => [t.role, t.route])
      ).toEqual([
        ["user", undefined],
        ["assistant", "chat"],
      ])
    } finally {
      await api?.close()
      await plane.close()
      await model.close()
    }
  })

  it("serves GET /profile over HTTP from eido-data.db on disk and logs where it listens", async () => {
    const env = servedEnv()
    const config = dataPlaneConfig(env)
    const plane = runDataPlane(config, env)
    plane.db
      .prepare(
        `INSERT INTO profile (id, display_name, timezone, working_hours_json, signature, updated_at)
         VALUES (1, 'Test Owner', 'Europe/Zurich', '{}', '', '2030-01-01T00:00:00.000Z')`
      )
      .run()
    const api = await serveSignedIn(plane, config.api)
    try {
      expect(await getJson(api.port, "/profile")).toEqual({
        status: 200,
        body: {
          profile: {
            displayName: "Test Owner",
            timezone: "Europe/Zurich",
            signature: "",
            addresses: [],
            updatedAt: "2030-01-01T00:00:00.000Z",
          },
        },
      })
    } finally {
      await api.close()
      await plane.close()
    }
    const listening = readFileSync(config.logPath, "utf8")
      .trim()
      .split("\n")
      .map((line): unknown => JSON.parse(line))
      .find((entry) => field(entry, "event") === "listening")
    expect(listening).toMatchObject({
      host: "127.0.0.1",
      port: String(api.port),
      basePath: "",
      allowedHosts: `127.0.0.1:${String(api.port)}`,
    })
  })

  it.each([
    ["/api/core", "/api/core/profile", "/profile"],
    ["", "/profile", "/api/core/profile"],
  ])(
    "with the base path %j serves %s and not %s",
    async (base, served, missing) => {
      const env = servedEnv({ EIDO_CORE_BASE_PATH: base })
      const config = dataPlaneConfig(env)
      const plane = runDataPlane(config, env)
      const api = await serveSignedIn(plane, config.api)
      try {
        expect(await getJson(api.port, served)).toEqual({
          status: 200,
          body: {},
        })
        expect(await getJson(api.port, missing)).toMatchObject({
          status: 404,
          body: { error: { code: "not_found" } },
        })
      } finally {
        await api.close()
        await plane.close()
      }
    }
  )

  it("freshens what it reads before a typed request is answered", async () => {
    // Nothing listens on port 1, so the request fails at the model, after the freshening.
    const env = servedEnv({
      EIDO_LLAMA_HOST: "127.0.0.1",
      EIDO_LLAMA_PORT: "1",
    })
    const config = dataPlaneConfig(env)
    const plane = runDataPlane(config, env)
    let freshened = 0
    const api = await serveSignedIn(
      {
        ...plane,
        freshen: () => {
          freshened += 1
          return Promise.resolve()
        },
      },
      config.api
    )
    try {
      const response = await ownerFetch(
        `http://127.0.0.1:${String(api.port)}/proposals`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: "Remind me to renew the permit" }),
        }
      )
      expect(response.ok).toBe(false)
      expect(freshened).toBe(1)
    } finally {
      await api.close()
      await plane.close()
    }
  })

  it("answers 421 misdirected_request to a Host outside allowedHosts", async () => {
    const env = servedEnv({ EIDO_CORE_ALLOWED_HOSTS: "eido.example.invalid" })
    const config = dataPlaneConfig(env)
    const plane = runDataPlane(config, env)
    const api = await serveSignedIn(plane, config.api)
    const status = (host: string) =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = httpRequest(
          {
            host: "127.0.0.1",
            port: api.port,
            path: "/profile",
            headers: { host, cookie: OWNER_COOKIE },
          },
          (res) => {
            const chunks: Buffer[] = []
            res.on("data", (chunk: Buffer) => chunks.push(chunk))
            res.on("end", () =>
              resolve({
                status: res.statusCode ?? 0,
                body: Buffer.concat(chunks).toString("utf8"),
              })
            )
          }
        )
        req.on("error", reject)
        req.end()
      })
    try {
      const refused = await status("rebound.example.invalid")
      expect(refused.status).toBe(421)
      expect(field(field(JSON.parse(refused.body), "error"), "code")).toBe(
        "misdirected_request"
      )
      expect((await status("eido.example.invalid")).status).toBe(200)
    } finally {
      await api.close()
      await plane.close()
    }
  })
})

describe("the catch-up over the API", () => {
  it("serves the inbox of the configured account, and says when it cannot be read", async () => {
    const env = servedEnv({ EIDO_PROTON_USERNAME: "owner@example.com" })
    mkdirSync(env.EIDO_DATA_DIR, { recursive: true })
    openDataDb(join(env.EIDO_DATA_DIR, DATA_DB_FILE)).close()
    const config = dataPlaneConfig(env)
    const plane = runDataPlane(config, env)
    const api = await serveSignedIn(plane, config.api)
    const catchUp = (): Promise<unknown> =>
      ownerFetch(`http://127.0.0.1:${String(api.port)}/catch-up`).then(
        (response) => response.json()
      )
    try {
      expect(await catchUp()).toMatchObject({ state: "reading", groups: [] })
      await plane.catchUp?.idle()
      // The gate's socket is missing.
      expect(await catchUp()).toMatchObject({
        accounts: [
          {
            source: "proton",
            problem: "unreachable",
          },
        ],
        groups: [],
      })
    } finally {
      await api.close()
      await plane.close()
    }
  })
})

describe("starting the data plane", () => {
  const MAIN = fileURLToPath(new URL("./main.ts", import.meta.url))
  const HOOKS = fileURLToPath(new URL("./ts-hooks.ts", import.meta.url))

  it.each(["0.0.0.0", "192.168.1.20", "::"])(
    "fails at startup when asked to bind %s, before opening anything",
    async (host) => {
      const env = servedEnv({ EIDO_CORE_HOST: host })
      const exit = await new Promise<{ code: number | null; stderr: string }>(
        (resolve) => {
          execFile(
            process.execPath,
            ["--disable-warning=ExperimentalWarning", "--import", HOOKS, MAIN],
            { env, timeout: 10_000 },
            (error, _stdout, stderr) =>
              resolve({
                code: error === null ? 0 : Number(error.code ?? -1),
                stderr,
              })
          )
        }
      )
      expect(exit.code).not.toBe(0)
      expect(exit.stderr).toContain("core's API binds to 127.0.0.1 or ::1 only")
      expect(existsSync(join(env.EIDO_DATA_DIR, DATA_DB_FILE))).toBe(false)
    },
    15_000
  )

  it("schedules configured reply tracking at startup and after ingested sync batches", async () => {
    const env = servedEnv({
      EIDO_REPLIES_CONFIG: JSON.stringify({ me: ["owner@example.com"] }),
    })
    mkdirSync(env.EIDO_DATA_DIR, { recursive: true })
    const path = join(env.EIDO_DATA_DIR, DATA_DB_FILE)
    const seed = openDataDb(path)
    const seedProfile = createProfileStore(seed, {
      audit: () => Promise.resolve(),
    })
    const owner = await seedProfile.createEntity({
      kind: "personal",
      name: "Owner",
      tag: "ME",
    })
    await seedProfile.setDefaultEntityId(owner.id)
    ingestBatch(seed, {
      connector: "gmail",
      stream: "seed",
      nextCursor: "1",
      documents: [
        {
          sha256: "c".repeat(64),
          source: "gmail",
          sourceRef: "startup-message",
          mime: "message/rfc822",
          entityId: owner.id,
          title: "Startup",
          body: "Can you reply to me?",
          occurredAt: daysAgo(6),
          headers: {
            messageId: "<startup@example.invalid>",
            threadId: "startup",
          },
          addresses: [
            { role: "from", address: "partner@example.invalid" },
            { role: "to", address: "owner@example.com" },
          ],
          mailFacts: { listUnsubscribe: false },
        },
      ],
    })
    markSentComplete(seed, "gmail")
    await seedProfile.drain()
    seed.close()
    const config = dataPlaneConfig(env)
    const plane = runDataPlane(config, env)
    try {
      await new Promise<void>((resolve) => setTimeout(resolve, 25))
      expect(listObligations(plane.db, { entityId: owner.id })).toHaveLength(1)
      ingestBatch(plane.db, {
        connector: "gmail",
        stream: "after-startup",
        nextCursor: "2",
        documents: [
          {
            sha256: "d".repeat(64),
            source: "gmail",
            sourceRef: "batch-message",
            mime: "message/rfc822",
            entityId: owner.id,
            title: "Batch",
            body: "Can you reply to this?",
            occurredAt: daysAgo(5),
            headers: {
              messageId: "<batch@example.invalid>",
              threadId: "batch",
            },
            addresses: [
              { role: "from", address: "vendor@example.invalid" },
              { role: "to", address: "owner@example.com" },
            ],
            mailFacts: { listUnsubscribe: false },
          },
        ],
      })
      plane.scheduleReplyObligations()
      await new Promise<void>((resolve) => setTimeout(resolve, 25))
      expect(listObligations(plane.db, { entityId: owner.id })).toHaveLength(2)
    } finally {
      await plane.close()
    }
  })

  it("triages the reply obligations it creates at startup, with the card budget from configuration", async () => {
    const env = servedEnv({
      EIDO_REPLIES_CONFIG: JSON.stringify({ me: ["owner@example.com"] }),
      EIDO_TRIAGE_CONFIG: JSON.stringify({ perDay: 0 }),
    })
    mkdirSync(env.EIDO_DATA_DIR, { recursive: true })
    const seed = openDataDb(join(env.EIDO_DATA_DIR, DATA_DB_FILE))
    const seedProfile = createProfileStore(seed, {
      audit: () => Promise.resolve(),
    })
    const owner = await seedProfile.createEntity({
      kind: "personal",
      name: "Owner",
      tag: "ME",
    })
    await seedProfile.setDefaultEntityId(owner.id)
    ingestBatch(seed, {
      connector: "gmail",
      stream: "seed",
      nextCursor: "1",
      documents: [
        {
          sha256: "e".repeat(64),
          source: "gmail",
          sourceRef: "triage-message",
          mime: "message/rfc822",
          entityId: owner.id,
          title: "Triage",
          body: "Can you reply to me?",
          occurredAt: daysAgo(6),
          headers: {
            messageId: "<triage@example.invalid>",
            threadId: "triage",
          },
          addresses: [
            { role: "from", address: "partner@example.invalid" },
            { role: "to", address: "owner@example.com" },
          ],
          mailFacts: { listUnsubscribe: false },
        },
      ],
    })
    markSentComplete(seed, "gmail")
    await seedProfile.drain()
    seed.close()
    const plane = runDataPlane(dataPlaneConfig(env), env)
    try {
      await new Promise<void>((resolve) => setTimeout(resolve, 100))
      const events = plane.db
        .prepare("SELECT kind, disposition, reason FROM events")
        .all()
      // Budget 0 from the environment: the reply event is recorded and goes to the digest.
      expect(events).toEqual([
        { kind: "reply-owed", disposition: "digest", reason: "budget" },
      ])
    } finally {
      await plane.close()
    }
  })
})

describe("holdUntilStopped", () => {
  it("stops the API, then closes the data plane, on the first stop signal only", async () => {
    const env = servedEnv()
    const config = dataPlaneConfig(env)
    const plane = runDataPlane(config, env)
    const api = await serveSignedIn(plane, config.api)
    const signals = new EventEmitter()
    const stopped = holdUntilStopped(plane, api, signals)
    expect((await getJson(api.port, "/profile")).status).toBe(200)
    expect(plane.db.isOpen).toBe(true)
    signals.emit("SIGTERM")
    await stopped
    expect(plane.db.isOpen).toBe(false)
    await expect(
      ownerFetch(`http://127.0.0.1:${String(api.port)}/profile`)
    ).rejects.toThrow()
    expect(() => signals.emit("SIGINT")).not.toThrow()
    const events = readFileSync(config.logPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => field(JSON.parse(line), "event"))
      .filter(
        (event) =>
          !/^(things_|messages_|first_entity_|health_report_|assistant_work\.)/.test(
            String(event)
          )
      )
    expect(events).toEqual([
      "started",
      "listening",
      "request.start",
      "request.end",
      "stopped",
    ])
  })
  it("lets a write whose audit is in flight finish before it closes eido-data.db", async () => {
    // A gate that holds POST /audit until the test answers it.
    const socketPath = join(dir, "gate.sock")
    let answer: (response: ServerResponse) => void = () => undefined
    const held = new Promise<ServerResponse>((resolve) => {
      answer = resolve
    })
    const gate = createHttpServer((request, response) => {
      request.resume()
      if (request.method === "POST" && request.url === "/audit") {
        answer(response)
        return
      }
      // The Things sync polls this gate too; only the audit write is held.
      response.writeHead(404, { "content-type": "application/json" })
      response.end(JSON.stringify({ code: "not_found", message: "n/a" }))
    })
    await new Promise<void>((resolve) => gate.listen(socketPath, resolve))
    try {
      const env = servedEnv({ EIDO_GATE_SOCKET: socketPath })
      const config = dataPlaneConfig(env)
      // The owner has an entity already, so the held audit is the write's, not the first entity's.
      mkdirSync(env.EIDO_DATA_DIR, { recursive: true })
      const seed = openDataDb(config.dbPath)
      seed.exec(`INSERT INTO entities (id, kind, name, tag, created_at)
        VALUES ('ent-m', 'personal', 'M', 'm', '2030-01-01T00:00:00Z')`)
      seed.close()
      const plane = runDataPlane(config, env)
      const api = await serveSignedIn(plane, config.api)
      const signals = new EventEmitter()
      const stopped = holdUntilStopped(plane, api, signals)
      const write = ownerFetch(
        `http://127.0.0.1:${String(api.port)}/entities`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ kind: "personal", name: "N", tag: "n" }),
        }
      ).catch(() => undefined)
      const audit = await held
      signals.emit("SIGTERM")
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(plane.db.isOpen).toBe(true)
      audit.writeHead(201, { "content-type": "application/json" })
      audit.end(JSON.stringify({ seq: 1 }))
      await stopped
      await write
      expect(plane.db.isOpen).toBe(false)
      const reopened = new DatabaseSync(config.dbPath)
      expect(
        reopened
          .prepare("SELECT name FROM entities ORDER BY name")
          .all()
          .map((r) => r["name"])
      ).toEqual(["M", "N"])
      reopened.close()
    } finally {
      gate.closeAllConnections()
      await closeStubGate(gate)
    }
  })

  it("still closes the data plane when closing the API fails", async () => {
    const env = servedEnv()
    const plane = runDataPlane(dataPlaneConfig(env), env)
    const failure = new Error("close failed")
    const api: CoreApi = {
      host: "127.0.0.1",
      port: 1,
      allowedHosts: [],
      close: () => Promise.reject(failure),
    }
    const signals = new EventEmitter()
    const stopped = holdUntilStopped(plane, api, signals)
    signals.emit("SIGINT")
    await expect(stopped).rejects.toBe(failure)
    expect(plane.db.isOpen).toBe(false)
  })
})

describe("forwardTo", () => {
  it("passes stop signals to the re-run process and exits with its code", () => {
    const killed: string[] = []
    const exits: number[] = []
    const child = Object.assign(new EventEmitter(), {
      kill: (signal: string) => killed.push(signal),
    })
    const parent = Object.assign(new EventEmitter(), {
      exit: (code: number) => exits.push(code),
    })
    forwardTo(child, parent)
    parent.emit("SIGINT")
    parent.emit("SIGTERM")
    expect(killed).toEqual(["SIGINT", "SIGTERM"])
    child.emit("exit", 3)
    expect(exits).toEqual([3])
  })

  it("exits with 1 when the re-run process was killed by a signal", () => {
    const exits: number[] = []
    const child = Object.assign(new EventEmitter(), { kill: () => true })
    forwardTo(
      child,
      Object.assign(new EventEmitter(), {
        exit: (code: number) => exits.push(code),
      })
    )
    child.emit("exit", null)
    expect(exits).toEqual([1])
  })
})

describe("appleCalendarLabel", () => {
  it("names the calendar after the connector, within the label limit", () => {
    expect(appleCalendarLabel(" Lorem ")).toBe("Apple Calendar: Lorem")
    expect(appleCalendarLabel("  ")).toBe("Apple Calendar")
    expect(appleCalendarLabel("x".repeat(200))).toBe(
      `Apple Calendar: ${"x".repeat(84)}`
    )
  })
})

describe("createAppleCalendarSyncRuntime", () => {
  const calendars = {
    calendars: [
      {
        id: "cal-synthetic-a",
        title: "Secret synthetic title",
        writable: true,
      },
    ],
  }
  const appleEvent = {
    id: "evt-1",
    calendarId: "cal-synthetic-a",
    title: "Private synthetic event",
    start: "2026-12-02T09:00:00Z",
    end: "2026-12-02T09:30:00Z",
    allDay: false,
    location: null,
    notes: null,
    modifiedAt: null,
    hasAttendees: false,
    recurring: false,
  }
  const entities = {
    entityForAccount: () => Promise.resolve(null),
    getDefaultEntityId: () => Promise.resolve("entity-default"),
  }
  function dbWithEntity(): DatabaseSync {
    const db = openDataDb(":memory:")
    db.prepare(
      `INSERT INTO entities (id, kind, name, tag, created_at)
       VALUES ('entity-default', 'personal', 'Ipsum', 'default', datetime('now'))`
    ).run()
    return db
  }

  it("tells the doctor how each run went", async () => {
    const db = dbWithEntity()
    const status = createSyncStatusBoard()
    status.started("apple-eventkit", 60_000)
    let health: typeof ALL_PINNED = []
    let selection: AppleCalendarSelection = {
      kind: "ids",
      ids: ["cal-synthetic-a"],
    }
    let owner: string | null = "entity-default"
    let answers = true
    const last = async () => {
      await createAppleCalendarSyncRuntime({
        db,
        gate: { getConnectorHealth: () => Promise.resolve(health) },
        client: {
          listCalendars: () =>
            answers
              ? Promise.resolve(calendars)
              : Promise.reject(new Error("the helper is away")),
          listEvents: () => Promise.resolve({ events: [appleEvent] }),
        },
        entities: {
          entityForAccount: () => Promise.resolve(null),
          getDefaultEntityId: () => Promise.resolve(owner),
        },
        selection,
        now: () => new Date("2026-12-01T12:00:00Z"),
        syncStatus: status.recorder,
        log: () => undefined,
      })()
      return status.records()[0]
    }
    expect(await last()).toMatchObject({ idle: true, synced: false })
    health = ALL_PINNED
    expect(await last()).toMatchObject({ idle: false, synced: true })
    selection = { kind: "ids", ids: ["cal-synthetic-a", "cal-gone"] }
    // A calendar the owner deleted is gone, which is no failure to read.
    expect(await last()).toMatchObject({ failures: 0, synced: true })
    selection = { kind: "ids", ids: ["cal-synthetic-a"] }
    answers = false
    expect(await last()).toMatchObject({ failures: 1, reason: "run_failed" })
    answers = true
    owner = null
    expect(await last()).toMatchObject({
      failures: 2,
      reason: "entity_required",
    })
    db.close()
  })

  it("logs ids and counts only, and signals a committed batch", async () => {
    const db = dbWithEntity()
    const logged: [string, LogFields | undefined][] = []
    let committed = 0
    const sync = createAppleCalendarSyncRuntime({
      db,
      gate: { getConnectorHealth: () => Promise.resolve(ALL_PINNED) },
      client: {
        listCalendars: () => Promise.resolve(calendars),
        listEvents: () => Promise.resolve({ events: [appleEvent], skipped: 2 }),
      },
      entities,
      selection: { kind: "ids", ids: ["cal-synthetic-a", "cal-gone"] },
      now: () => new Date("2026-12-01T12:00:00Z"),
      onBatchCommitted: () => (committed += 1),
      log: (event, fields) => logged.push([event, fields]),
    })
    await sync()
    expect(logged).toEqual([
      [
        "apple_calendar_synced",
        {
          calendar: "cal-synthetic-a",
          fetched: "1",
          ingested: "1",
          retired: "0",
          skipped: "2",
          dropped: "0",
        },
      ],
      [
        "apple_calendar_sync_failed",
        { calendar: "cal-gone", reason: "calendar_not_listed" },
      ],
    ])
    expect(committed).toBe(1)
    expect(JSON.stringify(logged)).not.toContain("synthetic title")
    db.close()
  })

  it("signals a batch only when an event was stored or retired", async () => {
    const db = dbWithEntity()
    let committed = 0
    let events = [appleEvent]
    let selection: AppleCalendarSelection = { kind: "all" }
    const run = () =>
      createAppleCalendarSyncRuntime({
        db,
        gate: { getConnectorHealth: () => Promise.resolve(ALL_PINNED) },
        client: {
          listCalendars: () => Promise.resolve(calendars),
          listEvents: () => Promise.resolve({ events }),
        },
        entities,
        selection,
        now: () => new Date("2026-12-01T12:00:00Z"),
        onBatchCommitted: () => (committed += 1),
        log: () => undefined,
      })()
    await run()
    expect(committed).toBe(1)
    await run()
    expect(committed).toBe(1)
    events = [{ ...appleEvent, title: "Moved synthetic event" }]
    await run()
    expect(committed).toBe(2)
    events = []
    await run()
    expect(committed).toBe(3)
    events = [{ ...appleEvent, id: "evt-2" }]
    await run()
    selection = { kind: "ids", ids: ["cal-other"] }
    await run()
    expect(committed).toBe(5)
    db.close()
  })

  it("logs the retirement of a calendar that is no longer enabled or no longer listed, with counts only", async () => {
    const db = dbWithEntity()
    const logged: [string, LogFields | undefined][] = []
    const other = {
      id: "cal-synthetic-b",
      title: "Other title",
      writable: true,
    }
    let listed = [...calendars.calendars, other]
    const run = (selection: AppleCalendarSelection) =>
      createAppleCalendarSyncRuntime({
        db,
        gate: { getConnectorHealth: () => Promise.resolve(ALL_PINNED) },
        client: {
          listCalendars: () => Promise.resolve({ calendars: listed }),
          listEvents: ({ calendarId }) =>
            Promise.resolve({ events: [{ ...appleEvent, calendarId }] }),
        },
        entities,
        selection,
        now: () => new Date("2026-12-01T12:00:00Z"),
        log: (event, fields) => logged.push([event, fields]),
      })()
    await run({ kind: "all" })
    logged.length = 0
    await run({ kind: "ids", ids: ["cal-synthetic-a"] })
    expect(logged.at(-1)).toEqual([
      "apple_calendar_retired",
      {
        calendar: "cal-synthetic-b",
        reason: "calendar_disabled",
        retired: "1",
      },
    ])

    listed = []
    for (let n = 0; n < 11; n++) await run({ kind: "all" })
    logged.length = 0
    await run({ kind: "all" })
    expect(logged).toEqual([
      [
        "apple_calendar_sync_failed",
        {
          calendar: "cal-synthetic-a",
          reason: "calendar_not_listed",
          missedRuns: "12",
        },
      ],
      [
        "apple_calendar_retired",
        {
          calendar: "cal-synthetic-a",
          reason: "calendar_not_listed",
          retired: "1",
        },
      ],
    ])
    db.close()
  })

  it("logs a fixed reason for a failed calendar, never the error text, and commits nothing", async () => {
    const db = dbWithEntity()
    const logged: [string, LogFields | undefined][] = []
    let committed = 0
    const sync = createAppleCalendarSyncRuntime({
      db,
      gate: { getConnectorHealth: () => Promise.resolve(ALL_PINNED) },
      client: {
        listCalendars: () => Promise.resolve(calendars),
        listEvents: () =>
          Promise.reject(new Error("Helper refused synthetic title")),
      },
      entities,
      selection: { kind: "all" },
      onBatchCommitted: () => (committed += 1),
      log: (event, fields) => logged.push([event, fields]),
    })
    await sync()
    expect(logged).toEqual([
      [
        "apple_calendar_sync_failed",
        { calendar: "cal-synthetic-a", reason: "read_failed" },
      ],
    ])
    expect(committed).toBe(0)
    db.close()
  })

  it("does not read the Helper while the gate holds the connector open", async () => {
    const db = dbWithEntity()
    let listed = 0
    const sync = createAppleCalendarSyncRuntime({
      db,
      gate: {
        getConnectorHealth: () =>
          Promise.resolve([
            {
              name: "apple-eventkit",
              health: "open",
              consecutiveFailures: 3,
              nextAttemptAt: "2999-01-01T00:00:00Z",
            },
          ]),
      },
      client: {
        listCalendars: () => {
          listed += 1
          return Promise.resolve(calendars)
        },
        listEvents: () => Promise.resolve({ events: [] }),
      },
      entities,
      selection: { kind: "all" },
      log: () => undefined,
    })
    await sync()
    expect(listed).toBe(0)
    db.close()
  })

  it("logs a calendar list failure and runs one sync at a time", async () => {
    const db = dbWithEntity()
    const logged: string[] = []
    let calls = 0
    const sync = createAppleCalendarSyncRuntime({
      db,
      gate: { getConnectorHealth: () => Promise.resolve(ALL_PINNED) },
      client: {
        listCalendars: () => {
          calls += 1
          return Promise.reject(new Error("helper said synthetic title"))
        },
        listEvents: () => Promise.resolve({ events: [] }),
      },
      entities,
      selection: { kind: "all" },
      log: (event, fields) =>
        logged.push(`${event} ${fields?.["reason"] ?? ""}`),
    })
    await Promise.all([sync(), sync()])
    expect(calls).toBe(1)
    expect(logged).toEqual(["apple_calendar_sync_failed run_failed"])
    db.close()
  })
})

describe("runDataPlane Apple calendar sync", () => {
  let appleDir: string
  beforeEach(() => {
    appleDir = mkdtempSync(join(tmpdir(), "eido-apple-"))
  })
  afterEach(() => {
    rmSync(appleDir, { recursive: true, force: true })
  })

  async function withGate(
    run: (socketPath: string, requests: string[]) => Promise<void>
  ): Promise<void> {
    const requests: string[] = []
    const gate = createHttpServer((request, response) => {
      const url = request.url ?? ""
      requests.push(url.split("?")[0] ?? url)
      const body = url.startsWith("/connector-health")
        ? { connectors: ALL_PINNED }
        : url.startsWith("/apple/calendars")
          ? {
              calendars: [
                { id: "cal-synthetic-a", title: "Synthetic A", writable: true },
              ],
            }
          : url.startsWith("/apple/events")
            ? {
                events: [
                  {
                    id: "evt-1",
                    calendarId: "cal-synthetic-a",
                    title: "Lorem",
                    start: new Date(Date.now() + 86_400_000).toISOString(),
                    end: new Date(Date.now() + 90_000_000).toISOString(),
                    allDay: false,
                    location: null,
                    notes: null,
                    modifiedAt: null,
                    hasAttendees: false,
                    recurring: false,
                  },
                ],
              }
            : undefined
      response.writeHead(body === undefined ? 404 : 200, {
        "content-type": "application/json",
      })
      response.end(
        JSON.stringify(body ?? { code: "not_found", message: "not found" })
      )
    })
    const socketPath = join(appleDir, "gate.sock")
    await new Promise<void>((resolve) => gate.listen(socketPath, resolve))
    try {
      await run(socketPath, requests)
    } finally {
      await closeStubGate(gate)
    }
  }

  it("syncs the enabled calendars through the gate and reports them as accounts", async () => {
    await withGate(async (socketPath, requests) => {
      const env = {
        EIDO_DATA_DIR: join(appleDir, "data"),
        EIDO_GATE_SOCKET: socketPath,
        EIDO_APPLE_CALENDARS: "*",
      }
      mkdirSync(env.EIDO_DATA_DIR, { recursive: true })
      const seed = openDataDb(join(env.EIDO_DATA_DIR, DATA_DB_FILE))
      seed
        .prepare(
          `INSERT INTO entities (id, kind, name, tag, created_at)
           VALUES ('entity-default', 'personal', 'Ipsum', 'ipsum', datetime('now'))`
        )
        .run()
      seed
        .prepare(
          "INSERT INTO default_entity (id, entity_id) VALUES (1, 'entity-default')"
        )
        .run()
      seed.close()
      const plane = runDataPlane(dataPlaneConfig(env), env)
      try {
        await vi.waitFor(
          () => {
            const row = plane.db
              .prepare(
                "SELECT count(*) AS n FROM documents WHERE source = 'apple-eventkit'"
              )
              .get()
            expect(Number(row?.["n"])).toBe(1)
          },
          { timeout: 5000 }
        )
        expect(requests).toContain("/apple/events")
        expect(plane.connectorAccounts()).toContainEqual({
          connector: "apple-eventkit",
          healthName: "apple-eventkit",
          accountRef: "cal-synthetic-a",
          label: "Apple Calendar: Synthetic A",
        })
      } finally {
        await plane.close()
      }
    })
  })

  it("does not read Apple calendars when EIDO_APPLE_CALENDARS is unset", async () => {
    await withGate(async (socketPath, requests) => {
      const env = {
        EIDO_DATA_DIR: join(appleDir, "data"),
        EIDO_GATE_SOCKET: socketPath,
      }
      const plane = runDataPlane(dataPlaneConfig(env), env)
      await plane.close()
      expect(requests.filter((path) => path.startsWith("/apple/"))).toEqual([])
    })
  })
})

const thingsTodo = (
  id: string,
  overrides: Partial<GateThingsTodoItem> = {}
): GateThingsTodoItem => ({
  id,
  name: `Lorem ${id}`,
  status: "open",
  notes: "",
  tags: [],
  area: null,
  project: null,
  dueDate: null,
  activationDate: null,
  modificationDate: "2026-12-01",
  creationDate: "2026-12-01",
  ...overrides,
})

describe("createThingsSyncRuntime", () => {
  function dbWithEntity(): DatabaseSync {
    const db = openDataDb(":memory:")
    db.prepare(
      `INSERT INTO entities (id, kind, name, tag, created_at)
       VALUES ('entity-default', 'personal', 'Ipsum', 'default', datetime('now'))`
    ).run()
    return db
  }
  const entities = {
    entityForAccount: () => Promise.resolve(null),
    getDefaultEntityId: () => Promise.resolve("entity-default"),
  }
  const clientOf = (listTodos: ThingsClient["listTodos"]): ThingsClient => ({
    listTodos,
    listByDeadline: () => Promise.resolve([]),
    getItem: () => Promise.reject(new Error("unused")),
    listProjects: () => Promise.resolve([]),
    listAreas: () => Promise.resolve([]),
    listTags: () => Promise.resolve([]),
  })

  it("stores the to-dos, logs counts only and signals a committed batch", async () => {
    const db = dbWithEntity()
    const logged: [string, LogFields | undefined][] = []
    let committed = 0
    await createThingsSyncRuntime({
      readEveryMs: 0,
      db,
      gate: { getConnectorHealth: () => Promise.resolve(ALL_PINNED) },
      client: clientOf(() =>
        Promise.resolve([
          thingsTodo("t-1", { name: "Secret synthetic name" }),
          thingsTodo("t-2", { dueDate: "2031-03-15" }),
        ])
      ),
      entities,
      onBatchCommitted: () => (committed += 1),
      log: (event, fields) => logged.push([event, fields]),
    }).tick()
    expect(logged).toEqual([
      [
        "things_synced",
        { fetched: "2", ingested: "2", obligations: "1", retired: "0" },
      ],
    ])
    expect(committed).toBe(1)
    expect(
      db
        .prepare(
          "SELECT todo_id, status, due_date FROM things_todo_facts ORDER BY todo_id"
        )
        .all()
    ).toEqual([
      { todo_id: "t-1", status: "open", due_date: null },
      { todo_id: "t-2", status: "open", due_date: "2031-03-15" },
    ])
    db.close()
  })

  it("stays quiet and signals nothing when no to-do changed", async () => {
    const db = dbWithEntity()
    const logged: string[] = []
    let committed = 0
    const sync = createThingsSyncRuntime({
      readEveryMs: 0,
      db,
      gate: { getConnectorHealth: () => Promise.resolve(ALL_PINNED) },
      client: clientOf(() => Promise.resolve([thingsTodo("t-1")])),
      entities,
      onBatchCommitted: () => (committed += 1),
      log: (event) => logged.push(event),
    })
    await sync.tick()
    await sync.tick()
    expect(logged).toEqual(["things_synced"])
    expect(committed).toBe(1)
    db.close()
  })

  it("signals a batch when a to-do was only retired, and logs a lookup that failed", async () => {
    const db = dbWithEntity()
    const logged: string[] = []
    let committed = 0
    let todos = [thingsTodo("t-1"), thingsTodo("t-2")]
    let getItem: ThingsClient["getItem"] = () =>
      Promise.resolve({ ...thingsTodo("t-1"), status: "canceled" })
    const sync = createThingsSyncRuntime({
      readEveryMs: 0,
      db,
      gate: { getConnectorHealth: () => Promise.resolve(ALL_PINNED) },
      client: {
        ...clientOf(() => Promise.resolve(todos)),
        getItem: (id) => getItem(id),
      },
      entities,
      onBatchCommitted: () => (committed += 1),
      log: (event) => logged.push(event),
    })
    await sync.tick()
    todos = [thingsTodo("t-2")]
    await sync.tick()
    expect(committed).toBe(2)
    expect(logged).toEqual(["things_synced", "things_synced"])
    todos = []
    getItem = () => Promise.reject(new Error("socket closed"))
    await sync.tick()
    expect(committed).toBe(2)
    expect(logged.slice(2)).toEqual(["things_lookup_failed"])
    db.close()
  })

  it("does not read Things while the gate reports the connector open", async () => {
    const db = dbWithEntity()
    const logged: string[] = []
    let reads = 0
    const sync = createThingsSyncRuntime({
      readEveryMs: 0,
      db,
      gate: {
        getConnectorHealth: () =>
          Promise.resolve([
            {
              name: "things",
              health: "open",
              consecutiveFailures: 3,
              nextAttemptAt: new Date(Date.now() + 3_600_000).toISOString(),
              lastError: "session_unavailable",
            },
          ]),
      },
      client: clientOf(() => {
        reads += 1
        return Promise.resolve([thingsTodo("t-1")])
      }),
      entities,
      log: (event) => logged.push(event),
    })
    for (let n = 0; n < 5; n++) await sync.tick()
    expect(reads).toBe(0)
    expect(logged).toEqual([])
    db.close()
  })

  it("logs a fixed reason for a failed read, never the error text, and runs one sync at a time", async () => {
    const db = dbWithEntity()
    const logged: [string, LogFields | undefined][] = []
    let reads = 0
    const sync = createThingsSyncRuntime({
      readEveryMs: 0,
      db,
      gate: { getConnectorHealth: () => Promise.resolve(ALL_PINNED) },
      client: clientOf(() => {
        reads += 1
        return Promise.reject(new Error("bridge said synthetic name"))
      }),
      entities,
      log: (event, fields) => logged.push([event, fields]),
    })
    await Promise.all([sync.tick(), sync.tick()])
    expect(reads).toBe(1)
    expect(logged).toEqual([["things_sync_failed", { reason: "run_failed" }]])
    db.close()
  })

  it("names the missing entity when nothing can own the to-dos", async () => {
    const db = openDataDb(":memory:")
    const logged: [string, LogFields | undefined][] = []
    await createThingsSyncRuntime({
      readEveryMs: 0,
      db,
      gate: { getConnectorHealth: () => Promise.resolve(ALL_PINNED) },
      client: clientOf(() => Promise.resolve([thingsTodo("t-1")])),
      entities: {
        entityForAccount: () => Promise.resolve(null),
        getDefaultEntityId: () => Promise.resolve(null),
      },
      log: (event, fields) => logged.push([event, fields]),
    }).tick()
    expect(logged).toEqual([
      ["things_sync_failed", { reason: "entity_required" }],
    ])
    db.close()
  })

  describe("when it reads", () => {
    const EVERY = 10 * 60_000
    const open = {
      name: "things",
      health: "open" as const,
      consecutiveFailures: 3,
      nextAttemptAt: "2999-01-01T00:00:00Z",
    }
    /** A runtime over a clock the test moves; `reads` counts runs that asked Things for its lists. */
    function scheduled(
      listTodos: ThingsClient["listTodos"] = () =>
        Promise.resolve([thingsTodo("t-1")])
    ) {
      const db = dbWithEntity()
      const state = {
        at: Date.parse("2026-12-01T10:00:00Z"),
        reads: 0,
        health: ALL_PINNED as Awaited<
          ReturnType<ConnectorHealthReader["getConnectorHealth"]>
        >,
      }
      const sync = createThingsSyncRuntime({
        db,
        gate: { getConnectorHealth: () => Promise.resolve(state.health) },
        client: clientOf((list) => {
          if (list === "Inbox") state.reads += 1
          return listTodos(list)
        }),
        entities,
        readEveryMs: EVERY,
        log: () => undefined,
        now: () => state.at,
      })
      const minutes = async (count: number) => {
        for (let n = 0; n < count; n++) {
          state.at += 60_000
          await sync.tick()
        }
      }
      return { db, state, sync, minutes }
    }

    it("reads at the first tick and then once every ten minutes", async () => {
      const { db, state, sync, minutes } = scheduled()
      await sync.tick()
      expect(state.reads).toBe(1)
      await minutes(9)
      expect(state.reads).toBe(1)
      await minutes(1)
      expect(state.reads).toBe(2)
      await minutes(50)
      expect(state.reads).toBe(7)
      db.close()
    })

    it("reads at the first tick after the Mac slept", async () => {
      const { db, state, sync, minutes } = scheduled()
      await sync.tick()
      await minutes(1)
      state.at += 4 * 60_000
      await sync.tick()
      expect(state.reads).toBe(2)
      db.close()
    })

    it("tries again at the next tick after a failed run and after a skipped one", async () => {
      let fail = true
      const { db, state, sync, minutes } = scheduled(() =>
        fail ? Promise.reject(new Error("away")) : Promise.resolve([])
      )
      await sync.tick()
      await minutes(1)
      expect(state.reads).toBe(2)
      state.health = [open]
      await minutes(1)
      expect(state.reads).toBe(2)
      state.health = ALL_PINNED
      fail = false
      await minutes(1)
      expect(state.reads).toBe(3)
      await minutes(5)
      expect(state.reads).toBe(3)
      db.close()
    })

    it("leaves Things alone for five times as long as a run that failed slowly", async () => {
      let answer = () => Promise.reject<GateThingsTodoItem[]>(new Error("slow"))
      const { db, state, sync, minutes } = scheduled(() => {
        state.at += 45_000
        return answer()
      })
      await sync.tick()
      expect(state.reads).toBe(1)
      await minutes(3)
      await sync.freshen(5000)
      expect(state.reads).toBe(1)
      answer = () => Promise.resolve([])
      await minutes(1)
      expect(state.reads).toBe(2)
      db.close()
    })

    it("rests no longer than until the next read is due, and not across a sleep", async () => {
      let took = 4 * 60_000
      const { db, state, sync, minutes } = scheduled(() => {
        state.at += took
        return Promise.reject(new Error("slow"))
      })
      await sync.tick()
      took = 60_000
      state.at += 60_000
      await sync.tick()
      // The gap since the last tick is a sleep, so the rest is over.
      expect(state.reads).toBe(2)
      await minutes(4)
      expect(state.reads).toBe(2)
      took = 8 * 3_600_000
      await minutes(1)
      expect(state.reads).toBe(3)
      took = 0
      await minutes(1)
      expect(state.reads).toBe(4)
      db.close()
    })

    it("does not rest when only the owner's pick was missing", async () => {
      const db = openDataDb(":memory:")
      let at = 0
      let reads = 0
      const sync = createThingsSyncRuntime({
        db,
        gate: { getConnectorHealth: () => Promise.resolve(ALL_PINNED) },
        client: clientOf(() => {
          reads += 1
          at += 20_000
          return Promise.resolve([thingsTodo("t-1")])
        }),
        entities: {
          entityForAccount: () => Promise.resolve(null),
          getDefaultEntityId: () => Promise.resolve(null),
        },
        readEveryMs: EVERY,
        log: () => undefined,
        now: () => at,
      })
      await sync.tick()
      at += 60_000
      await sync.tick()
      expect(reads).toBe(10)
      db.close()
    })

    it("reads before a question only when the last read is two minutes old", async () => {
      const { db, state, sync } = scheduled()
      await sync.tick()
      state.at += THINGS_FRESH_MS - 1
      await sync.freshen(5000)
      expect(state.reads).toBe(1)
      state.at += 1
      await sync.freshen(5000)
      expect(state.reads).toBe(2)
      db.close()
    })

    it("answers after the wait when Things is slow, and stores what it read once it ends", async () => {
      let release: (() => void) | undefined
      const { db, state, sync } = scheduled(
        () =>
          new Promise((resolve) => {
            release = () => resolve([thingsTodo("t-1")])
          })
      )
      const stored = () =>
        db.prepare("SELECT count(*) AS n FROM things_todo_facts").get()
      await sync.freshen(10)
      expect(stored()).toEqual({ n: 0 })
      let idle = false
      const ended = sync.idle().then(() => (idle = true))
      while (!idle) {
        release?.()
        await new Promise((resolve) => setImmediate(resolve))
      }
      await ended
      expect(state.reads).toBe(1)
      expect(stored()).toEqual({ n: 1 })
      db.close()
    })
  })
})

describe("createThingsSyncRuntime sync status", () => {
  const entities = {
    entityForAccount: () => Promise.resolve(null),
    getDefaultEntityId: () => Promise.resolve<string | null>("entity-default"),
  }
  const noEntities = {
    entityForAccount: () => Promise.resolve(null),
    getDefaultEntityId: () => Promise.resolve<string | null>(null),
  }
  const clientOf = (listTodos: ThingsClient["listTodos"]): ThingsClient => ({
    listTodos,
    listByDeadline: () => Promise.resolve([]),
    getItem: () => Promise.reject(new Error("unused")),
    listProjects: () => Promise.resolve([]),
    listAreas: () => Promise.resolve([]),
    listTags: () => Promise.resolve([]),
  })
  const open = {
    getConnectorHealth: () =>
      Promise.resolve([
        {
          name: "things",
          health: "open" as const,
          consecutiveFailures: 3,
          nextAttemptAt: new Date(Date.now() + 3_600_000).toISOString(),
        },
      ]),
  }

  function setup() {
    const db = openDataDb(":memory:")
    db.prepare(
      `INSERT INTO entities (id, kind, name, tag, created_at)
       VALUES ('entity-default', 'personal', 'Ipsum', 'default', datetime('now'))`
    ).run()
    const board = createSyncStatusBoard(() => new Date("2030-01-01T10:00:00Z"))
    return { db, board }
  }

  it("records a finished sync, even when nothing changed", async () => {
    const { db, board } = setup()
    await createThingsSyncRuntime({
      readEveryMs: 0,
      db,
      gate: { getConnectorHealth: () => Promise.resolve(ALL_PINNED) },
      client: clientOf(() => Promise.resolve([])),
      entities,
      syncStatus: board.recorder,
      log: () => undefined,
    }).tick()
    expect(board.list()).toEqual([
      { name: "things", outcome: "synced", at: "2030-01-01T10:00:00.000Z" },
    ])
    db.close()
  })

  it("records the missing entity as a failure with its fixed reason", async () => {
    const { db, board } = setup()
    await createThingsSyncRuntime({
      readEveryMs: 0,
      db,
      gate: { getConnectorHealth: () => Promise.resolve(ALL_PINNED) },
      client: clientOf(() => Promise.resolve([thingsTodo("t-1")])),
      entities: noEntities,
      syncStatus: board.recorder,
      log: () => undefined,
    }).tick()
    expect(board.list()).toEqual([
      {
        name: "things",
        outcome: "failed",
        at: "2030-01-01T10:00:00.000Z",
        reason: "entity_required",
      },
    ])
    db.close()
  })

  it("records any other failure as run_failed without the error text", async () => {
    const { db, board } = setup()
    await createThingsSyncRuntime({
      readEveryMs: 0,
      db,
      gate: { getConnectorHealth: () => Promise.resolve(ALL_PINNED) },
      client: clientOf(() =>
        Promise.reject(new Error("bridge said synthetic name"))
      ),
      entities,
      syncStatus: board.recorder,
      log: () => undefined,
    }).tick()
    expect(JSON.stringify(board.list())).not.toContain("synthetic name")
    expect(board.list()).toEqual([
      {
        name: "things",
        outcome: "failed",
        at: "2030-01-01T10:00:00.000Z",
        reason: "run_failed",
      },
    ])
    db.close()
  })

  it("records nothing while the gate reports the connector open", async () => {
    const { db, board } = setup()
    board.started("things", 60_000)
    await createThingsSyncRuntime({
      readEveryMs: 0,
      db,
      gate: open,
      client: clientOf(() => Promise.resolve([thingsTodo("t-1")])),
      entities,
      syncStatus: board.recorder,
      log: () => undefined,
    }).tick()
    expect(board.list()).toEqual([])
    expect(board.records()).toMatchObject([{ idle: true }])
    db.close()
  })
})

describe("runDataPlane Things sync", () => {
  let thingsDir: string
  beforeEach(() => {
    thingsDir = mkdtempSync(join(tmpdir(), "eido-things-"))
  })
  afterEach(() => {
    vi.useRealTimers()
    rmSync(thingsDir, { recursive: true, force: true })
  })

  type Health = {
    name: string
    health: string
    consecutiveFailures: number
    lastError?: string
    nextAttemptAt?: string
  }
  async function withGate(
    state: {
      todos: GateThingsTodoItem[]
      health: Health[]
      /** A new install: no entity stored, and the gate answers audit writes with this status. */
      fresh?: { auditStatus: number }
      /** How long the gate takes to answer a connector health read. */
      healthDelayMs?: number
    },
    run: (env: Record<string, string>, requests: string[]) => Promise<void>
  ): Promise<void> {
    const requests: string[] = []
    const gate = createHttpServer((request, response) => {
      const url = request.url ?? ""
      requests.push(url.split("?")[0] ?? url)
      if (url === "/audit" && state.fresh !== undefined) {
        const status = state.fresh.auditStatus
        request.resume()
        response.writeHead(status, { "content-type": "application/json" })
        response.end(
          JSON.stringify(
            status === 201 ? { seq: 1 } : { code: "internal", message: "n/a" }
          )
        )
        return
      }
      const body = url.startsWith("/connector-health")
        ? { connectors: state.health }
        : url.startsWith("/things/lists/")
          ? { items: state.todos }
          : undefined
      const answer = () => {
        response.writeHead(body === undefined ? 404 : 200, {
          "content-type": "application/json",
        })
        response.end(
          JSON.stringify(body ?? { code: "not_found", message: "not found" })
        )
      }
      if (url.startsWith("/connector-health") && state.healthDelayMs)
        setTimeout(answer, state.healthDelayMs)
      else answer()
    })
    const socketPath = join(thingsDir, "gate.sock")
    await new Promise<void>((resolve) => gate.listen(socketPath, resolve))
    const env = {
      EIDO_DATA_DIR: join(thingsDir, "data"),
      EIDO_GATE_SOCKET: socketPath,
    }
    mkdirSync(env.EIDO_DATA_DIR, { recursive: true })
    if (state.fresh === undefined) {
      const seed = openDataDb(join(env.EIDO_DATA_DIR, DATA_DB_FILE))
      seed
        .prepare(
          `INSERT INTO entities (id, kind, name, tag, created_at)
         VALUES ('entity-default', 'personal', 'Ipsum', 'ipsum', datetime('now'))`
        )
        .run()
      seed
        .prepare(
          "INSERT INTO default_entity (id, entity_id) VALUES (1, 'entity-default')"
        )
        .run()
      seed.close()
    }
    try {
      await run(env, requests)
    } finally {
      await closeStubGate(gate)
    }
  }

  const todoIds = (plane: ReturnType<typeof runDataPlane>): string[] =>
    plane.db
      .prepare("SELECT todo_id FROM things_todo_facts ORDER BY todo_id")
      .all()
      .map((row) => String(row["todo_id"]))

  it("stores the gate's to-dos when the plane starts, then every ten minutes and before a question", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] })
    // Before the day's brief is due (07:00), which reads Things once more.
    vi.setSystemTime(new Date("2026-12-24T03:00:00.000Z"))
    const state = { todos: [thingsTodo("t-1")], health: ALL_PINNED as Health[] }
    await withGate(state, async (env, requests) => {
      const inboxReads = () =>
        requests.filter((path) => path === "/things/lists/Inbox").length
      const plane = runDataPlane(dataPlaneConfig(env), env)
      try {
        await vi.waitFor(() => expect(todoIds(plane)).toEqual(["t-1"]), {
          timeout: 5000,
        })
        state.todos = [
          thingsTodo("t-1"),
          thingsTodo("t-2", { modificationDate: "2026-12-02" }),
        ]
        vi.advanceTimersByTime(5 * THINGS_TICK_INTERVAL_MS)
        await new Promise((resolve) => setTimeout(resolve, 50))
        expect(inboxReads()).toBe(1)
        vi.advanceTimersByTime(5 * THINGS_TICK_INTERVAL_MS)
        await vi.waitFor(() => expect(todoIds(plane)).toEqual(["t-1", "t-2"]), {
          timeout: 5000,
        })

        state.todos = [...state.todos, thingsTodo("t-3")]
        vi.advanceTimersByTime(THINGS_FRESH_MS)
        expect(inboxReads()).toBe(2)
        await plane.freshen()
        expect(todoIds(plane)).toEqual(["t-1", "t-2", "t-3"])
      } finally {
        await plane.close()
      }
    })
  }, 30_000)

  it("comes back for mail and bank data when their last read failed on this Mac", async () => {
    const MINUTE = 60_000
    const now = Date.now()
    // Each wait differs and is far longer than any timer the plane sets, so a delay names its
    // connector.
    const failed = (name: string, lastError: string, minutes: number) => ({
      name,
      health: "open",
      consecutiveFailures: 3,
      lastError,
      nextAttemptAt: new Date(now + minutes * MINUTE).toISOString(),
    })
    const state = {
      todos: [],
      health: [
        ...ALL_PINNED.filter(({ name }) => name === "things"),
        failed("gmail", "unreachable", 100),
        failed("proton-mail", "handshake_failed", 200),
        failed("simplefin", "unreachable", 300),
      ] as Health[],
    }
    const timers = vi.spyOn(globalThis, "setTimeout")
    await withGate(state, async (env) => {
      const full = {
        ...env,
        EIDO_GMAIL_PROXY_URL: "http://127.0.0.1:9",
        EIDO_SIMPLEFIN_PROXY_URL: "http://127.0.0.1:9",
        EIDO_PROTON_USERNAME: "assistant@example.invalid",
      }
      const plane = runDataPlane(dataPlaneConfig(full), full)
      try {
        const waits = () =>
          timers.mock.calls
            .map(([, delay]) => Math.round((delay ?? 0) / MINUTE))
            .filter((minutes) => minutes >= 90)
            .sort((a, b) => a - b)
        await vi.waitFor(() => expect(waits()).toEqual([100, 200, 300]), {
          timeout: 5000,
        })
      } finally {
        timers.mockRestore()
        await plane.close()
      }
    })
  }, 30_000)

  it("syncs when a busy gate takes longer than an app request may wait", async () => {
    // No timer fires, so only the sync that runs at start can store the to-do.
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] })
    const state = {
      todos: [thingsTodo("t-1")],
      health: ALL_PINNED as Health[],
      healthDelayMs: 2500,
    }
    await withGate(state, async (env) => {
      const plane = runDataPlane(dataPlaneConfig(env), env)
      try {
        await vi.waitFor(() => expect(todoIds(plane)).toEqual(["t-1"]), {
          timeout: 10_000,
        })
      } finally {
        await plane.close()
      }
    })
  }, 30_000)

  it("stores the first sync's to-dos on a new install, with no owner step", async () => {
    // No timer fires, so only the sync that runs at start can store them.
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] })
    const state = {
      todos: [thingsTodo("t-1")],
      health: ALL_PINNED as Health[],
      fresh: { auditStatus: 201 },
    }
    await withGate(state, async (env) => {
      const plane = runDataPlane(dataPlaneConfig(env), env)
      try {
        await vi.waitFor(() => expect(todoIds(plane)).toEqual(["t-1"]), {
          timeout: 5000,
          interval: 10,
        })
        expect(await plane.profile.listEntities()).toMatchObject([
          { kind: "personal", name: "Personal" },
        ])
      } finally {
        await plane.close()
      }
    })
  }, 30_000)

  it("tries again to create the first entity after the gate refused its audit row", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] })
    const state = {
      todos: [],
      health: ALL_PINNED as Health[],
      fresh: { auditStatus: 500 },
    }
    await withGate(state, async (env) => {
      const config = dataPlaneConfig(env)
      const plane = runDataPlane(config, env)
      try {
        await vi.waitFor(
          () =>
            expect(readFileSync(config.logPath, "utf8")).toContain(
              '"event":"first_entity_failed"'
            ),
          { timeout: 5000 }
        )
        expect(await plane.profile.listEntities()).toEqual([])
        state.fresh.auditStatus = 201
        vi.advanceTimersByTime(FIRST_ENTITY_RETRY_INTERVAL_MS)
        await vi.waitFor(
          async () =>
            expect(await plane.profile.listEntities()).toMatchObject([
              { name: "Personal" },
            ]),
          { timeout: 5000 }
        )
      } finally {
        await plane.close()
      }
    })
  }, 30_000)

  it("makes no Things request and logs no error while the gate reports the connector open", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] })
    const state = {
      todos: [thingsTodo("t-1")],
      health: [
        {
          name: "things",
          health: "open",
          consecutiveFailures: 3,
          nextAttemptAt: new Date(Date.now() + 3_600_000).toISOString(),
        },
      ],
    }
    await withGate(state, async (env, requests) => {
      const config = dataPlaneConfig(env)
      const plane = runDataPlane(config, env)
      try {
        await vi.waitFor(
          () => expect(requests).toContain("/connector-health"),
          { timeout: 5000 }
        )
        const healthChecks = (): number =>
          requests.filter((path) => path === "/connector-health").length
        for (let n = 0; n < 3; n++) {
          const before = healthChecks()
          // A tick that lands while the previous run is still finishing joins that run, so keep
          // ticking until a fresh run has asked the gate for the connector's health.
          await vi.waitFor(
            () => {
              vi.advanceTimersByTime(THINGS_TICK_INTERVAL_MS)
              expect(healthChecks()).toBeGreaterThan(before)
            },
            { timeout: 5000 }
          )
        }
        expect(todoIds(plane)).toEqual([])
      } finally {
        await plane.close()
      }
      expect(requests.filter((path) => path.startsWith("/things/"))).toEqual([])
      expect(readFileSync(config.logPath, "utf8")).not.toContain(
        "things_sync_failed"
      )
    })
  }, 30_000)
})

describe("createDriveSyncRuntime", () => {
  const cleanup: (() => void | Promise<void>)[] = []
  afterEach(async () => {
    for (const fn of cleanup.splice(0)) await fn()
  })
  const entities = {
    entityForAccount: () => Promise.resolve(null),
    getDefaultEntityId: () => Promise.resolve("entity-default"),
  }
  const healthy = { getConnectorHealth: () => Promise.resolve(ALL_PINNED) }
  async function setup(withDefaultEntity = true) {
    const fake = await fakeDrive()
    cleanup.push(fake.close)
    const db = openDataDb(":memory:")
    cleanup.push(() => db.close())
    if (withDefaultEntity)
      db.prepare(
        `INSERT INTO entities (id, kind, name, tag, created_at)
         VALUES ('entity-default', 'personal', 'Ipsum', 'default', datetime('now'))`
      ).run()
    fake.files.set("f-1", {
      id: "f-1",
      name: "Secret synthetic title",
      mimeType: "text/plain",
      text: "Lorem ipsum body",
    })
    const logged: [string, LogFields | undefined][] = []
    return {
      fake,
      db,
      logged,
      client: createDriveClient(fake.transport),
      log: (event: string, fields?: LogFields) => logged.push([event, fields]),
    }
  }
  const driveRuntime = (
    input: Omit<Parameters<typeof createDriveSyncRuntime>[0], "checkEveryMs">
  ) => createDriveSyncRuntime({ checkEveryMs: 24 * 60 * 60_000, ...input })
  const stored = (db: DatabaseSync): unknown[] =>
    db
      .prepare(
        "SELECT source_ref, entity_id FROM documents WHERE source = 'drive'"
      )
      .all()

  it("stores the files, logs counts only and hands the new documents to onIngested", async () => {
    const { db, client, log, logged } = await setup()
    const ingested: string[][] = []
    await driveRuntime({
      db,
      gate: healthy,
      client,
      entities,
      onIngested: (documents) =>
        ingested.push(documents.map((document) => document.sourceRef)),
      log,
    }).tick()
    expect(stored(db)).toEqual([
      { source_ref: "f-1", entity_id: "entity-default" },
    ])
    expect(ingested).toEqual([["f-1"]])
    expect(logged).toEqual([
      ["drive_synced", { inserted: "1", failed: "0", waiting: "0" }],
    ])
  })

  it("stays quiet and ingests nothing again when no file changed", async () => {
    const { db, client, log, logged } = await setup()
    let ingested = 0
    const sync = driveRuntime({
      db,
      gate: healthy,
      client,
      entities,
      onIngested: () => (ingested += 1),
      log,
    })
    await sync.tick()
    logged.length = 0
    await sync.tick()
    expect(logged).toEqual([])
    expect(ingested).toBe(1)
  })

  it("reads nothing from Drive while the gate reports the connector open", async () => {
    const { db, client, log, logged, fake } = await setup()
    await driveRuntime({
      db,
      gate: {
        getConnectorHealth: () =>
          Promise.resolve([
            {
              name: "drive",
              health: "open",
              consecutiveFailures: 3,
              nextAttemptAt: new Date(Date.now() + 3_600_000).toISOString(),
            },
          ]),
      },
      client,
      entities,
      log,
    }).tick()
    expect(fake.requests).toEqual([])
    expect(stored(db)).toEqual([])
    expect(logged).toEqual([])
  })

  it("defers without a request while the daily budget is spent, logs it once, and resumes", async () => {
    const { db, client, log, logged, fake } = await setup()
    let requestsToday = 5000
    const status = createSyncStatusBoard()
    const sync = driveRuntime({
      db,
      gate: {
        getConnectorHealth: () =>
          Promise.resolve([
            {
              name: "drive",
              health: "healthy",
              consecutiveFailures: 0,
              requestsToday,
              requestLimit: 5000,
            },
          ]),
      },
      client,
      entities,
      syncStatus: status.recorder,
      log,
    })
    await sync.tick()
    await sync.tick()
    expect(fake.requests).toEqual([])
    expect(logged).toEqual([["drive_sync_deferred", { reason: "daily_limit" }]])
    expect(status.list()).toEqual([])

    requestsToday = 0
    await sync.tick()
    expect(stored(db)).toEqual([
      { source_ref: "f-1", entity_id: "entity-default" },
    ])
    requestsToday = 5000
    await sync.tick()
    expect(logged.at(-1)).toEqual([
      "drive_sync_deferred",
      { reason: "daily_limit" },
    ])
  })

  /** The gate's health record for Drive with `requestsToday` of 100 requests sent. */
  const budget = (requestsToday: () => number) => ({
    getConnectorHealth: () =>
      Promise.resolve([
        {
          name: "drive",
          health: "healthy" as const,
          consecutiveFailures: 0,
          requestsToday: requestsToday(),
          requestLimit: 100,
        },
      ]),
  })

  it("keeps a fifth of the day's requests for checks, and says once that files wait", async () => {
    const { db, client, log, logged, fake } = await setup()
    let requestsToday = 80
    const sync = driveRuntime({
      db,
      gate: budget(() => requestsToday),
      client,
      entities,
      log,
    })
    await sync.tick()
    await sync.tick()
    expect(fake.requests.map(({ path }) => path)).toEqual([
      "/drive/v3/changes/startPageToken",
      "/drive/v3/files",
      "/drive/v3/changes",
    ])
    expect(logged).toEqual([
      ["drive_sync_deferred", { reason: "daily_share", waiting: "1" }],
    ])
    requestsToday = 0
    await sync.tick()
    expect(fake.downloads("f-1")).toBe(1)
  })

  it("downloads at most 20 files a tick, and no more than the day's share allows", async () => {
    const { db, client, log, fake } = await setup()
    for (let n = 2; n <= 30; n++)
      fake.files.set(`f-${String(n)}`, {
        id: `f-${String(n)}`,
        name: `Synthetic ${String(n)}`,
        mimeType: "text/plain",
        text: `Lorem ${String(n)}`,
      })
    let requestsToday = 0
    const sync = driveRuntime({
      db,
      gate: budget(() => requestsToday),
      client,
      entities,
      log,
    })
    await sync.tick()
    expect(stored(db)).toHaveLength(20)
    requestsToday = 77
    await sync.tick()
    expect(stored(db)).toHaveLength(23)
  })

  it("leaves Drive alone for 15 minutes after a check it refused", async () => {
    const { db, client, log, fake } = await setup()
    fake.failures.add("/drive/v3/changes/startPageToken?")
    let at = Date.parse("2026-12-01T08:00:00Z")
    const sync = driveRuntime({
      db,
      gate: healthy,
      client,
      entities,
      log,
      now: () => at,
    })
    await sync.tick()
    at += 15 * 60_000 - 1
    await sync.tick()
    await sync.freshen(1000)
    expect(fake.requests).toHaveLength(1)
    at += 1
    await sync.tick()
    expect(stored(db)).toHaveLength(1)
  })

  it("tries again on the next tick when it was the gate that was down", async () => {
    const { db, client, log, logged } = await setup()
    let down = true
    const sync = driveRuntime({
      db,
      gate: healthy,
      client: {
        ...client,
        startPageToken: () =>
          down
            ? Promise.reject(new DriveError("gate_unavailable"))
            : client.startPageToken(),
      },
      entities,
      log,
    })
    await sync.tick()
    expect(logged).toEqual([
      ["drive_sync_failed", { reason: "gate_unavailable" }],
    ])
    down = false
    await sync.tick()
    expect(stored(db)).toHaveLength(1)
  })

  describe("before a question", () => {
    async function checked() {
      const s = await setup()
      const clock = { at: Date.parse("2026-12-01T08:00:00Z") }
      const input = {
        db: s.db,
        gate: healthy,
        client: s.client,
        entities,
        log: s.log,
        now: () => clock.at,
      }
      await driveRuntime(input).tick()
      s.fake.requests.length = 0
      return { ...s, clock, input }
    }
    it("checks Drive when the last check is over 15 minutes old, and reads what changed", async () => {
      const { db, fake, clock, input } = await checked()
      const file = { id: "f-2", name: "Later file", mimeType: "text/plain" }
      fake.files.set("f-2", { ...file, text: "Dolor sit amet" })
      fake.changes.set("end", { files: [file], newStartPageToken: "next" })
      const sync = driveRuntime(input)
      clock.at += 15 * 60_000 - 1
      await sync.freshen(5000)
      expect(fake.requests).toEqual([])
      clock.at += 1
      await sync.freshen(5000)
      expect(stored(db)).toHaveLength(2)
    })
    it("does not hold the question longer than its wait, and finishes the check after", async () => {
      const { db, fake, clock, input } = await checked()
      const file = { id: "f-2", name: "Later file", mimeType: "text/plain" }
      fake.files.set("f-2", { ...file, text: "Dolor sit amet" })
      fake.changes.set("end", { files: [file], newStartPageToken: "next" })
      let answer: (() => void) | undefined
      const held = new Promise<void>((resolve) => (answer = resolve))
      const sync = driveRuntime({
        ...input,
        client: {
          ...input.client,
          changes: (token) => held.then(() => input.client.changes(token)),
        },
      })
      clock.at += 60 * 60_000
      await sync.freshen(10)
      expect(stored(db)).toHaveLength(1)
      answer?.()
      await sync.idle()
      expect(stored(db)).toHaveLength(2)
    })
    it("lets the question go on when the stored cursor cannot be read", async () => {
      const { db, fake, input } = await checked()
      db.exec("UPDATE cursors SET cursor = '{}' WHERE connector = 'drive'")
      await driveRuntime(input).freshen(5000)
      expect(fake.requests).toEqual([])
    })
  })

  it("defers a run the gate cuts short at the daily budget", async () => {
    const { db, log, logged } = await setup()
    await driveRuntime({
      db,
      gate: healthy,
      client: createDriveClient(() =>
        Promise.resolve(
          Response.json({ reason: "daily_limit" }, { status: 429 })
        )
      ),
      entities,
      log,
    }).tick()
    expect(logged).toEqual([["drive_sync_deferred", { reason: "daily_limit" }]])
  })

  it("logs a fixed reason when Drive fails, not the error text", async () => {
    const { db, client, log, logged, fake } = await setup()
    fake.failures.add("/drive/v3/changes/startPageToken?")
    await driveRuntime({ db, gate: healthy, client, entities, log }).tick()
    expect(logged).toEqual([["drive_sync_failed", { reason: "read_failed" }]])
  })

  it("names the missing default entity instead of a generic failure", async () => {
    const { db, client, log, logged } = await setup(false)
    await driveRuntime({
      db,
      gate: healthy,
      client,
      entities: {
        entityForAccount: () => Promise.resolve(null),
        getDefaultEntityId: () => Promise.resolve(null),
      },
      log,
    }).tick()
    expect(logged).toEqual([
      ["drive_sync_failed", { reason: "entity_required" }],
    ])
    expect(stored(db)).toEqual([])
  })

  const board = () =>
    createSyncStatusBoard(() => new Date("2030-01-01T10:00:00Z"))

  it("records a finished sync", async () => {
    const { db, client, log } = await setup()
    const status = board()
    await driveRuntime({
      db,
      gate: healthy,
      client,
      entities,
      syncStatus: status.recorder,
      log,
    }).tick()
    expect(status.list()).toEqual([
      { name: "drive", outcome: "synced", at: "2030-01-01T10:00:00.000Z" },
    ])
  })

  it("records the missing entity as a failure with its fixed reason", async () => {
    const { db, client, log } = await setup(false)
    const status = board()
    await driveRuntime({
      db,
      gate: healthy,
      client,
      entities: {
        entityForAccount: () => Promise.resolve(null),
        getDefaultEntityId: () => Promise.resolve(null),
      },
      syncStatus: status.recorder,
      log,
    }).tick()
    expect(status.list()).toEqual([
      {
        name: "drive",
        outcome: "failed",
        at: "2030-01-01T10:00:00.000Z",
        reason: "entity_required",
      },
    ])
  })

  it("records a Drive read failure as run_failed", async () => {
    const { db, client, log, fake } = await setup()
    fake.failures.add("/drive/v3/changes/startPageToken?")
    const status = board()
    await driveRuntime({
      db,
      gate: healthy,
      client,
      entities,
      syncStatus: status.recorder,
      log,
    }).tick()
    expect(status.list()).toEqual([
      {
        name: "drive",
        outcome: "failed",
        at: "2030-01-01T10:00:00.000Z",
        reason: "run_failed",
      },
    ])
  })

  it("records nothing while the gate reports the connector open", async () => {
    const { db, client, log } = await setup()
    const status = board()
    status.started("drive", 60_000)
    await driveRuntime({
      db,
      gate: {
        getConnectorHealth: () =>
          Promise.resolve([
            {
              name: "drive",
              health: "open",
              consecutiveFailures: 3,
              nextAttemptAt: new Date(Date.now() + 3_600_000).toISOString(),
            },
          ]),
      },
      client,
      entities,
      syncStatus: status.recorder,
      log,
    }).tick()
    expect(status.list()).toEqual([])
    expect(status.records()).toMatchObject([{ idle: true }])
  })

  it("runs one sync at a time when a tick arrives mid-run", async () => {
    const { db, client, log, fake } = await setup()
    const sync = driveRuntime({
      db,
      gate: healthy,
      client,
      entities,
      log,
    })
    await Promise.all([sync.tick(), sync.tick()])
    expect(
      fake.requests.filter((r) => r.path === "/drive/v3/changes/startPageToken")
    ).toHaveLength(1)
  })
})

describe("runDataPlane Drive sync", () => {
  let driveDir: string
  beforeEach(() => {
    driveDir = mkdtempSync(join(tmpdir(), "eido-drive-"))
  })
  afterEach(() => {
    vi.useRealTimers()
    rmSync(driveDir, { recursive: true, force: true })
  })

  type Health = { name: string; health: string; consecutiveFailures: number }

  /** A loopback egress proxy that answers Drive reads from a fake Drive, and a fake gate. */
  async function withPlane(
    options: { proxy: boolean; health?: Health[] },
    run: (input: {
      env: Record<string, string>
      fake: Awaited<ReturnType<typeof fakeDrive>>
      proxied: Array<{ connector: string; target: string }>
    }) => Promise<void>
  ): Promise<void> {
    const fake = await fakeDrive()
    fake.files.set("f-1", {
      id: "f-1",
      name: "Synthetic file",
      mimeType: "text/plain",
      text: "Lorem ipsum body",
    })
    const proxied: Array<{ connector: string; target: string }> = []
    const proxy = createHttpServer((request, response) => {
      const target = String(request.headers["x-eido-target"] ?? "")
      proxied.push({
        connector: String(request.headers["x-eido-connector"] ?? ""),
        target,
      })
      void fake
        .transport({ method: "GET", url: target })
        .then(async (reply) => {
          response.writeHead(reply.status, {
            "content-type": reply.headers.get("content-type") ?? "text/plain",
          })
          response.end(Buffer.from(await reply.arrayBuffer()))
        })
    })
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve))
    const address = proxy.address()
    if (address === null || typeof address === "string")
      throw new Error("missing proxy address")
    const gate = createHttpServer((request, response) => {
      const url = request.url ?? ""
      const body = url.startsWith("/connector-health")
        ? { connectors: options.health ?? ALL_PINNED }
        : undefined
      response.writeHead(body === undefined ? 404 : 200, {
        "content-type": "application/json",
      })
      response.end(
        JSON.stringify(body ?? { code: "not_found", message: "not found" })
      )
    })
    const socketPath = join(driveDir, "gate.sock")
    await new Promise<void>((resolve) => gate.listen(socketPath, resolve))
    const env: Record<string, string> = {
      EIDO_DATA_DIR: join(driveDir, "data"),
      EIDO_GATE_SOCKET: socketPath,
      ...(options.proxy
        ? { EIDO_DRIVE_PROXY_URL: `http://127.0.0.1:${address.port}` }
        : {}),
    }
    mkdirSync(env["EIDO_DATA_DIR"] ?? "", { recursive: true })
    const seed = openDataDb(join(env["EIDO_DATA_DIR"] ?? "", DATA_DB_FILE))
    seed
      .prepare(
        `INSERT INTO entities (id, kind, name, tag, created_at)
         VALUES ('entity-default', 'personal', 'Ipsum', 'ipsum', datetime('now'))`
      )
      .run()
    seed
      .prepare(
        "INSERT INTO default_entity (id, entity_id) VALUES (1, 'entity-default')"
      )
      .run()
    seed.close()
    try {
      await run({ env, fake, proxied })
    } finally {
      await closeStubGate(gate)
      await new Promise<void>((resolve) => proxy.close(() => resolve()))
      await fake.close()
    }
  }

  const driveRefs = (plane: ReturnType<typeof runDataPlane>): string[] =>
    plane.db
      .prepare(
        "SELECT source_ref FROM documents WHERE source = 'drive' ORDER BY source_ref"
      )
      .all()
      .map((row) => String(row["source_ref"]))

  it("reads Drive through the egress proxy at start, asks nothing on later ticks, and checks again before a question", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] })
    await withPlane({ proxy: true }, async ({ env, fake, proxied }) => {
      const plane = runDataPlane(dataPlaneConfig(env), env)
      try {
        await vi.waitFor(() => expect(driveRefs(plane)).toEqual(["f-1"]), {
          timeout: 5000,
        })
        expect(new Set(proxied.map((entry) => entry.connector))).toEqual(
          new Set(["drive"])
        )
        expect(
          proxied.every((entry) =>
            entry.target.startsWith("https://www.googleapis.com/drive/v3/")
          )
        ).toBe(true)
        proxied.length = 0
        for (let tick = 0; tick < 5; tick++) {
          vi.advanceTimersByTime(DRIVE_TICK_INTERVAL_MS)
          await new Promise((resolve) => setTimeout(resolve, 20))
        }
        expect(proxied).toEqual([])

        const file = { id: "f-2", name: "Later file", mimeType: "text/plain" }
        fake.files.set("f-2", { ...file, text: "Dolor sit amet" })
        fake.changes.set("end", { files: [file], newStartPageToken: "next" })
        plane.db.exec(
          `UPDATE cursors SET cursor = json_set(cursor, '$.checkedAt', '2026-01-01T00:00:00.000Z')
           WHERE connector = 'drive'`
        )
        await plane.freshen()
        expect(driveRefs(plane)).toEqual(["f-1", "f-2"])
      } finally {
        await plane.close()
      }
    })
  }, 30_000)

  it("reports Drive as an account the accounts card can assign", async () => {
    await withPlane({ proxy: true }, async ({ env }) => {
      const plane = runDataPlane(dataPlaneConfig(env), env)
      try {
        await vi.waitFor(() => expect(driveRefs(plane)).toEqual(["f-1"]), {
          timeout: 5000,
        })
        expect(plane.connectorAccounts()).toContainEqual({
          connector: "drive",
          healthName: "drive",
          accountRef: "drive",
          label: "Google Drive",
        })
      } finally {
        await plane.close()
      }
    })
  })

  it("makes no Drive request when EIDO_DRIVE_PROXY_URL is unset", async () => {
    await withPlane({ proxy: false }, async ({ env, fake, proxied }) => {
      const plane = runDataPlane(dataPlaneConfig(env), env)
      try {
        await new Promise((resolve) => setTimeout(resolve, 100))
      } finally {
        await plane.close()
      }
      expect(proxied).toEqual([])
      expect(fake.requests).toEqual([])
    })
  })

  it("makes no Drive request while the gate reports the connector open", async () => {
    await withPlane(
      {
        proxy: true,
        health: [
          {
            name: "drive",
            health: "open",
            consecutiveFailures: 3,
            nextAttemptAt: new Date(Date.now() + 3_600_000).toISOString(),
          } as Health,
        ],
      },
      async ({ env, proxied }) => {
        const config = dataPlaneConfig(env)
        const plane = runDataPlane(config, env)
        try {
          await new Promise((resolve) => setTimeout(resolve, 200))
          expect(driveRefs(plane)).toEqual([])
        } finally {
          await plane.close()
        }
        expect(proxied).toEqual([])
        expect(readFileSync(config.logPath, "utf8")).not.toContain(
          "drive_sync_failed"
        )
      }
    )
  })
})

describe("derivedRepliesConfig", () => {
  const account = (connector: string, accountRef: string) => ({
    connector,
    healthName: connector,
    accountRef,
    label: accountRef,
  })

  it("takes every Gmail and Proton Mail address once, with the starting delays", () => {
    expect(
      derivedRepliesConfig([
        account("gmail", "owner@example.com"),
        account("proton", "assistant@example.com"),
        account("gmail", "owner@example.com"),
      ])
    ).toEqual({
      me: ["owner@example.com", "assistant@example.com"],
      repliesOwed: { afterDays: 2 },
      waitingOn: { afterDays: 5 },
      excludeSenders: [],
    })
  })

  it("ignores accounts that are not a mail address", () => {
    expect(
      derivedRepliesConfig([
        account("drive", "drive"),
        account("apple-calendar", "calendar@example.com"),
        account("proton", "not-an-address"),
      ])
    ).toBeUndefined()
  })
})

describe("runDataPlane reply tracking", () => {
  const OWNER = "assistant@example.com"
  const PARTNER = "partner@example.com"
  const DAY = 86_400_000
  let replyDir: string
  beforeEach(() => {
    replyDir = mkdtempSync(join(tmpdir(), "eido-replies-"))
  })
  afterEach(() => {
    vi.useRealTimers()
    rmSync(replyDir, { recursive: true, force: true })
  })

  /** A fake gate and a data DB holding one question the owner has not answered. */
  async function withPlane(
    options: { askedDaysAgo: number; settings?: Record<string, string> },
    run: (env: Record<string, string>) => Promise<void>
  ): Promise<void> {
    const gate = createHttpServer((request, response) => {
      const found = (request.url ?? "").startsWith("/connector-health")
      response.writeHead(found ? 200 : 404, {
        "content-type": "application/json",
      })
      response.end(
        JSON.stringify(
          found
            ? { connectors: ALL_PINNED }
            : { code: "not_found", message: "no" }
        )
      )
    })
    const socketPath = join(replyDir, "gate.sock")
    await new Promise<void>((resolve) => gate.listen(socketPath, resolve))
    const env: Record<string, string> = {
      EIDO_DATA_DIR: join(replyDir, "data"),
      EIDO_GATE_SOCKET: socketPath,
      ...options.settings,
    }
    mkdirSync(env["EIDO_DATA_DIR"] ?? "", { recursive: true })
    const seed = openDataDb(join(env["EIDO_DATA_DIR"] ?? "", DATA_DB_FILE))
    seed
      .prepare(
        `INSERT INTO entities (id, kind, name, tag, created_at)
         VALUES ('entity-default', 'personal', 'Ipsum', 'ipsum', datetime('now'))`
      )
      .run()
    seed
      .prepare(
        "INSERT INTO default_entity (id, entity_id) VALUES (1, 'entity-default')"
      )
      .run()
    ingestBatch(seed, {
      connector: "proton",
      stream: "INBOX",
      nextCursor: "1",
      documents: [
        {
          sha256: "a".repeat(64),
          source: "proton",
          sourceRef: "<ask@example.com>",
          mime: "message/rfc822",
          entityId: "entity-default",
          title: "Quote",
          body: "Could you send the quote?",
          occurredAt: new Date(
            Date.now() - options.askedDaysAgo * DAY
          ).toISOString(),
          headers: {
            messageId: "<ask@example.com>",
            threadId: "ask",
            references: [],
          },
          addresses: [
            { role: "from", address: PARTNER },
            { role: "to", address: OWNER },
          ],
          mailFacts: { listUnsubscribe: false },
          mailboxId: OWNER,
        },
      ],
    })
    markSentComplete(seed, "proton")
    seed.close()
    try {
      await run(env)
    } finally {
      await closeStubGate(gate)
    }
  }

  const owed = (plane: ReturnType<typeof runDataPlane>) =>
    listObligations(plane.db).map((o) => ({
      direction: o.direction,
      party: o.party,
    }))

  it("owes a reply once afterDays has passed, with no EIDO_REPLIES_CONFIG and a configured mail account", async () => {
    await withPlane(
      { askedDaysAgo: 3, settings: { EIDO_PROTON_USERNAME: OWNER } },
      async (env) => {
        const plane = runDataPlane(dataPlaneConfig(env), env)
        try {
          await vi.waitFor(
            () =>
              expect(owed(plane)).toEqual([
                { direction: "owed", party: PARTNER },
              ]),
            { timeout: 5000 }
          )
        } finally {
          await plane.close()
        }
      }
    )
  }, 30_000)

  it("owes the reply when the triage timer ticks after afterDays, with no new sync", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] })
    await withPlane(
      { askedDaysAgo: 1, settings: { EIDO_PROTON_USERNAME: OWNER } },
      async (env) => {
        const plane = runDataPlane(dataPlaneConfig(env), env)
        try {
          await new Promise((resolve) => setTimeout(resolve, 300))
          expect(owed(plane)).toEqual([])
          vi.setSystemTime(Date.now() + 2 * DAY)
          vi.advanceTimersByTime(TRIAGE_TICK_INTERVAL_MS)
          await vi.waitFor(
            () =>
              expect(owed(plane)).toEqual([
                { direction: "owed", party: PARTNER },
              ]),
            { timeout: 5000 }
          )
        } finally {
          await plane.close()
        }
      }
    )
  }, 30_000)

  it("lets EIDO_REPLIES_CONFIG override the starting delays", async () => {
    await withPlane(
      {
        askedDaysAgo: 3,
        settings: {
          EIDO_PROTON_USERNAME: OWNER,
          EIDO_REPLIES_CONFIG: JSON.stringify({
            me: [OWNER],
            repliesOwed: { afterDays: 10 },
          }),
        },
      },
      async (env) => {
        const plane = runDataPlane(dataPlaneConfig(env), env)
        try {
          await new Promise((resolve) => setTimeout(resolve, 300))
          expect(owed(plane)).toEqual([])
        } finally {
          await plane.close()
        }
      }
    )
  }, 30_000)

  it("tracks nothing without a configured mail account", async () => {
    await withPlane({ askedDaysAgo: 3 }, async (env) => {
      const plane = runDataPlane(dataPlaneConfig(env), env)
      try {
        await new Promise((resolve) => setTimeout(resolve, 300))
        expect(owed(plane)).toEqual([])
      } finally {
        await plane.close()
      }
    })
  }, 30_000)
})

describe("runDataPlane routines", () => {
  /** A plane of an owner in New York, with its clock at `at` and only moved by the test. */
  async function served(
    at: string,
    extra: Record<string, string>,
    routineGate: FakeRoutineGate | undefined,
    run: (
      plane: ReturnType<typeof runDataPlane>,
      port: number,
      logged: () => string
    ) => Promise<void>
  ): Promise<void> {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] })
    vi.setSystemTime(new Date(at))
    const env = servedEnv(extra)
    mkdirSync(env.EIDO_DATA_DIR, { recursive: true })
    const db = openDataDb(join(env.EIDO_DATA_DIR, DATA_DB_FILE))
    const profile = createProfileStore(db, { audit: () => Promise.resolve() })
    const { id } = await profile.createEntity({
      kind: "personal",
      name: "Test Personal",
      tag: "ME",
    })
    await profile.setDefaultEntityId(id)
    await profile.updateProfile({
      timezone: NEW_YORK,
      displayName: "Ada Quill",
    })
    db.close()
    const config: DataPlaneConfig = {
      ...dataPlaneConfig(env),
      ...(routineGate === undefined ? {} : { routineGate }),
    }
    const plane = runDataPlane(config, env)
    const api = await serveSignedIn(plane, config.api)
    try {
      await run(plane, api.port, () => readFileSync(config.logPath, "utf8"))
    } finally {
      vi.useRealTimers()
      await api.close()
      await plane.close()
    }
  }

  it("makes the brief at its time also while the gate is down", async () => {
    // 06:30 in New York, half an hour before it is due.
    await served("2027-02-10T11:30:00.000Z", {}, undefined, async (plane) => {
      const briefs = () =>
        plane.db.prepare("SELECT for_date AS day FROM briefs").all()
      await plane.routines?.whenIdle()
      expect(briefs()).toEqual([])
      vi.setSystemTime(new Date("2027-02-10T12:00:00.000Z"))
      // Nothing says that the syncs have run, so it waits for them as long as it ever does.
      for (let waited = 0; waited <= HOLD_MS; waited += ROUTINE_TICK_MS) {
        expect(briefs()).toEqual([])
        vi.advanceTimersByTime(ROUTINE_TICK_MS)
        await plane.routines?.whenIdle()
      }
      expect(briefs().map((row) => row["day"])).toEqual(["2027-02-10"])
    })
  })

  it("asks the gate for what a routine changes, once, and serves what became of it", async () => {
    const gate = fakeRoutineGate(
      inForce(routine({ when: DAILY, steps: [TODO] }))
    )
    await served("2027-02-10T14:00:00.000Z", {}, gate, async (plane, port) => {
      await plane.routines?.whenIdle()
      vi.advanceTimersByTime(ROUTINE_TICK_MS)
      await plane.routines?.whenIdle()
      expect(gate.proposals).toEqual([
        expect.objectContaining({
          routineId: "rent-note",
          slot: "2027-02-10",
          step: 0,
        }),
      ])
      const { status, body } = await getJson(port, "/routines")
      expect(status).toBe(200)
      expect(body).toMatchObject({
        timezone: NEW_YORK,
        routines: [
          {
            id: "rent-note",
            history: [{ slot: "2027-02-10", steps: [{ outcome: "proposed" }] }],
          },
        ],
      })
    })
  })

  it("invariant: a step that goes wrong is logged by what kind of error it was, and never in its words", async () => {
    const gate = fakeRoutineGate(
      inForce(routine({ when: DAILY, steps: [TODO] }))
    )
    const PRIVATE = "Rent for Rowan at hill.example"
    const errors = [
      new Error(PRIVATE),
      Object.assign(new TypeError(PRIVATE), { code: "ERR_MADE_UP" }),
      PRIVATE,
    ]
    // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
    gate.propose = () => Promise.reject(errors.shift())
    await served(
      "2027-02-10T14:00:00.000Z",
      {},
      gate,
      async (plane, _port, logged) => {
        for (let tick = 1; tick < 3; tick += 1) {
          await plane.routines?.whenIdle()
          vi.advanceTimersByTime(ROUTINE_TICK_MS)
        }
        await plane.routines?.whenIdle()
        const lines = logged()
          .split("\n")
          .filter((line) => line.includes('"routine_failed"'))
          .map((line) => (JSON.parse(line) as { reason: string }).reason)
        expect(lines).toEqual(["Error", "ERR_MADE_UP", "unknown"])
        expect(logged()).not.toContain("Rowan")
      }
    )
  })

  it("invariant: a routine's question never reaches an AI outside eido", async () => {
    const model = await startStubModelServer({
      contextTokens: 8192,
      // One reply for every request, read as the search plan and then as the answer.
      replies: [
        { deltas: [JSON.stringify({ terms: ["rent"], wants: "find" })] },
      ],
    })
    const gate = fakeRoutineGate()
    try {
      await served(
        "2027-02-10T14:00:00.000Z",
        {
          EIDO_LLAMA_HOST: "127.0.0.1",
          EIDO_LLAMA_PORT: new URL(model.url).port,
        },
        gate,
        async (plane, port) => {
          await plane.routines?.whenIdle()
          const { outside } = plane
          if (outside === undefined) throw new Error("no way outside to watch")
          // The way to an outside AI that the owner's own question has.
          const opened = vi.spyOn(outside, "open")
          const [entity] = await plane.profile.listEntities()
          ingestBatch(plane.db, {
            connector: "gmail",
            stream: "INBOX",
            documents: [
              {
                sha256: "a".repeat(64),
                title: "Rent",
                source: "gmail",
                sourceRef: "gm-rent",
                mime: "message/rfc822",
                entityId: entity?.id ?? "",
                body: "The rent goes out on the fifth.",
                headers: { messageId: "rent@example.invalid" },
              },
            ],
            nextCursor: "c1",
          })
          gate.routines = [
            inForce(
              routine({
                when: DAILY,
                steps: [{ do: "ask", question: "When does the rent go out?" }],
              })
            ),
          ]
          // Nothing says that the syncs have run, so it waits for them as long as it ever does.
          for (let waited = 0; waited <= HOLD_MS; waited += ROUTINE_TICK_MS) {
            vi.advanceTimersByTime(ROUTINE_TICK_MS)
            await plane.routines?.whenIdle()
          }
          // It was answered, here.
          expect((await getJson(port, "/routines")).body).toMatchObject({
            routines: [{ history: [{ steps: [{ outcome: "done" }] }] }],
          })
          expect(JSON.stringify(model.requests)).toContain(
            "The rent goes out on the fifth."
          )
          expect(opened).not.toHaveBeenCalled()
        }
      )
    } finally {
      await model.close()
    }
  })

  it("invariant: a routine’s run saves and changes no memory, and what it made goes with the one it was written with", async () => {
    const model = await startStubModelServer({
      contextTokens: 8192,
      // One reply for every request, read as the search plan and then as the answer.
      replies: [
        { deltas: [JSON.stringify({ terms: ["rent"], wants: "find" })] },
      ],
    })
    const gate = fakeRoutineGate()
    try {
      await served(
        "2027-02-10T14:00:00.000Z",
        {
          EIDO_LLAMA_HOST: "127.0.0.1",
          EIDO_LLAMA_PORT: new URL(model.url).port,
        },
        gate,
        async (plane, port) => {
          await plane.routines?.whenIdle()
          const url = `http://127.0.0.1:${String(port)}`
          const json = { "content-type": "application/json" }
          const added = await ownerFetch(`${url}/memories`, {
            method: "POST",
            headers: json,
            body: JSON.stringify({ text: "I pay my rent by hand" }),
          })
          expect(added.ok).toBe(true)
          const [memory] = plane.memories?.list() ?? []
          const [entity] = await plane.profile.listEntities()
          ingestBatch(plane.db, {
            connector: "gmail",
            stream: "INBOX",
            documents: [
              {
                sha256: "a".repeat(64),
                title: "Rent",
                source: "gmail",
                sourceRef: "gm-rent",
                mime: "message/rfc822",
                entityId: entity?.id ?? "",
                body: "The rent goes out on the fifth.",
                headers: { messageId: "rent@example.invalid" },
              },
            ],
            nextCursor: "c1",
          })
          gate.routines = [
            inForce(
              routine({
                when: DAILY,
                steps: [
                  {
                    do: "ask",
                    question:
                      "Remember that I like tea. When does the rent go out?",
                  },
                ],
              })
            ),
          ]
          for (let waited = 0; waited <= HOLD_MS; waited += ROUTINE_TICK_MS) {
            vi.advanceTimersByTime(ROUTINE_TICK_MS)
            await plane.routines?.whenIdle()
          }
          const step = async () =>
            (
              (await getJson(port, "/routines")).body as {
                routines: { history: { steps: { answer?: string }[] }[] }[]
              }
            ).routines[0]?.history[0]?.steps[0]
          expect(await step()).toMatchObject({
            outcome: "done",
            answer: expect.any(String) as string,
          })
          expect(JSON.stringify(model.requests)).toContain(
            "I pay my rent by hand"
          )
          expect(plane.memories?.list()).toEqual([memory])

          const removed = await ownerFetch(
            `${url}/memories/${memory?.id ?? ""}`,
            {
              method: "DELETE",
              headers: json,
              body: JSON.stringify({ was: memory?.text }),
            }
          )
          expect(removed.ok).toBe(true)
          expect(await step()).toMatchObject({ outcome: "done" })
          expect(await step()).not.toHaveProperty("answer")
        }
      )
    } finally {
      await model.close()
    }
  })

  it("drafts one from a sentence in the chat on the model of this Mac, and saves none", async () => {
    const model = await startStubModelServer({
      contextTokens: 8192,
      replies: [
        {
          deltas: [
            JSON.stringify({
              routine: true,
              name: "Plants",
              when: {
                type: "time",
                time: "09:00",
                repeat: { every: "week", days: [1], step: 1 },
              },
              steps: [{ do: "todo", title: "Water the plants" }],
              alert: true,
              ends: { type: "never" },
            }),
          ],
        },
      ],
    })
    const gate = fakeRoutineGate()
    try {
      await served(
        "2027-02-10T14:00:00.000Z",
        {
          EIDO_LLAMA_HOST: "127.0.0.1",
          EIDO_LLAMA_PORT: new URL(model.url).port,
        },
        gate,
        async (plane, port) => {
          if (plane.outside === undefined)
            throw new Error("no way outside to watch")
          const opened = vi.spyOn(plane.outside, "open")
          const response = await ownerFetch(
            `http://127.0.0.1:${String(port)}/ask`,
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                question: "Every Monday at 9 add a to-do to water the plants",
              }),
            }
          )
          expect(await response.text()).toContain("Water the plants")
          expect(opened).not.toHaveBeenCalled()
          expect(gate.asked).toBe(0)
          expect((await getJson(port, "/routines")).body).toMatchObject({
            routines: [],
          })
        }
      )
    } finally {
      await model.close()
    }
  })
})
