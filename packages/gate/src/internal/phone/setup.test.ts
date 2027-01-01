import { FEATURES, settingFields, validateGateSetup } from "@eido/schemas"
import type { Fact, GateSetup, StackSetup } from "@eido/schemas"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { GateRequest, Reply } from "../http"
import {
  SupervisorRequestError,
  SupervisorUnavailableError,
} from "../supervisor-client"
import type { SupervisorClient } from "../supervisor-client"
import { auditRows, loggedText, setup, WEBAUTHN } from "../test-fixtures"
import type { Setup } from "../test-fixtures"
import { settingsRefusal, setupRoute } from "./setup"
import type { SetupPath } from "./setup"

const MAC: StackSetup = {
  install: { platform: "darwin", plane: "single" },
  facts: [{ check: "mac.processes", code: "core-stopped" }],
  records: [
    {
      step: "things/connect",
      version: 1,
      state: "skipped",
      at: "2027-03-01T12:00:00.000Z",
    },
  ],
  repaired: [],
}
const GATE: Fact[] = [
  { check: "things.connection", code: "not-open" },
  { check: "gmail.sync", code: "failing" },
]

let s: Setup
let asked: [string, unknown][]
beforeEach(() => {
  s = setup()
  asked = []
})
afterEach(() => {
  s.cleanup()
})

function supervisor(fails?: Error): SupervisorClient {
  const answer =
    <T>(name: string, value: T) =>
    (input?: unknown): Promise<T> => {
      asked.push([name, input])
      return fails === undefined
        ? Promise.resolve(value)
        : Promise.reject(fails)
    }
  const jobs = answer("jobs", { processes: [], tasks: [] })
  return {
    jobs,
    start: jobs,
    stop: jobs,
    restart: jobs,
    models: answer("models", { active: "small", profiles: [] }),
    useModel: answer("models", { active: "small", profiles: [] }),
    fetchModel: jobs,
    settings: answer("settings", { sha256: null, settings: {} }),
    writeSettings: answer("writeSettings", { sha256: null, settings: {} }),
    loginItem: answer("loginItem", { enabled: false }),
    setLoginItem: answer("setLoginItem", { enabled: true }),
    setup: answer("setup", MAC),
    recordSetup: answer("recordSetup", MAC),
    changeSettings: answer("changeSettings", MAC),
    repair: answer("repair", MAC),
    update: answer("update", { daily: false, looking: false }),
    lookForUpdate: answer("update", { daily: false, looking: false }),
    offerUpdateAgain: answer("update", { daily: false, looking: false }),
    updateSeen: answer("update", { daily: false, looking: false }),
    startUpdate: answer("update", { daily: false, looking: false }),
  }
}

function send(
  path: SetupPath,
  body?: unknown,
  using: SupervisorClient | undefined = supervisor(),
  facts: readonly Fact[] = GATE
): Promise<Reply> {
  const request: GateRequest = {
    method: path === "/setup" ? "GET" : "POST",
    path,
    query: new URLSearchParams(),
    headers: { contentType: "application/json" },
    body: () =>
      Promise.resolve({
        ok: true,
        text: typeof body === "string" ? body : JSON.stringify(body),
      }),
  }
  return setupRoute(
    {
      db: s.db,
      policy: s.policy,
      webAuthn: WEBAUTHN,
      facts: () => Promise.resolve(facts),
      ...(using === undefined ? {} : { supervisor: using }),
    },
    path,
    request
  )
}

function page(reply: Reply): GateSetup {
  const checked = validateGateSetup(reply.body)
  if (!checked.ok) throw new Error(checked.errors.join("; "))
  return checked.value
}

const checks = (reply: Reply) => page(reply).problems.map(({ check }) => check)
const code = (reply: Reply) =>
  typeof reply.body === "object" && reply.body !== null && "code" in reply.body
    ? reply.body.code
    : undefined

describe("GET /setup", () => {
  it("puts together what the Mac, the gate and core say", async () => {
    const reply = await send("/setup")
    expect(reply.status).toBe(200)
    expect(checks(reply)).toEqual(
      expect.arrayContaining(["mac.processes", "things.connection"])
    )
    const things = page(reply).features.find(({ id }) => id === "things")
    expect(things?.steps[0]?.state).toBe("skipped")
    // Looking changes nothing and leaves no trace.
    expect(asked).toEqual([["setup", undefined]])
    expect(
      auditRows(s.db).filter(({ action }) => /setup/.test(action))
    ).toEqual([])
  })

  describe("steps that the gate and core prove", () => {
    /** A supervisor that keeps what it is told, as the Mac's file does. */
    function keeping(records: StackSetup["records"] = []) {
      let mac: StackSetup = { ...MAC, facts: [], records }
      const told: string[] = []
      const client: SupervisorClient = {
        ...supervisor(),
        setup: () => Promise.resolve(mac),
        recordSetup: ({ step, version, state }) => {
          told.push(step)
          const at = "2027-03-02T12:00:00.000Z"
          mac = {
            ...mac,
            records: [...mac.records, { step, version, state, at }],
          }
          return Promise.resolve(mac)
        },
      }
      return { client, told }
    }
    const HEALTHY: Fact[] = [{ check: "things.connection", code: "healthy" }]
    const OFF: Fact[] = [{ check: "things.connection", code: "off" }]
    const things = (reply: Reply) => ({
      state: page(reply).features.find(({ id }) => id === "things")?.steps[0]
        ?.state,
      asks: page(reply).forYou.includes("things/connect"),
    })

    it("are written down on the Mac, once", async () => {
      const mac = keeping()
      expect(
        things(await send("/setup", undefined, mac.client, HEALTHY)).state
      ).toBe("done")
      await send("/setup", undefined, mac.client, HEALTHY)
      expect(mac.told).toEqual(["things/connect"])
    })

    it("are not left to set up again when the check says no later", async () => {
      const mac = keeping()
      await send("/setup", undefined, mac.client, HEALTHY)
      expect(things(await send("/setup", undefined, mac.client, OFF))).toEqual({
        state: "todo",
        asks: false,
      })
      expect(mac.told).toEqual(["things/connect"])
    })

    it("are shown all the same when the Mac does not write them down", async () => {
      const mac = keeping()
      const client: SupervisorClient = {
        ...mac.client,
        recordSetup: () =>
          Promise.reject(new SupervisorUnavailableError("down")),
      }
      expect(things(await send("/setup", undefined, client, HEALTHY))).toEqual({
        state: "done",
        asks: false,
      })
    })
  })

  it.each([
    ["is down", new SupervisorUnavailableError("down")],
    ["answers nonsense", new SupervisorRequestError(200, "bad_response", "x")],
  ])(
    "still says what the gate knows when the supervisor %s",
    async (_, fails) => {
      const reply = await send("/setup", undefined, supervisor(fails))
      expect(reply.status).toBe(200)
      expect(checks(reply)).toContain("things.connection")
      expect(checks(reply)).not.toContain("mac.processes")
    }
  )

  it("does not hide a bug behind a supervisor that is down", async () => {
    await expect(
      send("/setup", undefined, supervisor(new TypeError("bug")))
    ).rejects.toThrow("bug")
  })
})

describe("the three changes", () => {
  const RECORD = { step: "things/connect", version: 1, state: "done" }
  const SETTINGS = {
    set: [{ key: "EIDO_GOOGLE_CLIENT_ID", value: "secret-ish-id" }],
  }
  const rows = () =>
    auditRows(s.db)
      .filter(({ action }) => action.startsWith("setup."))
      .map(({ actor, action, target }) => [actor, action, target])

  it("relays a step the person did, and answers with the new page", async () => {
    const reply = await send("/setup/records", RECORD)
    expect(reply.status).toBe(200)
    expect(page(reply).features.length).toBeGreaterThan(0)
    expect(asked).toEqual([["recordSetup", RECORD]])
    expect(rows()).toEqual([])
  })

  it("relays declared settings, and writes down which, never what", async () => {
    const set = [...SETTINGS.set, { key: "EIDO_APPLE_CALENDARS", value: "*" }]
    const reply = await send("/setup/settings", { set })
    expect(reply.status).toBe(202)
    page(reply)
    expect(asked).toEqual([["changeSettings", { set }]])
    expect(rows()).toEqual([
      ["owner", "setup.setting.changed", "EIDO_GOOGLE_CLIENT_ID"],
      ["owner", "setup.setting.changed", "EIDO_APPLE_CALENDARS"],
    ])
    expect(loggedText(s.db)).not.toContain("secret-ish")
  })

  it("relays a repair and writes it down", async () => {
    const reply = await send("/setup/repairs", { repair: "start-core" })
    expect(reply.status).toBe(202)
    expect(asked).toEqual([["repair", { repair: "start-core" }]])
    expect(rows()).toEqual([["owner", "setup.repair", "start-core"]])
  })

  it.each([
    ["/setup/records", { ...RECORD, state: "changed" }],
    ["/setup/records", "not json"],
    ["/setup/settings", { set: [] }],
    ["/setup/settings", { set: [{ key: "PATH", value: "secret-ish" }] }],
    [
      "/setup/settings",
      { set: [{ key: "EIDO_GATE_KEYCHAIN_PATH", value: "secret-ish" }] },
    ],
    ["/setup/settings", { ...SETTINGS, extra: 1 }],
    ["/setup/repairs", { repair: "rm" }],
    ["/setup/repairs", { repair: "start-core", force: true }],
  ] as const)(
    "refuses %s with %o before anyone is asked",
    async (path, body) => {
      const reply = await send(path, body)
      expect([reply.status, code(reply)]).toEqual([400, "invalid_request"])
      expect(JSON.stringify(reply.body)).not.toContain("secret-ish")
      expect(asked).toEqual([])
      expect(rows()).toEqual([])
    }
  )

  it.each([
    ["/setup/records", RECORD],
    ["/setup/settings", SETTINGS],
    ["/setup/repairs", { repair: "start-core" }],
  ] as const)(
    "says that %s cannot be done without the supervisor",
    async (path, body) => {
      for (const using of [
        undefined,
        supervisor(new SupervisorUnavailableError("down")),
      ]) {
        const reply = await setupWithout(path, body, using)
        expect([reply.status, code(reply)]).toEqual([
          503,
          "supervisor_unavailable",
        ])
      }
      // Nothing changed, so the log says nothing did.
      expect(rows()).toEqual([])
    }
  )

  const setupWithout = (
    path: SetupPath,
    body: unknown,
    using: SupervisorClient | undefined
  ) =>
    using === undefined
      ? setupRoute({ db: s.db, policy: s.policy, webAuthn: WEBAUTHN }, path, {
          method: "POST",
          path,
          query: new URLSearchParams(),
          headers: {},
          body: () => Promise.resolve({ ok: true, text: JSON.stringify(body) }),
        })
      : send(path, body, using)

  describe("leaves a row for a change", () => {
    const rows = () =>
      auditRows(s.db)
        .filter(({ action }) => action.startsWith("setup."))
        .map(({ action, target }) => `${action} ${target}`)
    const both = async (fails: Error) => {
      await send(
        "/setup/settings",
        { set: [{ key: "EIDO_FILES_SYNC", value: "1" }] },
        supervisor(fails)
      )
      await send(
        "/setup/repairs",
        { repair: "restart-core" },
        supervisor(fails)
      )
      return rows()
    }

    it.each([
      ["is lost", new SupervisorUnavailableError("no answer", true)],
      ["is none", new SupervisorRequestError(202, "bad_response", "x")],
      ["is a failure half way", new SupervisorRequestError(500, "failed", "x")],
    ])("whose answer %s", async (_name, fails) => {
      expect(await both(fails)).toEqual([
        "setup.setting.changed EIDO_FILES_SYNC",
        "setup.repair restart-core",
      ])
    })

    it.each([
      ["refused", new SupervisorRequestError(409, "busy", "x")],
      ["never heard", new SupervisorUnavailableError("not there")],
    ])("but not for one the Mac %s", async (_name, fails) => {
      expect(await both(fails)).toEqual([])
    })
  })

  it("puts off a step that is open, and never one that is done", async () => {
    const later = (records: StackSetup["records"]) => {
      const client = supervisor()
      client.setup = () => Promise.resolve({ ...MAC, records })
      return send(
        "/setup/records",
        { step: "claude/relay", version: 1, state: "skipped" },
        client,
        []
      )
    }
    const at = "2027-03-01T12:00:00.000Z"
    const done = await later([
      { step: "claude/relay", version: 1, state: "done", at },
    ])
    expect(done.status).toBe(200)
    expect(
      page(done)
        .features.find(({ id }) => id === "claude")
        ?.steps.find(({ id }) => id === "relay")?.state
    ).toBe("done")
    expect(asked).toEqual([])
    await later([])
    expect(asked.map(([name]) => name)).toEqual(["recordSetup"])
  })

  it("passes on why the Mac refused a value, for the field it was typed in", async () => {
    const why = "EIDO_PUSH_VAPID_SUBJECT must be a mailto: address"
    const refused = new SupervisorRequestError(400, "invalid_body", why)
    const reply = await send("/setup/settings", SETTINGS, supervisor(refused))
    expect([reply.status, reply.body]).toEqual([
      400,
      { code: "invalid_request", message: why },
    ])
    // Any other refusal keeps the gate's own words.
    const other = await send("/setup/records", RECORD, supervisor(refused))
    expect(JSON.stringify(other.body)).not.toContain("mailto")
  })

  it("says that a step was looked at in another version", async () => {
    const stale = new SupervisorRequestError(409, "stale_settings", "x")
    const reply = await send("/setup/records", RECORD, supervisor(stale))
    expect([reply.status, code(reply)]).toEqual([409, "invalid_request"])
  })
})

describe("settingsRefusal", () => {
  const one = (key: string, value: string) => settingsRefusal([{ key, value }])

  it("lets through exactly the settings that a step or a fix names", () => {
    const fields = settingFields(FEATURES)
    expect(fields.length).toBeGreaterThan(5)
    for (const { key, value } of fields)
      expect(one(key, value ?? "anything")).toBeUndefined()
  })

  it.each([
    ["EIDO_FILES_SYNC", "0"],
    ["EIDO_APPLE_CALENDARS", "Private"],
    ["EIDO_GATE_ALLOWED_HOSTS", "evil.example.invalid"],
    ["EIDO_GOOGLE_CLIENT_ID", "a\nEIDO_GATE_ALLOWED_HOSTS=evil"],
  ])("refuses %s=%j and does not repeat the value", (key, value) => {
    const refusal = one(key, value)
    expect(refusal).toContain(key)
    expect(refusal).not.toContain(value)
  })

  it("refuses one setting given twice", () => {
    const field = { key: "EIDO_FILES_SYNC", value: "1" }
    expect(settingsRefusal([field, field])).toBe("a setting is listed twice")
  })
})
