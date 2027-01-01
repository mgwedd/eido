import { afterEach, describe, expect, it } from "vitest"
import type { Intent } from "@eido/schemas"
import { editIntent, propose } from "./intents"
import { gmailSendWriter } from "./gmail-writers"
import { isOneAddress, withAsciiDomain } from "./recipients"
import { sample, setup } from "./test-fixtures"
import type { Setup } from "./test-fixtures"

let current: Setup | undefined
afterEach(() => {
  current?.cleanup()
  current = undefined
})
const fresh = () => (current = setup())

const TWO = "alice@example.com\n\n,evil@example.net"

describe("isOneAddress", () => {
  it.each([
    "ada@example.com",
    "Ada.Byron+x@Mail.Example.COM",
    "o'brien_9@example.co.uk",
    "a#b/c=d@example.com",
    `reply+${"A1".repeat(40)}@reply.example.com`,
    "info@xn--mller-kva.example",
    "info@example.xn--p1ai",
  ])("takes %s", (address) => {
    expect(isOneAddress(address)).toBe(true)
  })

  it.each([
    TWO,
    "a@example.com,b@example.com",
    "a@example.com;b@example.com",
    "Ada <ada@example.com>",
    "<ada@example.com>",
    '"ada"@example.com',
    '"a@example.com,b"@example.com',
    "ada @example.com",
    " ada@example.com",
    "ada@example.com ",
    "ada@example.com\n",
    "ada@example.com\r\nBcc: b@example.com",
    "ada@example.com\u0000",
    "ada@example.com\u200b",
    "ada@example.com (work)",
    "team:ada@example.com",
    "b@example.net@example.com",
    "ada@müller.example",
    "adá@example.com",
    "ada..byron@example.com",
    ".ada@example.com",
    "ada@[127.0.0.1]",
    "ada@localhost",
    "@example.com",
    "ada",
    "",
  ])("refuses %j", (text) => {
    expect(isOneAddress(text)).toBe(false)
  })
})

const FIELDS = [
  ["email.draft", "to"],
  ["email.draft", "cc"],
  ["email.draft", "bcc"],
  ["email.send", "to"],
  ["email.send", "cc"],
  ["email.send", "bcc"],
  ["email.reply", "to"],
  ["email.reply", "cc"],
  ["email.forward", "to"],
  ["calendar.create", "guests"],
  ["calendar.edit", "guests"],
] as const

describe("an entry that is not one address", () => {
  it.each(FIELDS)("is refused when %s proposes it in %s", (kind, field) => {
    const { db, policy } = fresh()
    const intent = sample(kind, { [field]: ["ada@example.com", TWO] })
    expect(propose(db, policy, { intent, origin: "reactive" })).toEqual({
      ok: false,
      code: "invalid_payload",
      errors: [`$.args.${field}[1]: must be one bare email address`],
    })
    expect(db.prepare("SELECT 1 FROM intents").all()).toEqual([])
  })

  it.each(FIELDS)(
    "is refused when an edit of %s adds it to %s",
    (kind, field) => {
      const { db, policy } = fresh()
      const first = propose(db, policy, {
        intent: sample(kind),
        origin: "proactive",
      })
      if (!first.ok) throw new Error(first.code)
      expect(
        editIntent(
          db,
          policy,
          first.intentId,
          sample(kind, { [field]: [TWO] }),
          "approver"
        )
      ).toEqual({
        ok: false,
        code: "invalid_payload",
        errors: [`$.args.${field}[0]: must be one bare email address`],
      })
      expect(
        db
          .prepare("SELECT state FROM intents")
          .all()
          .map((row) => row["state"])
      ).toEqual(["pending"])
    }
  )
})

describe("an international domain", () => {
  it("is written as xn--, and any other address stays as it is", () => {
    expect(withAsciiDomain("info@müller.example")).toBe(
      "info@xn--mller-kva.example"
    )
    expect(withAsciiDomain("Ada@Example.com")).toBe("Ada@Example.com")
    expect(withAsciiDomain("")).toBe("")
  })

  it("reads back from the Gmail message as the owner approved it", async () => {
    const intent: Intent = {
      kind: "email.send",
      connector: "gmail",
      args: {
        to: ["info@xn--mller-kva.example"],
        cc: ["ada@example.com"],
        subject: "Slides",
        body: "Here they are.",
      },
    }
    const request = await gmailSendWriter.buildRequest(intent)
    expect(await gmailSendWriter.intentFromRequest(request, "gmail")).toEqual(
      intent
    )
  })
})
