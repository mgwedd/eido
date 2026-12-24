import { describe, expect, it } from "vitest"

import { parseBitwardenServer, parseOnePasswordHost } from "./pass-managers"

describe("parseOnePasswordHost", () => {
  it("is 1Password's own sign-in address until the owner names their account's", () => {
    expect(parseOnePasswordHost({})).toBe("my.1password.com")
    expect(
      parseOnePasswordHost({ EIDO_OP_ACCOUNT_HOST: "example.1password.eu" })
    ).toBe("example.1password.eu")
    expect(
      parseOnePasswordHost({ EIDO_OP_ACCOUNT_HOST: "a.ent.1password.com" })
    ).toBe("a.ent.1password.com")
  })

  it.each([
    "1password.com",
    "example.invalid",
    "my.1password.com.example.invalid",
    "my-1password.com",
    "https://my.1password.com",
    "my.1password.com:444",
    "*.1password.com",
  ])("refuses %s", (host) => {
    expect(() => parseOnePasswordHost({ EIDO_OP_ACCOUNT_HOST: host })).toThrow(
      /EIDO_OP_ACCOUNT_HOST must be/
    )
  })
})

describe("parseBitwardenServer", () => {
  it("leaves bws its own default, which has two hosts", () => {
    expect(parseBitwardenServer({ EIDO_BWS_SERVER_URL: "" })).toEqual({
      hosts: ["api.bitwarden.com", "identity.bitwarden.com"],
    })
  })

  it("takes one https server, where the token then goes", () => {
    expect(
      parseBitwardenServer({
        EIDO_BWS_SERVER_URL: "https://vault.bitwarden.eu/",
      })
    ).toEqual({
      url: "https://vault.bitwarden.eu",
      hosts: ["vault.bitwarden.eu"],
    })
  })

  it.each([
    "http://vault.example.invalid",
    "https://vault.example.invalid:8443",
    "https://vault.example.invalid/path",
    `https://${["user", "word"].join(":")}@vault.example.invalid`,
    "https://localhost",
    "https://vault.localhost",
    "https://vault.localhost/",
    "https://192.0.2.1",
    "https://0x7f.1",
    "vault.example.invalid",
  ])("refuses %s", (url) => {
    expect(() => parseBitwardenServer({ EIDO_BWS_SERVER_URL: url })).toThrow(
      /EIDO_BWS_SERVER_URL must be https/
    )
  })
})
