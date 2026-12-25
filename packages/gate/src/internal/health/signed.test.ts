import { validateSetupFacts } from "@eido/schemas"
import type {
  Fact,
  GateAuditAction,
  GateInferenceRoutes,
  GateMessagesAllowlist,
  InferenceVendor,
  PassManager,
} from "@eido/schemas"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { append } from "../audit"
import { canonicalize } from "../canonical"
import {
  prepareInferenceRoutes,
  setInferenceRoutes,
} from "../inference/assignments"
import { vendorKeyEntry } from "../inference/vendor-key"
import {
  prepareMessagesAllowlist,
  setMessagesAllowlist,
} from "../messages/allowlist"
import { MESSAGES_CONNECTOR } from "../messages/destinations"
import { CHAT_A, CHAT_B } from "../messages/fake-messages-reader.test-support"
import { passTokenKey } from "../pass/reader"
import type { PassCommandStates } from "../pass/routes"
import { passSettings } from "../pass/settings"
import { saveLinks } from "../proton-drive/links"
import { driveSettings } from "../proton-drive/settings"
import {
  controlAuthorization,
  manifest,
  setup,
  signedFileRoots,
  THINGS_OPS,
} from "../test-fixtures"
import type { Setup } from "../test-fixtures"
import { InMemoryVault } from "../vault/vault"
import type { Vault } from "../vault/vault"
import { createSeen } from "./seen"
import type { AssistantLinkState, DriveSeen, Seen } from "./seen"
import {
  claudeFacts,
  companyFacts,
  conversationFacts,
  driveFacts,
  folderFacts,
  passFacts,
  sendingFacts,
} from "./signed"
import { createStored } from "./stored"

// Noon where the test runs, so a day has the same name everywhere.
const NOW = new Date(2027, 2, 1, 12).getTime()

let s: Setup
let seen: Seen
let vault: InMemoryVault
beforeEach(() => {
  s = setup()
  seen = createSeen()
  vault = new InMemoryVault()
})
afterEach(() => {
  s.cleanup()
})

/** The codes by check; also checks that the page would take the facts as they are. */
function codes(facts: readonly Fact[]): Record<string, string> {
  expect(validateSetupFacts({ facts }).ok).toBe(true)
  return Object.fromEntries(
    facts.map(({ check, code, detail }) => [
      check,
      detail === undefined ? code : `${code} (${detail})`,
    ])
  )
}

/** What the owner signed no longer matches its signature. */
const tamper = (table: string) =>
  s.db.prepare(`UPDATE ${table} SET payload_hash = ?`).run("0".repeat(64))

const locked: Vault = {
  get: () => Promise.reject(new Error("locked")),
  set: () => Promise.resolve(),
  delete: () => Promise.resolve(),
}

describe("folderFacts", () => {
  const folder = (id: string, ino: string) => ({
    id,
    root: {
      path: `/synthetic/private-${id}`,
      dev: "1",
      ino,
      trashDir: ".eido-trash",
    },
  })
  const pick = () =>
    signedFileRoots(s.db, {
      roots: [folder("docs", "10"), folder("notes", "11")],
    })

  it("says nothing is picked before the owner picks a folder", () => {
    expect(codes(folderFacts(s.db, seen, true))).toEqual({
      "files.folders": "none",
      "files.connection": "off",
    })
  })

  it("counts the folders and never names one", async () => {
    await pick()
    const facts = folderFacts(s.db, seen, true)
    expect(codes(facts)).toEqual({
      "files.folders": "some (2)",
      "files.connection": "healthy",
    })
    expect(JSON.stringify(facts)).not.toContain("private")
    expect(codes(folderFacts(s.db, seen, false))).toEqual({
      "files.folders": "some (2)",
      "files.connection": "off",
    })
  })

  it.each([
    ["moved", { "files.folders": "moved", "files.connection": "healthy" }],
    ["refused", { "files.folders": "some (2)", "files.connection": "refused" }],
    [
      "no_answer",
      { "files.folders": "some (2)", "files.connection": "retrying" },
    ],
  ] as const)(
    "says what one folder's last read found: %s",
    async (last, said) => {
      await pick()
      seen.folders.set("docs", "ok")
      seen.folders.set("notes", last)
      expect(codes(folderFacts(s.db, seen, true))).toEqual(said)
    }
  )

  it("forgets how a folder went that is no longer picked", async () => {
    await pick()
    seen.folders.set("gone", "refused")
    expect(codes(folderFacts(s.db, seen, true))["files.connection"]).toBe(
      "healthy"
    )
  })

  it("says when the list does not match its signature", async () => {
    await pick()
    tamper("approved_file_roots")
    expect(codes(folderFacts(s.db, seen, true))).toEqual({
      "files.folders": "unsigned",
    })
  })
})

describe("conversationFacts", () => {
  const pick = (
    conversations: string[],
    rule: Pick<GateMessagesAllowlist, "everyoneWrittenTo"> = {}
  ) => {
    const choice = { conversations, ...rule }
    const prepared = prepareMessagesAllowlist(
      s.db,
      choice,
      new Set([CHAT_A, CHAT_B])
    )
    setMessagesAllowlist(s.db, choice, controlAuthorization(s.db, prepared))
  }

  it("never calls the rule for everyone an empty choice, whether or not the reader works", () => {
    pick([], { everyoneWrittenTo: true })
    for (const works of [true, false])
      expect(codes(conversationFacts(s.db, works))).toEqual({
        "messages.conversations": "everyone",
      })
  })

  it("asks for a pick only once the reader works", () => {
    expect(codes(conversationFacts(s.db, false))).toEqual({
      "messages.conversations": "off",
    })
    expect(codes(conversationFacts(s.db, true))).toEqual({
      "messages.conversations": "none",
    })
  })

  it("counts them, and says when they do not match their signature", () => {
    pick([CHAT_A, CHAT_B])
    expect(codes(conversationFacts(s.db, true))).toEqual({
      "messages.conversations": "some (2)",
    })
    tamper("approved_messages_conversations")
    expect(codes(conversationFacts(s.db, true))).toEqual({
      "messages.conversations": "unsigned",
    })
  })
})

describe("sendingFacts", () => {
  /** A gate with Messages turned on. */
  const on = () => {
    s.cleanup()
    s = setup([manifest(MESSAGES_CONNECTOR, THINGS_OPS)])
  }
  const checked = (action: GateAuditAction) =>
    append(s.db, {
      actor: "owner",
      action,
      target: "messages",
      detailHash: "0".repeat(64),
    })

  it("says nothing while Messages is off", () => {
    checked("messages.sending_check.not_allowed")
    expect(sendingFacts(s.db, true)).toEqual([])
  })

  it("tells of a check that was never made only where this gate can make one", () => {
    on()
    expect(codes(sendingFacts(s.db, true))).toEqual({
      "messages.sending": "not-checked",
    })
    expect(sendingFacts(s.db, false)).toEqual([])
  })

  it.each([
    ["messages.sending_check.imessage", "ready"],
    ["messages.sending_check.not_allowed", "not-allowed"],
    ["messages.sending_check.no_account", "no-account"],
    ["messages.sending_check.failed", "failed"],
  ] as const)("reads the last check, %s, as %s", (action, code) => {
    on()
    checked("messages.sending_check.sms")
    checked(action)
    for (const checks of [true, false])
      expect(codes(sendingFacts(s.db, checks))).toEqual({
        "messages.sending": code,
      })
  })
})

describe("driveFacts", () => {
  const FOLDERS = [
    { id: "trips", name: "Trips", token: "TOKEN1" },
    { id: "home", name: "Home", token: "TOKEN2" },
  ]
  const pick = async (withLinks = FOLDERS) => {
    const prepared = driveSettings.prepare(s.db, { folders: FOLDERS })
    driveSettings.set(
      s.db,
      { folders: FOLDERS },
      controlAuthorization(s.db, {
        ...prepared,
        purpose: "policy.set",
        target: "proton-drive",
        payload: canonicalize(prepared.value),
      })
    )
    await saveLinks(
      vault,
      Object.fromEntries(
        withLinks.map(({ id, token }) => [
          id,
          { token, key: `key-of-${id}`, password: "own words" },
        ])
      )
    )
  }
  const last = (outcome: DriveSeen["outcome"], more: Partial<DriveSeen> = {}) =>
    seen.drive.set("trips", { outcome, times: 1, partly: false, ...more })

  it("says none before a folder is signed, and nothing of a link before a read", async () => {
    expect(codes(await driveFacts(s.db, vault, seen))).toEqual({
      "proton-drive.folders": "none",
    })
    await pick()
    const facts = await driveFacts(s.db, vault, seen)
    expect(codes(facts)).toEqual({ "proton-drive.folders": "some (2)" })
    expect(JSON.stringify(facts)).not.toMatch(/Trips|TOKEN|key-of/)
  })

  it("says that a link is gone, but not while the vault is locked", async () => {
    await pick(FOLDERS.slice(0, 1))
    expect(codes(await driveFacts(s.db, vault, seen))).toEqual({
      "proton-drive.folders": "no-link",
    })
    expect(codes(await driveFacts(s.db, locked, seen))).toEqual({
      "proton-drive.folders": "some (2)",
    })
  })

  it.each([
    ["ok", {}, "open"],
    ["ok", { partly: true }, "partly"],
    ["link_refused", {}, "refused"],
    ["not_view_only", {}, "can-edit"],
    ["reader_failed", {}, "not-answering"],
    ["reader_failed", { times: 2 }, "stopped"],
    ["rate_limited", {}, "slowed"],
    ["timeout", {}, "not-answering"],
  ] as const)(
    "says how the last read went: %s %o",
    async (outcome, more, code) => {
      await pick()
      last(outcome, more)
      expect(
        codes(await driveFacts(s.db, vault, seen))["proton-drive.links"]
      ).toBe(code)
    }
  )

  it("lets the worst folder speak", async () => {
    await pick()
    last("ok")
    seen.drive.set("home", { outcome: "bad_link", times: 1, partly: false })
    expect(
      codes(await driveFacts(s.db, vault, seen))["proton-drive.links"]
    ).toBe("refused")
  })

  it("says when the folders do not match their signature", async () => {
    await pick()
    tamper("approved_proton_drive")
    expect(codes(await driveFacts(s.db, vault, seen))).toEqual({
      "proton-drive.folders": "unsigned",
    })
  })
})

const signPass = (value: {
  token: "set" | "keep"
  tokenExpiresOn?: string
  vendors: InferenceVendor[]
  manager?: PassManager
}) => {
  const settings = {
    token: value.token,
    ...(value.manager === undefined ? {} : { manager: value.manager }),
    ...(value.tokenExpiresOn === undefined
      ? {}
      : { tokenExpiresOn: value.tokenExpiresOn }),
    keys: value.vendors.map((vendor) => ({
      vendor,
      shareId: "share-1",
      itemId: `item-${vendor}`,
      field: "password",
      title: "My secret item",
    })),
  }
  const prepared = passSettings.prepare(s.db, settings)
  passSettings.set(
    s.db,
    settings,
    controlAuthorization(s.db, {
      ...prepared,
      purpose: "policy.set",
      target: "proton-pass",
      payload: canonicalize(prepared.value),
    })
  )
}

describe("passFacts", () => {
  const token = passTokenKey("proton_pass")
  const read = async (
    commands: PassCommandStates = { proton_pass: "ready" },
    from: Vault = vault
  ) =>
    codes(
      await passFacts({
        db: s.db,
        commands,
        stored: createStored(from, () => NOW),
        seen,
        now: NOW,
      })
    )

  it("says nothing is set before a token is given", async () => {
    expect(await read({})).toEqual({
      "password-managers.command": "off",
      "password-managers.token": "off",
      "password-managers.keys": "off",
    })
    // The owner may set up another manager's command first, and choose it afterwards.
    expect(
      (await read({ onepassword: "ready" }))["password-managers.command"]
    ).toBe("ready")
  })

  it("asks for a key once there is a token", async () => {
    await vault.set(token, "a-token")
    expect(await read()).toEqual({
      "password-managers.command": "ready",
      "password-managers.token": "set",
      "password-managers.keys": "none-picked",
    })
    expect((await read({}))["password-managers.command"]).toBe("missing")
  })

  it("reads the token and the command of the manager the owner chose", async () => {
    await vault.set(token, "a-token")
    signPass({ token: "set", vendors: ["lumo"], manager: "onepassword" })
    expect(
      await read({ proton_pass: "ready", onepassword: "refused" })
    ).toMatchObject({
      "password-managers.command": "refused",
      "password-managers.token": "missing",
    })
    expect(
      (await read({ proton_pass: "ready" }))["password-managers.command"]
    ).toBe("missing")
    await vault.set(passTokenKey("onepassword"), "another-token")
    expect((await read())["password-managers.token"]).toBe("set")
  })

  it("does not call the token gone while the vault is locked", async () => {
    expect(await read({}, locked)).toEqual({
      "password-managers.command": "off",
    })
    signPass({ token: "set", vendors: ["lumo"] })
    expect(await read(undefined, locked)).toEqual({
      "password-managers.command": "ready",
      "password-managers.keys": "picked",
    })
  })

  it.each([
    [undefined, "set"],
    ["2027-03-16", "set"],
    ["2027-03-15", "expiring (Monday, March 15)"],
    ["2027-03-01", "expiring (Monday, March 1)"],
    ["2027-02-28", "expired (Sunday, February 28)"],
  ])("says when the token ends: %s", async (tokenExpiresOn, said) => {
    await vault.set(token, "a-token")
    signPass({
      token: "set",
      vendors: ["lumo"],
      ...(tokenExpiresOn === undefined ? {} : { tokenExpiresOn }),
    })
    expect((await read())["password-managers.token"]).toBe(said)
  })

  it.each([
    [undefined, "picked"],
    ["ok", "readable"],
    ["sign_in_failed", "sign-in-refused"],
    ["not_readable", "not-readable (Proton's Lumo)"],
    ["not_a_key", "not-readable (Proton's Lumo)"],
    ["timeout", "not-answering"],
    ["cli_unavailable", undefined],
    ["no_token", undefined],
  ] as const)(
    "says how the last read of a key went: %s",
    async (answer, keys) => {
      await vault.set(token, "a-token")
      signPass({ token: "set", vendors: ["lumo", "openai"] })
      if (answer !== undefined) seen.pass.set("lumo", answer)
      expect((await read())["password-managers.keys"]).toBe(keys)
    }
  )

  it("says when the settings do not match their signature", async () => {
    signPass({ token: "set", vendors: ["lumo"] })
    tamper("approved_proton_pass")
    expect(await read()).toEqual({ "password-managers.token": "not-verified" })
  })
})

describe("companyFacts", () => {
  const TO_CLAUDE: GateInferenceRoutes = {
    buckets: [
      {
        name: "planner",
        kinds: ["ask.plan"],
        maxInputTokens: 4000,
        provider: {
          vendor: "anthropic",
          model: "example-model",
          headroomProxy: false,
        },
      },
    ],
  }
  const route = () =>
    setInferenceRoutes(
      s.db,
      TO_CLAUDE,
      controlAuthorization(s.db, prepareInferenceRoutes(s.db, TO_CLAUDE))
    )
  const read = async (from: Vault = vault) =>
    codes(
      await companyFacts(
        s.db,
        createStored(from, () => NOW),
        seen
      )
    )
  const hold = (vendor: InferenceVendor) =>
    vault.set(vendorKeyEntry(vendor), "a-key")

  it("is off with no question for a company and no key", async () => {
    expect(await read()).toEqual({
      "ai-companies.rules": "off",
      "ai-companies.keys": "none",
    })
  })

  it("names the company whose key is missing, unless the vault cannot say", async () => {
    route()
    expect(await read()).toEqual({
      "ai-companies.rules": "signed",
      "ai-companies.keys": "missing (Anthropic)",
    })
    expect((await read(locked))["ai-companies.keys"]).toBe("working")
  })

  it("takes a key in a password manager for a key", async () => {
    route()
    signPass({ token: "set", vendors: ["anthropic"] })
    expect((await read())["ai-companies.keys"]).toBe("working")
  })

  it.each([
    ["ok", "working"],
    ["key_refused", "refused (Anthropic)"],
    ["no_credit", "no-credit (Anthropic)"],
    ["failed", "not-answering (Anthropic)"],
  ] as const)(
    "says how the company answered last: %s",
    async (answer, said) => {
      route()
      await hold("anthropic")
      seen.vendors.set("anthropic", answer)
      expect((await read())["ai-companies.keys"]).toBe(said)
    }
  )

  it("says nothing of a company that is neither chosen nor has a key", async () => {
    await hold("openai")
    seen.vendors.set("gemini", "key_refused")
    expect((await read())["ai-companies.keys"]).toBe("working")
  })

  it("says when the rules do not match their signature", async () => {
    route()
    tamper("approved_inference_routes")
    expect(await read()).toEqual({ "ai-companies.rules": "unsigned" })
  })
})

describe("claudeFacts", () => {
  const read = () => codes(claudeFacts(seen, true))
  const link = (state: AssistantLinkState, lastCallAt?: number) => {
    seen.assistant = () => ({
      state,
      ...(lastCallAt === undefined ? {} : { lastCallAt }),
    })
  }

  it("is off while Claude is not set up", () => {
    link("connected", NOW)
    expect(codes(claudeFacts(seen, false))).toEqual({ "claude.link": "off" })
  })

  it.each([
    ["starting", undefined],
    ["connected", "connected"],
    ["no_token", "no-token"],
    ["token_unreadable", "unreadable"],
    ["token_refused", "refused"],
    ["relay_unreachable", "not-answering"],
  ] as const)("says how the line to Claude stands: %s", (state, code) => {
    link(state)
    expect(read()["claude.link"]).toBe(code)
    expect(read()["claude.last-call"]).toBe("never")
  })

  it("says the day Claude last asked for something", () => {
    link("connected", NOW)
    expect(read()["claude.last-call"]).toBe("called (Monday, March 1)")
  })
})
