import { validateStackSettings } from "@eido/schemas"
import { generateKeyPairSync } from "node:crypto"
import { describe, expect, it } from "vitest"

import {
  apiSettingProblem,
  applyStackSettings,
  formatStackSettings,
  getStackSetting,
  canMend,
  keepStartedSettings,
  mendStackSettings,
  parseStackSettings,
  readStackSettings,
  SettingsError,
  settingsToLook,
  SETTING_KEYS,
  settingProblem,
  stackSettingsPath,
  validateSettings,
  writeStackSetting,
  type FileStat,
  type SettingsFiles,
} from "./settings.ts"

const PATH = "/home/u/Library/Application Support/eido-dev/stack.env"

function disk(initial: Record<string, { text: string; mode?: number }> = {}) {
  const texts = new Map<string, string>()
  const stats = new Map<string, FileStat>()
  const dirs: string[] = []
  for (const [path, { text, mode = 0o100600 }] of Object.entries(initial)) {
    texts.set(path, text)
    stats.set(path, { isFile: true, mode, size: text.length })
  }
  const files: SettingsFiles = {
    read: (path) => texts.get(path),
    stat: (path) => stats.get(path),
    replace: (path, text) => {
      texts.set(path, text)
      stats.set(path, {
        isFile: true,
        mode: stats.get(path)?.mode ?? 0o100600,
        size: text.length,
      })
    },
    ensurePrivateDir: (path) => dirs.push(path),
  }
  return { files, texts, stats, dirs }
}

describe("stackSettingsPath", () => {
  it("lives in the stack dir, which only the environment can move", () => {
    expect(stackSettingsPath({}, "/home/u", "darwin")).toBe(PATH)
    expect(
      stackSettingsPath({ EIDO_STACK_DIR: "/srv/eido" }, "/home/u", "darwin")
    ).toBe("/srv/eido/stack.env")
  })

  it("follows the platform's stack dir", () => {
    expect(
      stackSettingsPath(
        { LOCALAPPDATA: "C:\\Users\\s\\AppData\\Local" },
        "C:\\Users\\s",
        "win32"
      )
    ).toBe("C:\\Users\\s\\AppData\\Local\\eido-dev\\stack.env")
    expect(stackSettingsPath({}, "/home/u", "linux")).toBe(
      "/home/u/.local/share/eido-dev/stack.env"
    )
  })
})

describe("settingProblem", () => {
  it("names an unknown key", () => {
    expect(settingProblem("EIDO_GMAIL_CLIENT_SECRET", "x")).toBe(
      "EIDO_GMAIL_CLIENT_SECRET is not a stack setting"
    )
  })

  it("refuses EIDO_STACK_DIR, which says where the file lives", () => {
    expect(settingProblem("EIDO_STACK_DIR", "/x")).toMatch(
      /^EIDO_STACK_DIR says where stack.env lives/
    )
  })

  it("checks ports and the VAPID subject", () => {
    expect(settingProblem("EIDO_WEB_PORT", "70000")).toMatch(/EIDO_WEB_PORT/)
    expect(settingProblem("EIDO_WEB_PORT", "3001")).toBeUndefined()
    expect(settingProblem("EIDO_GATE_EGRESS_PORT", "0")).toMatch(
      /EIDO_GATE_EGRESS_PORT/
    )
    expect(settingProblem("EIDO_GATE_EGRESS_PORT", "8792")).toBeUndefined()
    expect(settingProblem("EIDO_PUSH_VAPID_SUBJECT", "owner")).toBe(
      "EIDO_PUSH_VAPID_SUBJECT must be a mailto: address or an https: URL"
    )
    expect(
      settingProblem("EIDO_PUSH_VAPID_SUBJECT", "mailto:owner@example.invalid")
    ).toBeUndefined()
  })

  it.each([
    "http://192.0.2.1:8787",
    "https://127.0.0.1:8787",
    "http://127.0.0.1:8787/v1",
  ])(
    "refuses the Headroom URL %s, which the gate would not start with",
    (url) => {
      expect(settingProblem("EIDO_HEADROOM_URL", url)).toMatch(/loopback only/)
    }
  )

  it("checks the assistant relay settings as the gate would (#1186)", () => {
    expect(
      settingProblem("EIDO_ASSISTANT_RELAY_URL", "http://127.0.0.1:23927")
    ).toBeUndefined()
    expect(
      settingProblem("EIDO_ASSISTANT_RELAY_URL", "http://192.0.2.1:23927")
    ).toMatch(/loopback/)
    expect(
      settingProblem("EIDO_ASSISTANT_RELAY_URL", "http://127.0.0.1")
    ).toBeDefined()
    expect(
      settingProblem("EIDO_ASSISTANT_SURFACES", "status,things")
    ).toBeUndefined()
    expect(
      settingProblem("EIDO_ASSISTANT_SURFACES", "status,mail")
    ).toBeDefined()
  })

  it("accepts a loopback Headroom URL and an absolute socket, and refuses a relative one", () => {
    expect(
      settingProblem("EIDO_HEADROOM_URL", "http://127.0.0.1:9100")
    ).toBeUndefined()
    expect(
      settingProblem("EIDO_HEADROOM_SOCKET", "/var/run/headroom.sock")
    ).toBeUndefined()
    expect(settingProblem("EIDO_HEADROOM_SOCKET", "headroom.sock")).toBe(
      "EIDO_HEADROOM_SOCKET must be an absolute path"
    )
  })

  it("checks where a password manager's command connects as the gate and the pf plan would", () => {
    expect(
      settingProblem("EIDO_OP_ACCOUNT_HOST", "example.1password.eu")
    ).toBeUndefined()
    expect(settingProblem("EIDO_OP_ACCOUNT_HOST", "example.invalid")).toMatch(
      /under 1password\.com/
    )
    expect(
      settingProblem("EIDO_BWS_SERVER_URL", "https://vault.bitwarden.eu")
    ).toBeUndefined()
    expect(
      settingProblem("EIDO_BWS_SERVER_URL", "http://vault.example.invalid")
    ).toMatch(/must be https/)
    expect(settingProblem("EIDO_OP_CLI_PATH", "op")).toBe(
      "EIDO_OP_CLI_PATH must be an absolute path"
    )
  })

  it.each([
    "EIDO_OP_CLI_PATH",
    "EIDO_OP_CLI_SHA256",
    "EIDO_OP_ACCOUNT_HOST",
    "EIDO_BWS_CLI_PATH",
    "EIDO_BWS_CLI_SHA256",
    "EIDO_BWS_SERVER_URL",
  ])("keeps %s to a terminal on the Mac", (key) => {
    expect(apiSettingProblem(key, "")).toMatch(/settings endpoint/)
  })

  it("refuses a value it cannot write back on one line", () => {
    expect(settingProblem("EIDO_BRIDGE_USERNAME", "a\nb")).toBe(
      "EIDO_BRIDGE_USERNAME must be one line"
    )
    expect(settingProblem("EIDO_BRIDGE_USERNAME", `a'b"c`)).toBe(
      "EIDO_BRIDGE_USERNAME cannot hold both quote characters"
    )
    expect(settingProblem("EIDO_BRIDGE_USERNAME", String.raw`it's\new`)).toBe(
      String.raw`EIDO_BRIDGE_USERNAME cannot hold both ' and \ `.trim()
    )
    expect(settingProblem("EIDO_BRIDGE_USERNAME", "a\u0007b")).toBe(
      "EIDO_BRIDGE_USERNAME holds a control character"
    )
  })

  it.each([
    String.raw`a\nb`,
    "it's",
    'say "hi"',
    " spaced ",
    "a # b",
    "$HOME `x`",
    "a\tb",
  ])("what it takes is read back as it was: %j", (value) => {
    expect(settingProblem("EIDO_BRIDGE_USERNAME", value)).toBeUndefined()
    expect(
      parseStackSettings(formatStackSettings({ EIDO_BRIDGE_USERNAME: value }))
    ).toEqual({ EIDO_BRIDGE_USERNAME: value })
  })

  it.each(["EIDO_PROTON_CALENDAR_OWNER_ADDRESS", "EIDO_OWNER_ADDRESS"])(
    "takes one address for %s, as the gate does at its start",
    (key) => {
      expect(settingProblem(key, " owner@example.invalid ")).toBeUndefined()
      expect(settingProblem(key, "")).toBeUndefined()
      for (const bad of ["owner", "a@example.invalid, b@example.invalid"])
        expect(settingProblem(key, bad)).toBe(
          `${key} must be one email address`
        )
    }
  )

  it.each([
    ["EIDO_BRIDGE_HOST", "bridge.example.invalid"],
    ["EIDO_BRIDGE_HOST", "localhost"],
    ["EIDO_BRIDGE_HOST", "0.0.0.0"],
    ["EIDO_LLAMA_HOST", "192.168.1.5"],
  ])("refuses the non-loopback host %s=%s", (key, value) => {
    expect(settingProblem(key, value)).toMatch(/must be a loopback host/)
  })

  it.each([
    ["EIDO_BRIDGE_HOST", "127.0.0.1"],
    ["EIDO_BRIDGE_HOST", "::1"],
    ["EIDO_LLAMA_HOST", "localhost"],
    ["EIDO_LLAMA_HOST", ""],
  ])("accepts the loopback host %s=%s", (key, value) => {
    expect(settingProblem(key, value)).toBeUndefined()
  })

  it.each([
    ["EIDO_GATE_VAULT_FILE", "vault.json"],
    ["EIDO_BRIDGE_CERT_PATH", "../cert.pem"],
    ["EIDO_GATE_SOCKET", "gate.sock"],
    ["EIDO_EVENTKIT_HELPER", "helper"],
  ])("refuses the relative path %s=%s", (key, value) => {
    expect(settingProblem(key, value)).toBe(`${key} must be an absolute path`)
  })

  it.each([
    ["EIDO_GATE_VAULT_FILE", "/home/u/vault.json"],
    ["EIDO_EVENTKIT_HELPER", "/home/u/bin/eido-helper"],
    ["EIDO_GATE_VAULT_FILE", "C:\\Users\\u\\vault.json"],
  ])("accepts the absolute path %s=%s", (key, value) => {
    expect(settingProblem(key, value)).toBeUndefined()
  })

  it.each([
    ["EIDO_DEV_VAULT", "true"],
    ["EIDO_FILES_SYNC", "2"],
    ["EIDO_GATE_SIMPLEFIN", "yes"],
  ])("refuses the non-flag %s=%s", (key, value) => {
    expect(settingProblem(key, value)).toBe(`${key} must be 0 or 1`)
  })

  it("accepts a flag set to 0 or 1", () => {
    expect(settingProblem("EIDO_DEV_VAULT", "1")).toBeUndefined()
    expect(settingProblem("EIDO_FILES_SYNC", "0")).toBeUndefined()
  })

  it.each(["EIDO_DEV_VAULT", "EIDO_GATE_VAULT_FILE"])(
    "refuses %s through the settings endpoint but not in the setup writer",
    (key) => {
      const value = key === "EIDO_GATE_VAULT_FILE" ? "/home/u/vault.json" : "1"
      expect(apiSettingProblem(key, value)).toMatch(/cannot be changed through/)
      expect(settingProblem(key, value)).toBeUndefined()
    }
  )

  it("only local setup can select the executable run by the gate", () => {
    expect(
      apiSettingProblem("EIDO_EVENTKIT_HELPER", "/home/u/bin/eido-helper")
    ).toMatch(/cannot be changed through/)
    expect(
      apiSettingProblem("EIDO_EVENTKIT_HELPER_SHA256", "ab".repeat(32))
    ).toMatch(/cannot be changed through/)
    expect(
      parseStackSettings(
        `EIDO_EVENTKIT_HELPER=/home/u/bin/eido-helper\nEIDO_EVENTKIT_HELPER_SHA256=${"ab".repeat(32)}\n`
      )
    ).toEqual({
      EIDO_EVENTKIT_HELPER: "/home/u/bin/eido-helper",
      EIDO_EVENTKIT_HELPER_SHA256: "ab".repeat(32),
    })
  })

  it.each([
    ["EIDO_GATE_DATA_DIR", "/home/u/other"],
    ["EIDO_WEBAUTHN_ORIGIN", "https://other.example.com"],
    ["EIDO_WEBAUTHN_RP_ID", "other.example.com"],
    ["EIDO_TAILNET_HOST", "other.example.com"],
    ["EIDO_EDGE_PORT", "9443"],
    ["EIDO_GATE_CONTROL_SOCKET", "/home/u/other.sock"],
  ])(
    "keeps %s, which an update's signature is checked against, out of the settings endpoint",
    (key, value) => {
      expect(apiSettingProblem(key, value)).toMatch(/cannot be changed through/)
      expect(settingProblem(key, value)).toBeUndefined()
    }
  )

  it.each([
    ["EIDO_GATE_KEYCHAIN_PATH", "/home/u/other.keychain-db"],
    ["EIDO_FILE_HELPER_PATH", "/home/u/bin/eido-file-helper"],
    ["EIDO_FILE_HELPER_SHA256", "ab".repeat(32)],
    ["EIDO_LLAMA_SERVER_BIN", "/home/u/bin/llama-server"],
    ["EIDO_MODEL_LOCK", "/home/u/other.lock"],
  ])(
    "keeps %s, which says what runs or where the secrets are, out of the settings endpoint",
    (key, value) => {
      expect(apiSettingProblem(key, value)).toMatch(/cannot be changed through/)
      expect(apiSettingProblem(key, "")).toMatch(/cannot be changed through/)
      expect(settingProblem(key, value)).toBeUndefined()
    }
  )

  it("lets the settings endpoint write an ordinary key", () => {
    expect(apiSettingProblem("EIDO_WEB_PORT", "3001")).toBeUndefined()
  })

  it("accepts the llama model key written by llama use", () => {
    expect(settingProblem("EIDO_LLAMA_MODEL", "gemma-4")).toBeUndefined()
  })
})

describe("core role public key settings", () => {
  const name = "EIDO_CORE_ROLE_PUBLIC_KEY"
  const { publicKey, privateKey } = generateKeyPairSync("ed25519")
  const der = publicKey.export({ format: "der", type: "spki" })
  const key = der.toString("base64")

  it("reads the public key from local stack.env and allows an empty setting", () => {
    expect(parseStackSettings(`${name}=${key}\n`)).toEqual({ [name]: key })
    expect(settingProblem(name, "")).toBeUndefined()
  })

  it.each([
    ["garbage", "not-base64"],
    ["base64 with ignored characters", key + "!"],
    [
      "DER with trailing bytes",
      Buffer.concat([der, Buffer.of(0)]).toString("base64"),
    ],
    [
      "another key type",
      generateKeyPairSync("x25519")
        .publicKey.export({ format: "der", type: "spki" })
        .toString("base64"),
    ],
    [
      "a private key",
      privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
    ],
  ])("rejects %s in stack.env", (_kind, value) => {
    expect(() => parseStackSettings(`${name}=${value}\n`)).toThrow(
      `${name} must be a base64 Ed25519 SPKI public key`
    )
  })

  it("blocks both setting and clearing the key through the settings API", () => {
    expect(apiSettingProblem(name, key)).toMatch(/cannot be changed through/)
    expect(apiSettingProblem(name, "")).toMatch(/cannot be changed through/)
  })
})

describe("parseStackSettings", () => {
  it("reads KEY=value lines, comments and quotes", () => {
    expect(
      parseStackSettings(
        "# comment\nEIDO_GMAIL_CLIENT_ID=abc.apps.example.invalid\nEIDO_BRIDGE_SEARCH_FOLDERS='INBOX, Archive'\n"
      )
    ).toEqual({
      EIDO_GMAIL_CLIENT_ID: "abc.apps.example.invalid",
      EIDO_BRIDGE_SEARCH_FOLDERS: "INBOX, Archive",
    })
  })

  it.each([
    ["a line without a value", "EIDO_UPDATE_CHECK=1\nEIDO_WEB_PO", 2],
    ["rubbish", "\u0001\u0002x\n", 1],
    ["a quote that never ends", "\nEIDO_BRIDGE_USERNAME='someo", 2],
  ])(
    "fails on %s, which node's parser takes in silence",
    (_name, text, line) => {
      expect(() => parseStackSettings(text)).toThrow(
        `line ${line} cannot be read`
      )
    }
  )

  it("reads what people write by hand", () => {
    expect(
      parseStackSettings(
        "\uFEFF# mine\r\n\r\n  export EIDO_WEB_PORT = 3100 # moved\r\nEIDO_BRIDGE_USERNAME='a' # me\r\n"
      )
    ).toEqual({ EIDO_WEB_PORT: "3100", EIDO_BRIDGE_USERNAME: "a" })
  })

  it.each([
    [
      "names every setting it cannot read",
      "EIDO_WEB_PORT=3100\nEIDO_ASSISTANT_SURFACES='status\nEIDO_CORE_PORT=x\n",
      ["EIDO_ASSISTANT_SURFACES", "EIDO_CORE_PORT"],
    ],
    [
      "takes nothing from inside a value that ends on a later line",
      'EIDO_BRIDGE_USERNAME="x\nEIDO_DEV_VAULT=1\n"\nEIDO_WEB_PORT=3100\n',
      ["EIDO_BRIDGE_USERNAME", "EIDO_DEV_VAULT"],
    ],
    [
      "refuses text behind a closing quote",
      "EIDO_ASSISTANT_SURFACES='status',email\n",
      ["EIDO_ASSISTANT_SURFACES"],
    ],
    [
      "gives the line where no name can be shown",
      "\u0001rubbish\nnot-a-name=1\nEIDO_WEB_PORT 3100\n",
      ["line 1", "line 2", "EIDO_WEB_PORT"],
    ],
    ["refuses an empty file, which eido never writes", "", ["its end"]],
  ])("%s", (_name, text, lost) => {
    let thrown: unknown
    try {
      parseStackSettings(text)
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(SettingsError)
    expect(thrown).toMatchObject({ kind: "damaged", lost })
  })

  it("never reads a file that was cut short as one with fewer settings", () => {
    const settings = validateSettings({
      EIDO_ASSISTANT_RELAY_URL: "http://127.0.0.1:23917",
      EIDO_ASSISTANT_SURFACES: "status,calendar",
      EIDO_BRIDGE_USERNAME: "it's",
      EIDO_WEB_PORT: "3100",
    })
    const text = formatStackSettings(settings)
    const read = (length: number) => {
      try {
        return parseStackSettings(text.slice(0, length))
      } catch {
        return "refused"
      }
    }
    // Without its last newline it still says that it is whole.
    expect(read(text.length - 1)).toEqual(settings)
    for (let length = 0; length < text.length - 1; length++)
      expect([length, read(length)]).toEqual([length, "refused"])
  })

  it("fails on an unknown key, naming it", () => {
    expect(() => parseStackSettings("EIDO_BRIDGE_PASSWORD=hunter2\n")).toThrow(
      "EIDO_BRIDGE_PASSWORD is not a stack setting"
    )
  })
})

describe("formatStackSettings", () => {
  it("writes allowlist order and quotes what needs it, so it parses back", () => {
    const settings = validateSettings({
      EIDO_PUSH_VAPID_SUBJECT: "mailto:owner@example.invalid",
      EIDO_GATE_KEYCHAIN_PATH:
        "/home/u/Library/Keychains/eido/eido.keychain-db",
      EIDO_BRIDGE_SEARCH_FOLDERS: "All Mail#1",
      EIDO_BRIDGE_USERNAME: "it's",
    })
    const text = formatStackSettings(settings)
    expect(text.split("\n").slice(1, -2)).toEqual([
      "EIDO_GATE_KEYCHAIN_PATH=/home/u/Library/Keychains/eido/eido.keychain-db",
      "EIDO_PUSH_VAPID_SUBJECT=mailto:owner@example.invalid",
      'EIDO_BRIDGE_USERNAME="it\'s"',
      "EIDO_BRIDGE_SEARCH_FOLDERS='All Mail#1'",
    ])
    expect(parseStackSettings(text)).toEqual(settings)
  })
})

describe("formatStackSettings keys", () => {
  it("writes each key once, so a key in two allowlists is not duplicated", () => {
    const text = formatStackSettings({
      EIDO_PUSH_VAPID_SUBJECT: "mailto:owner@example.invalid",
      EIDO_GATE_KEYCHAIN_PATH: "/k",
    })
    expect(
      text.split("\n").filter((line) => !line.startsWith("#") && line !== "")
    ).toEqual([
      "EIDO_GATE_KEYCHAIN_PATH=/k",
      "EIDO_PUSH_VAPID_SUBJECT=mailto:owner@example.invalid",
    ])
  })
})

describe("readStackSettings", () => {
  it("is empty when there is no file", () => {
    expect(readStackSettings(disk().files, PATH, "darwin")).toEqual({})
  })

  it("refuses a file that is not mode 0600, with the fix", () => {
    const { files } = disk({
      [PATH]: { text: "EIDO_WEB_PORT=3001\n", mode: 0o100644 },
    })
    expect(() => readStackSettings(files, PATH, "darwin")).toThrow(
      `${PATH} has mode 0644, not 0600; fix with: chmod 600 '${PATH}'`
    )
  })

  it("skips the mode check on Windows, which has no mode bits (ACLs are not checked, ADR 0013)", () => {
    const { files } = disk({
      [PATH]: { text: "EIDO_WEB_PORT=3001\n", mode: 0o100666 },
    })
    expect(readStackSettings(files, PATH, "win32")).toEqual({
      EIDO_WEB_PORT: "3001",
    })
  })

  it("refuses something that is not a regular file", () => {
    const { files, stats } = disk({ [PATH]: { text: "" } })
    stats.set(PATH, { isFile: false, mode: 0o120600, size: 0 })
    expect(() => readStackSettings(files, PATH, "darwin")).toThrow(
      `${PATH} is not a regular file`
    )
  })

  it("names the file and the unknown key", () => {
    const { files } = disk({ [PATH]: { text: "EIDO_NOPE=1\n" } })
    expect(() => readStackSettings(files, PATH, "darwin")).toThrow(
      `${PATH}: EIDO_NOPE is not a stack setting`
    )
  })
})

describe("a damaged file", () => {
  const STARTED = {
    EIDO_ASSISTANT_RELAY_URL: "http://127.0.0.1:23917",
    EIDO_ASSISTANT_SURFACES: "status",
    EIDO_WEB_PORT: "3100",
  }
  /** What eido last started with, unless `kept` says that nothing is; and the file as it is now. */
  function damaged(text: string, kept = true) {
    const d = disk({ [PATH]: { text: formatStackSettings(STARTED) } })
    if (kept) keepStartedSettings(d.files, PATH, "darwin")
    d.files.replace(PATH, text)
    const out: string[] = []
    const mend = () =>
      mendStackSettings(
        {
          files: {
            ...d.files,
            setMode: (path, mode) => {
              const stat = d.stats.get(path)
              if (stat !== undefined) d.stats.set(path, { ...stat, mode })
            },
          },
          platform: "darwin",
          clock: { now: () => 7 },
          out: (line) => out.push(line),
        },
        PATH
      )
    return { ...d, out, mend }
  }

  it("is mended with what is whole in it, and the rest as when eido last started", () => {
    const text =
      "EIDO_ASSISTANT_SURFACES=status,email\nEIDO_ASSISTANT_SURFACES='status\nEIDO_UPDATE_CHECK=1\n"
    const t = damaged(text)
    const settings = {
      EIDO_ASSISTANT_SURFACES: "status",
      EIDO_UPDATE_CHECK: "1",
    }
    expect(t.mend()).toEqual({ settings, changed: "settings" })
    expect(readStackSettings(t.files, PATH, "darwin")).toEqual(settings)
    expect(t.texts.get(`${PATH}.damaged-7`)).toBe(text)
    expect(t.out).toContain(
      "As they were when eido last started: EIDO_ASSISTANT_SURFACES."
    )
    expect(t.mend().changed).toBe("nothing")
  })

  it("gets back every setting when nothing says which are gone", () => {
    const whole = formatStackSettings({ ...STARTED, EIDO_UPDATE_CHECK: "1" })
    for (const text of ["", whole.slice(0, whole.indexOf("EIDO_ASS") + 20)])
      expect(damaged(text).mend().settings).toEqual(
        expect.objectContaining(STARTED)
      )
  })

  it("says what is left out, when eido did not know it before", () => {
    const t = damaged("EIDO_WEB_PROT=3000\nEIDO_CORE_PORT='1\n")
    expect(t.mend().settings).toEqual(STARTED)
    expect(t.out).toContain(
      "Left out, as nothing is known of it: EIDO_WEB_PROT, EIDO_CORE_PORT."
    )
  })

  it.each([
    // Bytes that stand where the end of one line and the start of the next were.
    ["EIDO_ASSISTANT_RELAY_URL=http://127.0\u0000\ufffdSURFACES=status\n"],
    ["EIDO_WEB_PORT=3100EIDO_ASSISTANT_SURFACES=status\n"],
  ])("gets back a setting that another's damage took with it: %j", (text) => {
    const t = damaged(text)
    expect(t.mend().settings["EIDO_ASSISTANT_SURFACES"]).toBe("status")
    expect(t.out.join("\n")).toMatch(
      /As they were when eido last started: .*EIDO_ASSISTANT_SURFACES/
    )
  })

  it("does not say that the end of a cut file is a setting", () => {
    const t = damaged("")
    t.mend()
    expect(t.out).toContain("What you set since then may be gone with its end.")
    expect(t.out.join("\n")).not.toContain("Left out")
  })

  it("is not taken for a Mac without settings when it is gone", () => {
    const t = damaged("")
    t.texts.delete(PATH)
    t.stats.delete(PATH)
    expect(() => readStackSettings(t.files, PATH, "darwin")).toThrow(
      `${PATH} is gone`
    )
    expect(canMend(t.files, PATH, "darwin")).toBe(true)
    expect(settingsToLook(t.files, PATH, "darwin").settings).toEqual(STARTED)
    expect(t.mend()).toEqual({ settings: STARTED, changed: "settings" })
    expect(readStackSettings(t.files, PATH, "darwin")).toEqual(STARTED)
    // Nor when what it could be mended from is damaged too.
    t.texts.delete(PATH)
    t.stats.delete(PATH)
    t.files.replace(`${PATH}.last-start`, "rubbish\n")
    expect(canMend(t.files, PATH, "darwin")).toBe(false)
    expect(t.mend).toThrow(`delete '${PATH}.last-start'`)
  })

  it("stays as it is with nothing kept from a start, and the way to put it right is said", () => {
    const text = "EIDO_WEB_PORT=3100\nEIDO_ASSISTANT_SURFACES='status\n"
    const t = damaged(text, false)
    expect(canMend(t.files, PATH, "darwin")).toBe(false)
    expect(t.mend).toThrow(
      `${PATH}: EIDO_ASSISTANT_SURFACES: line 2 cannot be read. Nothing was changed`
    )
    expect(t.mend).toThrow(`open -e '${PATH}'`)
    expect([...t.texts]).toEqual([[PATH, text]])
  })

  it("does not take the place of what eido last started with", () => {
    const t = damaged("rubbish\n")
    keepStartedSettings(t.files, PATH, "darwin")
    expect(t.mend().settings).toEqual(STARTED)
  })

  it("is not mended from something that is no file, or damaged itself", () => {
    const t = damaged("rubbish\n")
    t.files.replace(`${PATH}.last-start`, "rubbish\n")
    expect(t.mend).toThrow("line 1 cannot be read")
    t.stats.set(PATH, { isFile: false, mode: 0o120600, size: 0 })
    expect(t.mend).toThrow("is not a regular file")
  })

  it("is not offered to be mended while a link is in its place", () => {
    const t = damaged("")
    expect(canMend(t.files, PATH, "darwin")).toBe(true)
    t.stats.set(PATH, { isFile: false, mode: 0o120600, size: 0 })
    expect(canMend(t.files, PATH, "darwin")).toBe(false)
    expect(t.mend).toThrow("Move what is there away")
  })

  it("is looked at with what is known, and says what is not", () => {
    const text = "EIDO_WEB_PORT=3200\nEIDO_ASSISTANT_SURFACES='x\n"
    expect(settingsToLook(damaged(text).files, PATH, "darwin")).toEqual({
      settings: { EIDO_WEB_PORT: "3200", EIDO_ASSISTANT_SURFACES: "status" },
      unknown: [],
    })
    expect(settingsToLook(damaged(text, false).files, PATH, "darwin")).toEqual({
      settings: { EIDO_WEB_PORT: "3200" },
      unknown: ["EIDO_ASSISTANT_SURFACES"],
    })
  })
})

describe("writeStackSetting", () => {
  it("sets one key and keeps the others, in a private dir", () => {
    const d = disk({ [PATH]: { text: "EIDO_WEB_PORT=3001\n" } })
    writeStackSetting(d.files, PATH, "EIDO_LLAMA_MODEL", "gemma-4", "darwin")
    expect(readStackSettings(d.files, PATH, "darwin")).toEqual({
      EIDO_WEB_PORT: "3001",
      EIDO_LLAMA_MODEL: "gemma-4",
    })
    expect(d.dirs).toEqual(["/home/u/Library/Application Support/eido-dev"])
  })

  it("removes a key set to empty", () => {
    const d = disk({ [PATH]: { text: "EIDO_WEB_PORT=3001\n" } })
    writeStackSetting(d.files, PATH, "EIDO_WEB_PORT", "", "darwin")
    expect(readStackSettings(d.files, PATH, "darwin")).toEqual({})
  })

  it("writes nothing for an invalid value", () => {
    const d = disk()
    expect(() =>
      writeStackSetting(d.files, PATH, "EIDO_CORE_PORT", "nope", "darwin")
    ).toThrow(/EIDO_CORE_PORT/)
    expect(d.texts.size).toBe(0)
  })

  it("creates the file's directory with the platform's path rules", () => {
    const d = disk()
    const path = "C:\\Users\\s\\AppData\\Local\\eido-dev\\stack.env"
    writeStackSetting(d.files, path, "EIDO_DEV_VAULT", "1", "win32")
    expect(d.dirs).toEqual(["C:\\Users\\s\\AppData\\Local\\eido-dev"])
    expect(getStackSetting(d.files, path, "EIDO_DEV_VAULT", "win32")).toBe("1")
  })
})

describe("applyStackSettings", () => {
  it("lets a variable set in the environment win over the file", () => {
    expect(
      applyStackSettings(
        { EIDO_WEB_PORT: "4000", EIDO_CORE_PORT: undefined },
        { EIDO_WEB_PORT: "3001", EIDO_CORE_PORT: "8792" }
      )
    ).toEqual({ EIDO_WEB_PORT: "4000", EIDO_CORE_PORT: "8792" })
  })
})

describe("core settings (#935)", () => {
  it.each([
    ["EIDO_PROTON_USERNAME", "owner@example.invalid"],
    [
      "EIDO_REPLIES_CONFIG",
      '{"me":["owner@example.invalid"],"excludeSenders":["^noreply@"]}',
    ],
    ["EIDO_TRIAGE_CONFIG", '{"perDay":3,"ledgerOnlyBelow":0.4}'],
    [
      "EIDO_EXTRACTION_BACKFILL_CONFIG",
      '{"enabled":true,"perTick":5,"maxAgeDays":30}',
    ],
    ["EIDO_SIMPLEFIN_MAX_RANGE_DAYS", "90"],
    ["EIDO_SIMPLEFIN_MAX_RANGE_DAYS", "1"],
    ["EIDO_SIMPLEFIN_SYNC_TIME", "6:05"],
    ["EIDO_SIMPLEFIN_SYNC_TIME", "23:59"],
    ["EIDO_CONVERSATION_DIGEST_IDLE_TTL_MINUTES", "90"],
    ["EIDO_DIGEST_SECTION_TOKENS", "400"],
    ["EIDO_DRIVE_CHECK_HOURS", "6"],
    ["EIDO_THINGS_SYNC_MINUTES", "30"],
  ])("accepts %s=%s", (key, value) => {
    expect(settingProblem(key, value)).toBeUndefined()
  })

  it.each([
    [
      "EIDO_PROTON_USERNAME",
      "owner",
      "EIDO_PROTON_USERNAME must be an address",
    ],
    [
      "EIDO_REPLIES_CONFIG",
      "/etc/replies.json",
      "EIDO_REPLIES_CONFIG must be a JSON object",
    ],
    [
      "EIDO_REPLIES_CONFIG",
      '["a"]',
      "EIDO_REPLIES_CONFIG must be a JSON object",
    ],
    ["EIDO_TRIAGE_CONFIG", "null", "EIDO_TRIAGE_CONFIG must be a JSON object"],
    [
      "EIDO_TRIAGE_CONFIG",
      "{perDay: 3}",
      "EIDO_TRIAGE_CONFIG must be a JSON object",
    ],
    [
      "EIDO_EXTRACTION_BACKFILL_CONFIG",
      "true",
      "EIDO_EXTRACTION_BACKFILL_CONFIG must be a JSON object",
    ],
    [
      "EIDO_SIMPLEFIN_MAX_RANGE_DAYS",
      "0",
      "EIDO_SIMPLEFIN_MAX_RANGE_DAYS must be an integer from 1 to 90",
    ],
    [
      "EIDO_SIMPLEFIN_MAX_RANGE_DAYS",
      "91",
      "EIDO_SIMPLEFIN_MAX_RANGE_DAYS must be an integer from 1 to 90",
    ],
    [
      "EIDO_SIMPLEFIN_MAX_RANGE_DAYS",
      "7.5",
      "EIDO_SIMPLEFIN_MAX_RANGE_DAYS must be an integer from 1 to 90",
    ],
    [
      "EIDO_SIMPLEFIN_SYNC_TIME",
      "24:00",
      "EIDO_SIMPLEFIN_SYNC_TIME must be a 24-hour time, HH:MM",
    ],
    [
      "EIDO_SIMPLEFIN_SYNC_TIME",
      "6:5",
      "EIDO_SIMPLEFIN_SYNC_TIME must be a 24-hour time, HH:MM",
    ],
    [
      "EIDO_CONVERSATION_DIGEST_IDLE_TTL_MINUTES",
      "0",
      "EIDO_CONVERSATION_DIGEST_IDLE_TTL_MINUTES must be a positive integer",
    ],
    [
      "EIDO_CONVERSATION_DIGEST_IDLE_TTL_MINUTES",
      "-5",
      "EIDO_CONVERSATION_DIGEST_IDLE_TTL_MINUTES must be a positive integer",
    ],
    [
      "EIDO_DRIVE_CHECK_HOURS",
      "0",
      "EIDO_DRIVE_CHECK_HOURS must be a positive integer",
    ],
    [
      "EIDO_THINGS_SYNC_MINUTES",
      "0.5",
      "EIDO_THINGS_SYNC_MINUTES must be a positive integer",
    ],
    [
      "EIDO_DIGEST_SECTION_TOKENS",
      "many",
      "EIDO_DIGEST_SECTION_TOKENS must be a positive integer",
    ],
    [
      "EIDO_DIGEST_SECTION_TOKENS",
      "99999999999999999999",
      "EIDO_DIGEST_SECTION_TOKENS must be a positive integer",
    ],
  ])("refuses %s=%s", (key, value, problem) => {
    expect(settingProblem(key, value)).toBe(problem)
  })

  it("accepts an empty value, which clears the key", () => {
    expect(settingProblem("EIDO_SIMPLEFIN_SYNC_TIME", "")).toBeUndefined()
    expect(settingProblem("EIDO_TRIAGE_CONFIG", "")).toBeUndefined()
  })

  it("keeps inline JSON intact through a write and a read of stack.env", () => {
    const replies =
      '{"me":["owner@example.invalid"],"excludeSenders":["^no-?reply@"]}'
    const text = formatStackSettings({
      EIDO_PROTON_USERNAME: "owner@example.invalid",
      EIDO_REPLIES_CONFIG: replies,
    })
    expect(parseStackSettings(text)).toEqual({
      EIDO_PROTON_USERNAME: "owner@example.invalid",
      EIDO_REPLIES_CONFIG: replies,
    })
  })

  it("lets the settings API write them: none is a secret or code location", () => {
    expect(
      apiSettingProblem("EIDO_PROTON_USERNAME", "owner@example.invalid")
    ).toBeUndefined()
    expect(
      apiSettingProblem("EIDO_TRIAGE_CONFIG", '{"perDay":2}')
    ).toBeUndefined()
  })
})

describe("the StackSettings schema", () => {
  // The gate checks the supervisor's reply against this schema, so a key the supervisor accepts that
  // the schema lacks would make `GET /settings/stack` fail for a stack.env that sets it.
  it("accepts every key the supervisor accepts", () => {
    // EIDO_STACK_DIR is listed but refused by the supervisor, so a file never reports it. An empty
    // value is accepted for every other key, so the filter drops that one key and no other.
    const settings = Object.fromEntries(
      SETTING_KEYS.filter((key) => settingProblem(key, "") === undefined).map(
        (key) => [key, "1"]
      )
    )
    expect(validateStackSettings({ sha256: null, settings }).ok).toBe(true)
  })

  it("refuses a key the supervisor does not accept", () => {
    expect(
      validateStackSettings({ sha256: null, settings: { EIDO_UNLISTED: "1" } })
        .ok
    ).toBe(false)
  })
})
