import { describe, expect, it } from "vitest"
import { isOpenDomain, isPersonalDomain } from "./domains"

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

describe("isOpenDomain", () => {
  it.each([
    "gmail.com",
    "co.uk",
    "org.uk",
    "com.au",
    "com.br",
    "co.jp",
    "github.io",
    "pages.dev",
    "uk.com",
    "googlegroups.com",
    "zendesk.com",
    "amazonses.com",
    "sendgrid.net",
    "myshopify.com",
    "k12.ny.us",
    "nhs.uk",
    "nhs.net",
    "hill.onmicrosoft.com",
  ])("counts %s as one anybody can have an address under", (domain) => {
    expect(isOpenDomain(domain)).toBe(true)
  })

  it.each([
    "example.com",
    "hill.co.uk",
    "co.example",
    "rowan.github.io",
    "hill.zendesk.com",
    "hill.k12.ny.us",
    "hospital.nhs.uk",
    "acme.co",
    "acme.de",
  ])("counts %s as somebody's own", (domain) => {
    expect(isOpenDomain(domain)).toBe(false)
  })
})
