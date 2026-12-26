// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest"
import { vi } from "vitest"
import type { GatePassSettings, GatePassView } from "@eido/schemas"
import {
  checkSettingsPrepared,
  type PreparedSettings,
} from "@/lib/owner-settings"
import {
  checkLine,
  checkPass,
  cleanToken,
  commandProblem,
  draftChanged,
  draftFromSettings,
  expiryNote,
  firstManager,
  isToken,
  keepToken,
  keysFromDraft,
  listPassItems,
  loadPass,
  PASS_VENDORS,
  signPass,
} from "@/lib/password-manager"
import { FAKE_ASSERTION, FakeCredential, stubPasskey } from "./admin-webauthn"
import {
  json,
  preparedSettings,
  settingHash,
  STEP_UP,
  stubOwnerGate,
} from "./owner-gate"
import { BWS_TOKEN, OP_TOKEN, passCommands } from "./pass-commands"

const TOKEN = "pst_synthetic::key-0123456789"
const SETTINGS: GatePassSettings = {
  token: "set",
  tokenExpiresOn: "2027-03-01",
  keys: [
    {
      vendor: "lumo",
      shareId: "share-1",
      itemId: "item-1",
      field: "password",
      title: "Lumo API",
    },
  ],
}
const PREPARED = preparedSettings("proton-pass", SETTINGS)
const passkey = () => stubPasskey(() => Promise.resolve(new FakeCredential()))

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("the token field", () => {
  it.each([
    [TOKEN, TOKEN],
    [`  ${TOKEN}\n`, TOKEN],
    [`PROTON_PASS_PERSONAL_ACCESS_TOKEN=${TOKEN}`, TOKEN],
    [`export PROTON_PASS_PERSONAL_ACCESS_TOKEN="${TOKEN}"`, TOKEN],
  ])("takes %j as the token alone", (text, want) => {
    expect(cleanToken(text)).toBe(want)
    expect(isToken("proton_pass", cleanToken(text))).toBe(true)
  })

  it.each([
    ["onepassword", `export OP_SERVICE_ACCOUNT_TOKEN=${OP_TOKEN}`, OP_TOKEN],
    ["bitwarden", `BWS_ACCESS_TOKEN="${BWS_TOKEN}"`, BWS_TOKEN],
  ] as const)(
    "takes what %s copies, and no other manager's",
    (manager, text, want) => {
      expect(cleanToken(text)).toBe(want)
      expect(isToken(manager, want)).toBe(true)
      for (const other of [OP_TOKEN, BWS_TOKEN, TOKEN].filter(
        (token) => token !== want
      ))
        expect(isToken(manager, other)).toBe(false)
    }
  )

  it.each(["", "hunter2", "pst_no-key", "pst_with space::key"])(
    "does not take %j",
    (text) => {
      expect(isToken("proton_pass", cleanToken(text))).toBe(false)
    }
  )
})

describe("the picks", () => {
  it("round-trip through the page, in the vendors' order", () => {
    const draft = draftFromSettings(SETTINGS)
    expect(keysFromDraft(draft)).toEqual(SETTINGS.keys)
    expect(draftChanged(SETTINGS, draft)).toBe(false)
    expect(draftChanged(SETTINGS, { ...draft, lumo: undefined })).toBe(true)
    expect(PASS_VENDORS).toEqual(["anthropic", "openai", "gemini", "lumo"])
  })

  it("leave the token and its date alone", () => {
    expect(keepToken(SETTINGS, {})).toEqual({
      manager: "proton_pass",
      token: "keep",
      tokenExpiresOn: "2027-03-01",
      keys: [],
    })
    expect(
      keepToken({ manager: "bitwarden", token: "keep", keys: [] }, {})
    ).toEqual({
      manager: "bitwarden",
      token: "keep",
      keys: [],
    })
  })
})

describe("expiryNote", () => {
  const now = Date.parse("2027-02-14T20:00:00Z")
  it.each([
    [undefined, false, "No expiry date noted."],
    ["2027-03-01", false, "Expires on 2027-03-01."],
    ["2027-02-28", true, "Expires on 2027-02-28. Renew it"],
    ["2027-02-14", true, "Expires on 2027-02-14. Renew it"],
    ["2027-02-13", true, "Expired on 2027-02-13."],
  ])("for %s", (date, urgent, text) => {
    const note = expiryNote("bitwarden", date, now)
    expect(note.urgent).toBe(urgent)
    expect(note.text).toContain(text)
  })
})

describe("the manager on screen first", () => {
  const view = (
    commands: Partial<GatePassView["commands"]>,
    rest: Partial<GatePassView> = {}
  ): GatePassView => ({
    commands: passCommands("not_set_up", commands),
    tokenSet: false,
    verified: true,
    settings: { token: "keep", keys: [] },
    ...rest,
  })
  it.each([
    ["none, with nothing set up", view({}), null],
    ["the only one set up", view({ bitwarden: "ready" }), "bitwarden"],
    [
      "none, with two set up",
      view({ bitwarden: "ready", onepassword: "ready" }),
      null,
    ],
    [
      "the signed one, whatever is set up",
      view(
        { bitwarden: "ready" },
        { settings: { manager: "onepassword", token: "set", keys: [] } }
      ),
      "onepassword",
    ],
    [
      "Proton Pass, for a token stored before there was a choice",
      view({ bitwarden: "ready" }, { tokenSet: true }),
      "proton_pass",
    ],
  ])("is %s", (_name, shown, want) => {
    expect(firstManager(shown)).toBe(want)
  })

  it("says which settings a missing or changed command needs", () => {
    expect(commandProblem("bitwarden", "ready")).toBeUndefined()
    expect(commandProblem("bitwarden", "not_set_up")).toContain(
      "Set EIDO_BWS_CLI_PATH and EIDO_BWS_CLI_SHA256"
    )
    expect(commandProblem("onepassword", "refused")).toMatch(
      /^eido did not run op: .*renew EIDO_OP_CLI_SHA256/
    )
  })
})

describe("signPass", () => {
  const REPLACES = settingHash({ token: "keep", keys: [] })

  it("signs the settings without the token, and sends the token beside the signature", async () => {
    passkey()
    const calls = stubOwnerGate({
      "/pass/prepare": json(200, PREPARED),
      "/pass/complete": json(200, { saved: true }),
    })
    expect(await signPass(SETTINGS, REPLACES, () => ` ${TOKEN} `)).toEqual({
      status: "saved",
    })
    expect(calls).toEqual([
      {
        method: "POST",
        path: "/pass/prepare",
        body: { settings: SETTINGS, replaces: REPLACES },
      },
      {
        method: "POST",
        path: "/pass/complete",
        body: {
          settings: SETTINGS,
          token: TOKEN,
          authorization: {
            id: "ctl-9",
            nonce: "N".repeat(43),
            assertion: FAKE_ASSERTION,
          },
        },
      },
    ])
  })

  it("does not read the token when the gate prepared something else", async () => {
    const get = passkey()
    stubOwnerGate({
      "/pass/prepare": json(
        200,
        preparedSettings("proton-pass", { ...SETTINGS, keys: [] })
      ),
    })
    const read = vi.fn(() => TOKEN)
    expect(await signPass(SETTINGS, REPLACES, read)).toEqual({
      status: "mismatch",
    })
    expect(read).not.toHaveBeenCalled()
    expect(get).not.toHaveBeenCalled()
  })

  it("passes on a refusal and a cancelled prompt", async () => {
    stubPasskey(() => Promise.reject(new Error("cancelled")))
    stubOwnerGate({ "/pass/prepare": json(200, PREPARED) })
    expect(await signPass(SETTINGS, REPLACES)).toEqual({ status: "cancelled" })
    passkey()
    stubOwnerGate({
      "/pass/prepare": json(200, PREPARED),
      "/pass/complete": json(409, {
        code: "already_decided",
        message: "the change was refused",
      }),
    })
    expect(await signPass(SETTINGS, REPLACES)).toEqual({
      status: "refused",
      message: "the change was refused",
    })
    stubOwnerGate({})
    expect(await signPass(SETTINGS, REPLACES)).toEqual({
      status: "unreachable",
    })
  })
})

describe("checkSettingsPrepared", () => {
  it.each([
    ["another target", { target: "assistant-access" }],
    ["a hash over other bytes", { payloadHash: "0".repeat(64) }],
    ["a challenge over other values", { challenge: "A".repeat(43) }],
  ])("refuses %s", async (_name, change) => {
    const prepared: PreparedSettings<GatePassSettings> = {
      ...PREPARED,
      purpose: "policy.set",
      settings: SETTINGS,
    }
    const want = { target: "proton-pass", settings: SETTINGS }
    expect(await checkSettingsPrepared(prepared, want)).toBe(true)
    expect(await checkSettingsPrepared({ ...prepared, ...change }, want)).toBe(
      false
    )
  })
})

describe("reads behind a step-up", () => {
  const items = { items: [] }

  it("asks for the passkey once, then calls again", async () => {
    passkey()
    let answered = 0
    const calls = stubOwnerGate({
      ...STEP_UP,
      "/pass/items": () =>
        ++answered === 1
          ? json(403, { code: "step_up_required", message: "step up" })
          : json(200, items),
    })
    expect(await listPassItems()).toEqual({ status: "ok", value: items })
    expect(calls.map((call) => call.path)).toEqual([
      "/pass/items",
      "/auth/step-up/options",
      "/auth/step-up",
      "/pass/items",
    ])
  })

  it("says why when it did not work", async () => {
    stubPasskey(() => Promise.reject(new Error("cancelled")))
    const refused = json(403, { code: "step_up_required", message: "step up" })
    stubOwnerGate({ ...STEP_UP, "/pass/check": refused })
    expect(await checkPass()).toEqual({
      status: "failed",
      message: "The passkey prompt was cancelled.",
    })
    for (const [answer, message] of [
      [
        json(503, {
          code: "unavailable",
          message: "Proton Pass refused the access token",
        }),
        "Not done: Proton Pass refused the access token.",
      ],
      [new Response("no", { status: 502 }), "eido did not do this."],
      [json(401, {}), "Your session ended. Sign in again, then retry."],
      [json(200, {}), "eido's answer could not be read."],
    ] as const) {
      stubOwnerGate({ "/pass/check": answer })
      expect(await checkPass()).toEqual({ status: "failed", message })
    }
    stubOwnerGate({})
    expect((await checkPass()).status).toBe("failed")
  })

  it("puts each result in words", () => {
    expect(checkLine("bitwarden", { vendor: "lumo", status: "ok" })).toBe(
      "Proton Lumo: key read"
    )
    expect(
      checkLine("onepassword", { vendor: "openai", status: "sign_in_failed" })
    ).toBe("OpenAI: 1Password refused the access token or could not be reached")
    expect(
      checkLine("onepassword", { vendor: "openai", status: "cli_unavailable" })
    ).toBe("OpenAI: op cannot run on the Mac")
    expect(
      checkLine("bitwarden", { vendor: "openai", status: "timeout" })
    ).toBe("OpenAI: Bitwarden did not answer in time")
  })
})

describe("loadPass", () => {
  const view = {
    commands: passCommands("not_set_up", { proton_pass: "ready" }),
    tokenSet: true,
    verified: true,
    settings: SETTINGS,
  }
  it.each([
    [json(200, view), { status: "ready", view }],
    [json(401, {}), { status: "expired" }],
    [json(200, { ...view, token: TOKEN }), { status: "error" }],
  ])("maps the gate's answer", async (answer, want) => {
    stubOwnerGate({ "/pass": answer })
    expect(await loadPass()).toEqual(want)
  })

  it("is unreachable when the gate does not answer", async () => {
    stubOwnerGate({})
    expect(await loadPass(new AbortController().signal)).toEqual({
      status: "unreachable",
    })
  })
})
