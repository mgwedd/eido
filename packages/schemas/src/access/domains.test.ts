import { describe, expect, it } from "vitest"
import { isPersonalDomain } from "./domains"

describe("isPersonalDomain", () => {
  it.each([
    "gmail.com",
    "googlemail.com",
    "mail.gmail.com",
    "yahoo.co.uk",
    "hotmail.fr",
    "outlook.com.br",
    "proton.me",
    "icloud.com",
    "seznam.cz",
    "consultant.com",
    "privaterelay.appleid.com",
    "evil.onmicrosoft.com",
    "xn--gmal-loa.com",
    "corp.xn--80ak6aa92e.com",
    // Cyrillic letters, not yet in their `xn--` form.
    "\u0430cme.com",
    "Example.com",
    "localhost",
    "",
  ])("counts %j as personal", (domain) => {
    expect(isPersonalDomain(domain)).toBe(true)
  })

  it.each(["example.com", "gmail.example.com", "live.example.org", "acme.co"])(
    "counts %s as business",
    (domain) => {
      expect(isPersonalDomain(domain)).toBe(false)
    }
  )
})
