import { readFileSync } from "node:fs"

import { describe, expect, it } from "vitest"

import {
  allowedHosts,
  buildStackConfig,
  DEFAULTS,
  defaultDirs,
  logFilePath,
  PASS_THROUGH,
  pidFilePath,
  platformOf,
  stackDirOf,
  type ConfigInput,
} from "./config.ts"
import { applyStackSettings, parseStackSettings } from "./settings.ts"

const HOST = "node.example.ts.net"

const input = (overrides: Partial<ConfigInput> = {}): ConfigInput => ({
  mode: "dev",
  platform: "darwin",
  env: {},
  home: "/home/u",
  repoRoot: "/repo",
  nodePath: "/bin/node",
  tailnetHost: HOST,
  ...overrides,
})

const byName = (config: ReturnType<typeof buildStackConfig>, name: string) => {
  const spec = config.processes.find((p) => p.name === name)
  if (spec === undefined) throw new Error(`no ${name}`)
  return spec
}

describe("allowedHosts", () => {
  it("lists loopback by address and name, the tailnet host and the host on the edge port", () => {
    expect(allowedHosts(8791, HOST, 8443)).toBe(
      `127.0.0.1:8791,localhost:8791,${HOST},${HOST}:8443`
    )
  })
})

describe("buildStackConfig", () => {
  it("starts gate, core and web in that order on the default ports", () => {
    const config = buildStackConfig(input())
    expect(config.processes.map((p) => p.name)).toEqual(["gate", "core", "web"])
    expect(config.ports).toEqual({ web: 3000, core: 8789, gate: 8791 })
    expect(config.edgePort).toBe(DEFAULTS.edgePort)
    expect(Object.values(config.ports)).not.toContain(8787)
  })

  it("keeps data, sockets and logs under the dev dirs", () => {
    const config = buildStackConfig(input())
    const stackDir = "/home/u/Library/Application Support/eido-dev"
    expect(config.stackDir).toBe(stackDir)
    expect(config.runDir).toBe(`${stackDir}/run`)
    expect(config.logDir).toBe("/home/u/Library/Logs/eido-dev")
    expect(config.gateSocket).toBe(`${stackDir}/run/gate-data-plane.sock`)
    expect(config.privateDirs).toEqual([
      stackDir,
      `${stackDir}/run`,
      `${stackDir}/gate`,
      `${stackDir}/core`,
      "/home/u/Library/Logs/eido-dev",
    ])
  })

  it("gives the gate its sockets, WebAuthn identity, empty base path and allowed hosts", () => {
    const gate = byName(buildStackConfig(input()), "gate")
    const stackDir = "/home/u/Library/Application Support/eido-dev"
    expect(gate.cwd).toBe("/repo/packages/gate")
    expect(gate.command).toBe("/bin/node")
    expect(gate.env).toEqual({
      EIDO_GATE_DATA_DIR: `${stackDir}/gate`,
      EIDO_GATE_SOCKET: `${stackDir}/run/gate-data-plane.sock`,
      EIDO_GATE_CONTROL_SOCKET: `${stackDir}/run/gate-control.sock`,
      EIDO_GATE_SUPERVISOR_SOCKET: `${stackDir}/run/supervisor/supervisor.sock`,
      EIDO_WEBAUTHN_RP_ID: HOST,
      EIDO_WEBAUTHN_ORIGIN: `https://${HOST}:8443`,
      EIDO_GOOGLE_REDIRECT_URI: `https://${HOST}:8443/api/gate/connect/google/callback`,
      EIDO_GATE_PHONE_HOST: "127.0.0.1",
      EIDO_GATE_PHONE_PORT: "8791",
      EIDO_GATE_PHONE_BASE_PATH: "",
      EIDO_GATE_PHONE_ALLOWED_HOSTS: `127.0.0.1:8791,localhost:8791,${HOST},${HOST}:8443`,
    })
    expect(gate.healthUrl).toBe("http://127.0.0.1:8791/passkey/status")
  })

  it("points core at the gate socket with an empty base path", () => {
    const core = byName(buildStackConfig(input()), "core")
    expect(core.cwd).toBe("/repo/packages/core")
    expect(core.env).toMatchObject({
      EIDO_GATE_SOCKET:
        "/home/u/Library/Application Support/eido-dev/run/gate-data-plane.sock",
      EIDO_CORE_HOST: "127.0.0.1",
      EIDO_CORE_PORT: "8789",
      EIDO_CORE_BASE_PATH: "",
      EIDO_CORE_ALLOWED_HOSTS: `127.0.0.1:8789,localhost:8789,${HOST},${HOST}:8443`,
    })
    expect(core.healthUrl).toBe("http://127.0.0.1:8789/healthz")
  })

  it("passes an explicitly selected Keychain path to the gate alone", () => {
    const config = buildStackConfig(
      input({
        env: { EIDO_GATE_KEYCHAIN_PATH: "/Users/gate/Eido.keychain-db" },
      })
    )
    expect(byName(config, "gate").env["EIDO_GATE_KEYCHAIN_PATH"]).toBe(
      "/Users/gate/Eido.keychain-db"
    )
    expect(byName(config, "core").env).not.toHaveProperty(
      "EIDO_GATE_KEYCHAIN_PATH"
    )
    expect(byName(config, "web").env).not.toHaveProperty(
      "EIDO_GATE_KEYCHAIN_PATH"
    )
  })

  it("passes the Web Push subject and window to the gate alone", () => {
    const config = buildStackConfig(
      input({
        env: {
          EIDO_PUSH_VAPID_SUBJECT: "mailto:owner@example.invalid",
          EIDO_PUSH_WINDOW_MS: "30000",
        },
      })
    )
    expect(byName(config, "gate").env).toMatchObject({
      EIDO_PUSH_VAPID_SUBJECT: "mailto:owner@example.invalid",
      EIDO_PUSH_WINDOW_MS: "30000",
    })
    for (const name of ["core", "web"] as const) {
      expect(byName(config, name).env).not.toHaveProperty(
        "EIDO_PUSH_VAPID_SUBJECT"
      )
    }
  })

  it("leaves push off when the subject is unset or empty", () => {
    const config = buildStackConfig(
      input({ env: { EIDO_PUSH_VAPID_SUBJECT: "" } })
    )
    expect(byName(config, "gate").env).not.toHaveProperty(
      "EIDO_PUSH_VAPID_SUBJECT"
    )
  })

  it("passes the profile audit rotation epoch to the gate alone", () => {
    const config = buildStackConfig(
      input({ env: { EIDO_PROFILE_AUDIT_EPOCH: "rotation_2" } })
    )
    expect(byName(config, "gate").env["EIDO_PROFILE_AUDIT_EPOCH"]).toBe(
      "rotation_2"
    )
    expect(byName(config, "core").env).not.toHaveProperty(
      "EIDO_PROFILE_AUDIT_EPOCH"
    )
    expect(byName(config, "web").env).not.toHaveProperty(
      "EIDO_PROFILE_AUDIT_EPOCH"
    )
  })

  it("never sets the Gmail or Bridge variables", () => {
    const config = buildStackConfig(input())
    const keys = config.processes.flatMap((p) => Object.keys(p.env))
    expect(keys.filter((k) => /GMAIL|BRIDGE/.test(k))).toEqual([])
  })

  it("watches gate and core and runs next dev on 127.0.0.1 in dev mode", () => {
    const config = buildStackConfig(input())
    expect(byName(config, "gate").args).toEqual([
      "--watch",
      "--disable-warning=ExperimentalWarning",
      "--import",
      "./src/ts-hooks.ts",
      "./src/main.ts",
    ])
    expect(byName(config, "core").args[0]).toBe("--watch")
    const web = byName(config, "web")
    expect(web.args).toEqual([
      "/repo/apps/web/node_modules/next/dist/bin/next",
      "dev",
      "-H",
      "127.0.0.1",
      "-p",
      "3000",
    ])
    expect(web.env).toEqual({
      EIDO_TAILNET_HOST: HOST,
      EIDO_GATE_PHONE_HOST: "127.0.0.1",
      EIDO_GATE_PHONE_PORT: "8791",
    })
    expect(web.healthUrl).toBe("http://127.0.0.1:3000/healthz")
  })

  it("tells web where the gate listens, also on a port the owner chose", () => {
    const config = buildStackConfig(
      input({ env: { EIDO_GATE_PHONE_PORT: "8792" } })
    )
    // Without it nobody can unlock: web asks the gate for the key of a session.
    expect(byName(config, "web").env).toMatchObject({
      EIDO_GATE_PHONE_HOST: "127.0.0.1",
      EIDO_GATE_PHONE_PORT: "8792",
    })
  })

  it("runs no watchers and next start in prod mode", () => {
    const config = buildStackConfig(input({ mode: "prod" }))
    for (const spec of config.processes)
      expect(spec.args).not.toContain("--watch")
    expect(byName(config, "web").args[1]).toBe("start")
    expect(byName(config, "web").readyTimeoutMs).toBeLessThan(
      byName(buildStackConfig(input()), "web").readyTimeoutMs
    )
  })

  it("builds the URL and the serve-routes flags from the edge and backend ports", () => {
    const config = buildStackConfig(input())
    expect(config.url).toBe(`https://${HOST}:8443/`)
    expect(config.serveFlags).toEqual([
      "--port",
      "8443",
      "--web-port",
      "3000",
      "--core-port",
      "8789",
      "--gate-port",
      "8791",
    ])
  })

  it("takes overrides from the environment", () => {
    const config = buildStackConfig(
      input({
        env: {
          EIDO_TAILNET_HOST: "other.example.ts.net",
          EIDO_EDGE_PORT: "9443",
          EIDO_WEB_PORT: "3001",
          EIDO_CORE_PORT: "8791",
          EIDO_GATE_PHONE_PORT: "8792",
          EIDO_STACK_DIR: "/data",
          EIDO_STACK_LOG_DIR: "/logs",
          EIDO_WEBAUTHN_ORIGIN: "https://other.example.ts.net",
          EIDO_CORE_BASE_PATH: "/api/core",
        },
      })
    )
    expect(config.tailnetHost).toBe("other.example.ts.net")
    expect(config.ports).toEqual({ web: 3001, core: 8791, gate: 8792 })
    expect(config.runDir).toBe("/data/run")
    expect(config.logDir).toBe("/logs")
    expect(config.url).toBe("https://other.example.ts.net:9443/")
    const gate = byName(config, "gate")
    expect(gate.env["EIDO_WEBAUTHN_ORIGIN"]).toBe(
      "https://other.example.ts.net"
    )
    expect(gate.env["EIDO_GATE_PHONE_ALLOWED_HOSTS"]).toContain(
      "other.example.ts.net:9443"
    )
    expect(byName(config, "core").env["EIDO_CORE_BASE_PATH"]).toBe("/api/core")
    expect(byName(config, "web").args).toContain("3001")
  })

  it("treats an empty override as unset, except for base paths", () => {
    const config = buildStackConfig(
      input({ env: { EIDO_WEB_PORT: "", EIDO_GATE_PHONE_BASE_PATH: "" } })
    )
    expect(config.ports.web).toBe(3000)
    expect(byName(config, "gate").env["EIDO_GATE_PHONE_BASE_PATH"]).toBe("")
  })

  it("drops a default HTTPS port from the origin, as browsers do", () => {
    const gate = byName(
      buildStackConfig(input({ env: { EIDO_EDGE_PORT: "443" } })),
      "gate"
    )
    expect(gate.env["EIDO_WEBAUTHN_ORIGIN"]).toBe(`https://${HOST}`)
  })

  it("refuses a host that is not a host name", () => {
    expect(() =>
      buildStackConfig(input({ tailnetHost: "evil.ts.net/x" }))
    ).toThrow(/must be a host name/)
  })

  it("refuses a bad or repeated port", () => {
    expect(() =>
      buildStackConfig(input({ env: { EIDO_WEB_PORT: "abc" } }))
    ).toThrow(/EIDO_WEB_PORT/)
    expect(() =>
      buildStackConfig(input({ env: { EIDO_WEB_PORT: "8791" } }))
    ).toThrow(/must differ/)
  })
})

describe("platformOf", () => {
  it("keeps darwin and win32 and treats every other platform as linux", () => {
    expect(platformOf("darwin")).toBe("darwin")
    expect(platformOf("win32")).toBe("win32")
    expect(platformOf("freebsd")).toBe("linux")
  })
})

describe("defaultDirs", () => {
  it("uses Application Support and Logs on macOS", () => {
    expect(defaultDirs("darwin", {}, "/home/u")).toEqual({
      stackDir: "/home/u/Library/Application Support/eido-dev",
      logDir: "/home/u/Library/Logs/eido-dev",
    })
  })

  it("uses %LOCALAPPDATA%\\eido-dev on Windows, with logs under it", () => {
    expect(
      defaultDirs(
        "win32",
        { LOCALAPPDATA: "C:\\Users\\s\\AppData\\Local" },
        "C:\\Users\\s"
      )
    ).toEqual({
      stackDir: "C:\\Users\\s\\AppData\\Local\\eido-dev",
      logDir: "C:\\Users\\s\\AppData\\Local\\eido-dev\\logs",
    })
  })

  it("falls back to the home AppData\\Local when LOCALAPPDATA is unset", () => {
    expect(defaultDirs("win32", {}, "C:\\Users\\s").stackDir).toBe(
      "C:\\Users\\s\\AppData\\Local\\eido-dev"
    )
  })

  it("uses the XDG data and state dirs on Linux, with their defaults", () => {
    expect(defaultDirs("linux", {}, "/home/u")).toEqual({
      stackDir: "/home/u/.local/share/eido-dev",
      logDir: "/home/u/.local/state/eido-dev/logs",
    })
    expect(
      defaultDirs(
        "linux",
        { XDG_DATA_HOME: "/data", XDG_STATE_HOME: "/state" },
        "/home/u"
      )
    ).toEqual({ stackDir: "/data/eido-dev", logDir: "/state/eido-dev/logs" })
  })

  it("lets EIDO_STACK_DIR move the stack dir", () => {
    expect(
      stackDirOf("win32", { EIDO_STACK_DIR: "D:\\eido" }, "C:\\Users\\s")
    ).toBe("D:\\eido")
  })
})

describe("buildStackConfig on Windows", () => {
  const windows = () =>
    buildStackConfig(
      input({
        platform: "win32",
        env: { LOCALAPPDATA: "C:\\Users\\s\\AppData\\Local" },
        home: "C:\\Users\\s",
        repoRoot: "C:\\repo",
      })
    )

  it("gives the gate named pipes, not socket files", () => {
    const config = windows()
    expect(config.gateSocket).toBe("\\\\.\\pipe\\eido-dev-gate-data-plane")
    expect(byName(config, "gate").env["EIDO_GATE_CONTROL_SOCKET"]).toBe(
      "\\\\.\\pipe\\eido-dev-gate-control"
    )
    expect(byName(config, "core").env["EIDO_GATE_SOCKET"]).toBe(
      "\\\\.\\pipe\\eido-dev-gate-data-plane"
    )
  })

  it("joins paths with backslashes", () => {
    const config = windows()
    const stackDir = "C:\\Users\\s\\AppData\\Local\\eido-dev"
    expect(byName(config, "gate").cwd).toBe("C:\\repo\\packages\\gate")
    expect(byName(config, "gate").env["EIDO_GATE_DATA_DIR"]).toBe(
      `${stackDir}\\gate`
    )
    expect(pidFilePath(config, "web")).toBe(`${stackDir}\\run\\web.pid`)
    expect(logFilePath(config, "web")).toBe(`${stackDir}\\logs\\web.log`)
  })
})

describe("settings passed through", () => {
  it.each([
    ["EIDO_HEADROOM_URL", "http://127.0.0.1:9100"],
    ["EIDO_HEADROOM_SOCKET", "/var/run/headroom.sock"],
  ])(
    "passes the Headroom setting %s only to the gate, which dials what the pf plan opens (#1076)",
    (key, value) => {
      const config = buildStackConfig(input({ env: { [key]: value } }))
      expect(byName(config, "gate").env[key]).toBe(value)
      expect(byName(config, "core").env).not.toHaveProperty(key)
      expect(byName(config, "web").env).not.toHaveProperty(key)
    }
  )

  it.each([
    ["EIDO_OP_CLI_PATH", "/opt/op"],
    ["EIDO_OP_CLI_SHA256", "a".repeat(64)],
    ["EIDO_BWS_CLI_PATH", "/opt/bws"],
    ["EIDO_BWS_CLI_SHA256", "b".repeat(64)],
    ["EIDO_BWS_SERVER_URL", "https://vault.bitwarden.eu"],
  ])(
    "passes the password manager setting %s only to the gate",
    (key, value) => {
      const config = buildStackConfig(input({ env: { [key]: value } }))
      expect(byName(config, "gate").env[key]).toBe(value)
      expect(byName(config, "core").env).not.toHaveProperty(key)
      expect(byName(config, "web").env).not.toHaveProperty(key)
    }
  )

  it.each([
    ["EIDO_ASSISTANT_RELAY_URL", "http://127.0.0.1:23927"],
    ["EIDO_ASSISTANT_SURFACES", "status,things"],
  ])(
    "passes the assistant setting %s only to the gate, which dials what the pf plan opens (#1186)",
    (key, value) => {
      const config = buildStackConfig(input({ env: { [key]: value } }))
      expect(byName(config, "gate").env[key]).toBe(value)
      expect(byName(config, "core").env).not.toHaveProperty(key)
      expect(byName(config, "web").env).not.toHaveProperty(key)
    }
  )

  it.each([
    ["EIDO_EVENTKIT_HELPER", "/home/u/bin/eido-helper"],
    ["EIDO_EVENTKIT_HELPER_SHA256", "ab".repeat(32)],
  ])("passes the EventKit setting %s only to the gate", (key, value) => {
    const config = buildStackConfig(input({ env: { [key]: value } }))
    expect(byName(config, "gate").env[key]).toBe(value)
    expect(byName(config, "core").env).not.toHaveProperty(key)
    expect(byName(config, "web").env).not.toHaveProperty(key)
    const unset = buildStackConfig(input())
    expect(byName(unset, "gate").env).not.toHaveProperty(key)
  })

  it("points the gate at the Helper's LaunchAgent socket in a private run subdir once the Helper is pinned on macOS (#1263)", () => {
    const stackDir = "/home/u/Library/Application Support/eido-dev"
    const env = { EIDO_EVENTKIT_HELPER: "/home/u/bin/eido-helper" }
    const config = buildStackConfig(input({ env }))
    expect(byName(config, "gate").env["EIDO_EVENTKIT_HELPER_SOCKET"]).toBe(
      `${stackDir}/run/eventkit-helper/helper.sock`
    )
    expect(config.privateDirs).toContain(`${stackDir}/run/eventkit-helper`)
    for (const other of [
      input(),
      input({ env, platform: "linux" }),
      input({ env: { EIDO_EVENTKIT_HELPER: "" } }),
    ]) {
      const built = buildStackConfig(other)
      expect(byName(built, "gate").env).not.toHaveProperty(
        "EIDO_EVENTKIT_HELPER_SOCKET"
      )
      expect(built.privateDirs.some((d) => d.endsWith("eventkit-helper"))).toBe(
        false
      )
    }
  })

  it("tells the gate where the installed Messages reader is, and only on the macOS login stack (#1381)", () => {
    const stackDir = "/home/u/Library/Application Support/eido-dev"
    const config = buildStackConfig({ ...input(), messagesReaderUid: 501 })
    expect(byName(config, "gate").env).toMatchObject({
      EIDO_MESSAGES_READER_SOCKET: `${stackDir}/run/messages-reader/reader.sock`,
      EIDO_MESSAGES_READER_UID: "501",
    })
    expect(byName(config, "core").env).not.toHaveProperty(
      "EIDO_MESSAGES_READER_SOCKET"
    )
    expect(config.privateDirs).toContain(`${stackDir}/run/messages-reader`)
    for (const other of [
      input(),
      { ...input({ platform: "linux" }), messagesReaderUid: 501 },
    ]) {
      const built = buildStackConfig(other)
      expect(byName(built, "gate").env).not.toHaveProperty(
        "EIDO_MESSAGES_READER_SOCKET"
      )
      expect(byName(built, "gate").env).not.toHaveProperty(
        "EIDO_MESSAGES_READER_UID"
      )
    }
  })

  it("points core at llama-server on loopback port 8080 when nothing overrides it", () => {
    const core = byName(buildStackConfig(input()), "core")
    expect(core.env["EIDO_LLAMA_HOST"]).toBe("127.0.0.1")
    expect(core.env["EIDO_LLAMA_PORT"]).toBe("8080")
  })

  it("gives core the small model's port only when a small model is set", () => {
    const smallPort = (env: Record<string, string>) =>
      byName(buildStackConfig(input({ env })), "core").env[
        "EIDO_LLAMA_SMALL_PORT"
      ]
    expect(smallPort({ EIDO_LLAMA_SMALL_MODEL: "gemma-4-e4b" })).toBe("8082")
    expect(
      smallPort({
        EIDO_LLAMA_SMALL_MODEL: "gemma-4-e4b",
        EIDO_LLAMA_SMALL_PORT: "18082",
      })
    ).toBe("18082")
    expect(smallPort({ EIDO_LLAMA_SMALL_PORT: "18082" })).toBeUndefined()
    expect(smallPort({ EIDO_LLAMA_SMALL_MODEL: "" })).toBeUndefined()
  })

  it.each([
    ["the main model's default", "8080", {}],
    ["the main model's", "8081", { EIDO_LLAMA_PORT: "8081" }],
    ["core's", "8789", {}],
    ["the egress proxy's", "8792", { EIDO_GATE_SIMPLEFIN: "1" }],
  ])("refuses %s port for the small model", (_, port, env) => {
    const settings = { ...env, EIDO_LLAMA_SMALL_PORT: port }
    expect(() =>
      buildStackConfig(
        input({
          env: { ...settings, EIDO_LLAMA_SMALL_MODEL: "gemma-4-e4b" },
        })
      )
    ).toThrow("EIDO_LLAMA_SMALL_PORT must differ")
    // With no small model nothing listens there, so the port takes part in no check.
    expect(() => buildStackConfig(input({ env: settings }))).not.toThrow()
  })

  it("gives the gate the push, Gmail, Bridge and dev vault settings, and core the llama ones", () => {
    const config = buildStackConfig(
      input({
        env: {
          EIDO_PUSH_VAPID_SUBJECT: "mailto:owner@example.invalid",
          EIDO_GOOGLE_CLIENT_ID: "google.example.invalid",
          EIDO_GMAIL_CLIENT_ID: "send.example.invalid",
          EIDO_BRIDGE_HOST: "127.0.0.1",
          EIDO_DEV_VAULT: "1",
          EIDO_GATE_VAULT_FILE: "/v/vault.json",
          EIDO_LLAMA_PORT: "8081",
        },
      })
    )
    expect(byName(config, "gate").env).toMatchObject({
      EIDO_PUSH_VAPID_SUBJECT: "mailto:owner@example.invalid",
      EIDO_GOOGLE_CLIENT_ID: "google.example.invalid",
      EIDO_GMAIL_CLIENT_ID: "send.example.invalid",
      EIDO_BRIDGE_HOST: "127.0.0.1",
      EIDO_DEV_VAULT: "1",
      EIDO_GATE_VAULT_FILE: "/v/vault.json",
    })
    expect(byName(config, "gate").env).not.toHaveProperty("EIDO_LLAMA_PORT")
    expect(byName(config, "core").env["EIDO_LLAMA_PORT"]).toBe("8081")
    expect(byName(config, "core").env).not.toHaveProperty(
      "EIDO_GOOGLE_CLIENT_ID"
    )
    expect(byName(config, "core").env).not.toHaveProperty(
      "EIDO_GMAIL_CLIENT_ID"
    )
    expect(byName(config, "web").env).not.toHaveProperty(
      "EIDO_PUSH_VAPID_SUBJECT"
    )
  })
})

describe("Proton Calendar owner address passed through (#946)", () => {
  it.each(["EIDO_PROTON_CALENDAR_OWNER_ADDRESS", "EIDO_OWNER_ADDRESS"])(
    "hands %s to the gate only",
    (key) => {
      const config = buildStackConfig(
        input({ env: { [key]: "owner@example.invalid" } })
      )
      expect(byName(config, "gate").env[key]).toBe("owner@example.invalid")
      expect(byName(config, "core").env).not.toHaveProperty(key)
      expect(byName(config, "web").env).not.toHaveProperty(key)
      expect(byName(buildStackConfig(input()), "gate").env).not.toHaveProperty(
        key
      )
    }
  )
})

describe("core settings passed through (#935)", () => {
  const CORE_SETTINGS = {
    EIDO_PROTON_USERNAME: "owner@example.invalid",
    EIDO_REPLIES_CONFIG: '{"me":["owner@example.invalid"]}',
    EIDO_TRIAGE_CONFIG: '{"perDay":3}',
    EIDO_EXTRACTION_BACKFILL_CONFIG: '{"enabled":true,"perTick":5}',
    EIDO_SIMPLEFIN_MAX_RANGE_DAYS: "30",
    EIDO_SIMPLEFIN_SYNC_TIME: "06:30",
    EIDO_CONVERSATION_DIGEST_IDLE_TTL_MINUTES: "90",
    EIDO_DIGEST_SECTION_TOKENS: "400",
    EIDO_DRIVE_CHECK_HOURS: "6",
    EIDO_THINGS_SYNC_MINUTES: "30",
  } as const

  it.each(Object.entries(CORE_SETTINGS))(
    "hands %s to core only",
    (key, value) => {
      const config = buildStackConfig(input({ env: { [key]: value } }))
      expect(byName(config, "core").env[key]).toBe(value)
      expect(byName(config, "gate").env).not.toHaveProperty(key)
      expect(byName(config, "web").env).not.toHaveProperty(key)
      expect(byName(buildStackConfig(input()), "core").env).not.toHaveProperty(
        key
      )
    }
  )

  it("leaves an empty value out of core's environment", () => {
    const config = buildStackConfig(
      input({ env: { EIDO_PROTON_USERNAME: "" } })
    )
    expect(byName(config, "core").env).not.toHaveProperty(
      "EIDO_PROTON_USERNAME"
    )
  })
})

describe("the gate's read egress proxy (#936)", () => {
  const PROXY = "http://127.0.0.1:8792"

  it("gives the gate a port and core the Gmail URL once the setup prompt's read client is set", () => {
    const config = buildStackConfig(
      input({ env: { EIDO_GMAIL_READ_CLIENT_ID: "read.example.invalid" } })
    )
    expect(config.egressPort).toBe(8792)
    expect(byName(config, "gate").env["EIDO_GATE_EGRESS_PORT"]).toBe("8792")
    expect(byName(config, "core").env["EIDO_GMAIL_PROXY_URL"]).toBe(PROXY)
    expect(byName(config, "core").env).not.toHaveProperty(
      "EIDO_SIMPLEFIN_PROXY_URL"
    )
    expect(byName(config, "gate").env).not.toHaveProperty("EIDO_GATE_SIMPLEFIN")
  })

  it.each(["EIDO_GOOGLE_CLIENT_ID", "EIDO_GMAIL_READ_CLIENT_ID"])(
    "treats %s as a Gmail read client",
    (name) => {
      const core = byName(
        buildStackConfig(input({ env: { [name]: "id.example.invalid" } })),
        "core"
      )
      expect(core.env["EIDO_GMAIL_PROXY_URL"]).toBe(PROXY)
    }
  )

  it("starts the proxy for Drive alone and gives core the Drive URL but no Gmail URL", () => {
    const config = buildStackConfig(
      input({ env: { EIDO_DRIVE_CLIENT_ID: "drive.example.invalid" } })
    )
    expect(byName(config, "gate").env["EIDO_GATE_EGRESS_PORT"]).toBe("8792")
    expect(byName(config, "core").env["EIDO_DRIVE_PROXY_URL"]).toBe(PROXY)
    expect(byName(config, "core").env).not.toHaveProperty(
      "EIDO_GMAIL_PROXY_URL"
    )
  })

  it("gives Drive to core only as the loopback proxy URL; the client id and the vault stay with the gate", () => {
    const config = buildStackConfig(
      input({
        env: {
          EIDO_DRIVE_CLIENT_ID: "drive.example.invalid",
          EIDO_GATE_VAULT_FILE: "/var/empty/vault.json",
          EIDO_DEV_VAULT: "1",
        },
      })
    )
    const gate = byName(config, "gate").env
    const core = byName(config, "core").env
    expect(gate["EIDO_DRIVE_CLIENT_ID"]).toBe("drive.example.invalid")
    expect(gate["EIDO_GATE_EGRESS_PORT"]).toBe("8792")
    expect(core["EIDO_DRIVE_PROXY_URL"]).toBe(PROXY)
    for (const name of [
      "EIDO_DRIVE_CLIENT_ID",
      "EIDO_GOOGLE_CLIENT_ID",
      "EIDO_GATE_VAULT_FILE",
      "EIDO_DEV_VAULT",
    ])
      expect(core).not.toHaveProperty(name)
  })

  it("gives core the Drive and Gmail URLs for the shared Google client, and no Drive URL for a Gmail-only read client", () => {
    const shared = byName(
      buildStackConfig(
        input({ env: { EIDO_GOOGLE_CLIENT_ID: "google.example.invalid" } })
      ),
      "core"
    ).env
    expect(shared["EIDO_DRIVE_PROXY_URL"]).toBe(PROXY)
    expect(shared["EIDO_GMAIL_PROXY_URL"]).toBe(PROXY)

    const gmailOnly = byName(
      buildStackConfig(
        input({ env: { EIDO_GMAIL_READ_CLIENT_ID: "read.example.invalid" } })
      ),
      "core"
    ).env
    expect(gmailOnly).not.toHaveProperty("EIDO_DRIVE_PROXY_URL")
  })

  it("turns SimpleFIN on in the gate and points core at the proxy", () => {
    const config = buildStackConfig(
      input({ env: { EIDO_GATE_SIMPLEFIN: "1" } })
    )
    expect(byName(config, "gate").env["EIDO_GATE_SIMPLEFIN"]).toBe("1")
    expect(byName(config, "gate").env["EIDO_GATE_EGRESS_PORT"]).toBe("8792")
    expect(byName(config, "core").env["EIDO_SIMPLEFIN_PROXY_URL"]).toBe(PROXY)
    expect(byName(config, "core").env).not.toHaveProperty(
      "EIDO_GMAIL_PROXY_URL"
    )
  })

  it("serves Gmail and SimpleFIN on one port", () => {
    const config = buildStackConfig(
      input({
        env: {
          EIDO_GMAIL_READ_CLIENT_ID: "read.example.invalid",
          EIDO_GATE_SIMPLEFIN: "1",
          EIDO_GATE_EGRESS_PORT: "9100",
        },
      })
    )
    const core = byName(config, "core").env
    expect(core["EIDO_GMAIL_PROXY_URL"]).toBe("http://127.0.0.1:9100")
    expect(core["EIDO_SIMPLEFIN_PROXY_URL"]).toBe("http://127.0.0.1:9100")
    expect(byName(config, "gate").env["EIDO_GATE_EGRESS_PORT"]).toBe("9100")
  })

  it("sets nothing without a read connector, so the gate is not given a port it refuses", () => {
    const config = buildStackConfig(
      input({
        env: { EIDO_GATE_EGRESS_PORT: "9100", EIDO_GATE_SIMPLEFIN: "0" },
      })
    )
    expect(config.egressPort).toBeUndefined()
    expect(byName(config, "gate").env).not.toHaveProperty(
      "EIDO_GATE_EGRESS_PORT"
    )
    expect(byName(config, "gate").env).not.toHaveProperty("EIDO_GATE_SIMPLEFIN")
    expect(byName(config, "core").env).not.toHaveProperty(
      "EIDO_SIMPLEFIN_PROXY_URL"
    )
  })

  it("refuses an egress port that another process listens on", () => {
    expect(() =>
      buildStackConfig(
        input({
          env: {
            EIDO_GATE_SIMPLEFIN: "1",
            EIDO_GATE_EGRESS_PORT: String(DEFAULTS.corePort),
          },
        })
      )
    ).toThrow("EIDO_GATE_EGRESS_PORT must differ")
  })

  it("refuses a malformed egress port", () => {
    expect(() =>
      buildStackConfig(
        input({
          env: { EIDO_GATE_SIMPLEFIN: "1", EIDO_GATE_EGRESS_PORT: "nope" },
        })
      )
    ).toThrow("EIDO_GATE_EGRESS_PORT")
  })
})

it("passes the role public key from stack.env to core only", () => {
  const key = "MCowBQYDK2VwAyEA11qYAYKxCrfVS/7TyWQHOg7hcvPapiMlrwIaaPcHURo="
  const config = buildStackConfig(
    input({
      env: applyStackSettings(
        {},
        parseStackSettings(`EIDO_CORE_ROLE_PUBLIC_KEY=${key}\n`)
      ),
    })
  )
  expect(byName(config, "core").env["EIDO_CORE_ROLE_PUBLIC_KEY"]).toBe(key)
  expect(byName(config, "gate").env).not.toHaveProperty(
    "EIDO_CORE_ROLE_PUBLIC_KEY"
  )
  expect(byName(config, "web").env).not.toHaveProperty(
    "EIDO_CORE_ROLE_PUBLIC_KEY"
  )
})

// Core re-runs itself with only the names in DATA_PLANE_ENV (packages/core/src/main.ts, ADR
// 0003). Every one of them needs a stack decision: the stack sets it, passes it through from
// stack.env, or leaves it out for a reason written here. The list is read from main.ts as text:
// infra may import core only through its public entry point, which does not export main.ts.
describe("DATA_PLANE_ENV against the stack", () => {
  const LEFT_OUT: Readonly<Record<string, string>> = {
    EIDO_PARSER_SOCKET:
      "names the parser broker's socket; only the split plane sets it (infra/host/plane.ts)",
    EIDO_ON_DEVICE_SOCKET:
      "names Eido Helper's inference socket; only the host plane sets it, with the helper's LaunchAgent (#1069)",
    EIDO_TRIAL:
      "makes a start a trial of a new version; only the updater sets it (ADR 0029)",
    EIDO_RUNNING_COMMIT:
      "the commit a trial answers with; only the updater sets it for core (ADR 0029)",
  }

  const dataPlaneEnv = (): string[] => {
    const text = readFileSync(
      new URL("../../packages/core/src/main.ts", import.meta.url),
      "utf8"
    )
    const body = /export const DATA_PLANE_ENV = \[([^\]]*)\] as const/.exec(
      text
    )?.[1]
    if (body === undefined)
      throw new Error("DATA_PLANE_ENV not found in main.ts")
    return [...body.matchAll(/"(EIDO_[A-Z0-9_]+)"/g)].flatMap((m) =>
      m[1] === undefined ? [] : [m[1]]
    )
  }

  const stackSetsInCore = Object.keys(
    byName(
      buildStackConfig(
        input({
          env: {
            EIDO_FILES_SYNC: "1",
            EIDO_GMAIL_READ_CLIENT_ID: "read.example.invalid",
            EIDO_DRIVE_CLIENT_ID: "drive.example.invalid",
            EIDO_GATE_SIMPLEFIN: "1",
            EIDO_LLAMA_SMALL_MODEL: "gemma-4-e4b",
          },
        })
      ),
      "core"
    ).env
  )
  const passedThrough: readonly string[] = PASS_THROUGH.core

  it.each(dataPlaneEnv())("%s has a stack decision", (name) => {
    const decisions = [
      // A default that stack.env may override (a pass-through name) is one decision, not two.
      stackSetsInCore.includes(name) && !passedThrough.includes(name),
      passedThrough.includes(name),
      name in LEFT_OUT,
    ].filter(Boolean)
    expect(
      decisions.length,
      `${name} is in DATA_PLANE_ENV: set it in infra/stack/config.ts, add it to PASS_THROUGH.core, or list it as left out with a reason`
    ).toBe(1)
  })

  it("lists no left-out name that core stopped taking", () => {
    const names = dataPlaneEnv()
    expect(
      Object.keys(LEFT_OUT).filter((name) => !names.includes(name))
    ).toEqual([])
  })

  it("passes through no name core would scrub from its environment", () => {
    const names = dataPlaneEnv()
    expect(passedThrough.filter((name) => !names.includes(name))).toEqual([])
  })
})
