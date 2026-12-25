import { describe, expect, test } from "vitest"
import { raw } from "../proton/memory-source.test-support"
import { senderVouched } from "./auth-results"
import type { MailProvider } from "./auth-results"
import { parseMessage } from "./parse"

// Whether the From of a raw message may be believed. The header shapes follow what Gmail and
// Proton write; every name and address is synthetic.

const ADA = "From: Ada <ada@example.com>"

const vouched = async (
  provider: MailProvider,
  ...head: string[]
): Promise<boolean> =>
  senderVouched(
    await parseMessage(raw([...head, "To: owner@example.net", "", "hello"])),
    provider
  )

const GOOGLE_INSIDE =
  "Received: by 2002:a05:7010:1234:b0:3f1:aaaa:bbbb with SMTP id a1; Mon, 05 Oct 2026 03:00:01 -0700 (PDT)"
const GOOGLE_TOOK =
  "Received: from out.example.org (out.example.org. [192.0.2.7])\r\n        by mx.google.com with ESMTPS id b2; Mon, 05 Oct 2026 03:00:00 -0700 (PDT)"

/** A message as Gmail hands it over: its own lines, then whatever the sender wrote. */
const gmail = (results: string, ...rest: string[]): Promise<boolean> =>
  vouched(
    "gmail",
    "Delivered-To: owner@example.net",
    GOOGLE_INSIDE,
    GOOGLE_TOOK,
    `Authentication-Results: mx.google.com;\r\n       ${results}`,
    ...(rest.length === 0 ? [ADA] : rest)
  )

describe("a From that Gmail's check shows to be real", () => {
  test.each([
    [
      "a DMARC pass",
      "dkim=pass header.i=@list.example.org header.s=s1 header.b=AbC1; spf=pass (google.com: domain of bounce@list.example.org designates 192.0.2.7 as permitted sender) smtp.mailfrom=bounce@list.example.org; dmarc=pass (p=REJECT sp=REJECT dis=NONE) header.from=example.com",
    ],
    [
      "a DKIM pass for its domain",
      'dkim=pass header.i=@example.com header.s=s1 header.b="Ab+/1="; spf=softfail smtp.mailfrom=x@example.org',
    ],
    [
      "one of two DKIM passes",
      "dkim=pass header.i=@mailer.example.org; dkim=pass header.d=Example.com.",
    ],
    [
      "an SPF pass for its domain",
      "spf=pass smtp.mailfrom=bounce@example.com; dmarc=none header.from=example.com",
    ],
    ["an SPF pass for a bare domain", "spf=pass smtp.mailfrom=example.com"],
  ])("by %s", async (_, results) => {
    expect(await gmail(results)).toBe(true)
  })

  test("by a pass for the domain above it", async () => {
    const from = "From: ada@mail.example.com"
    expect(await gmail("dkim=pass header.d=example.com", from)).toBe(true)
  })

  test.each([
    'From: "Ada <ada@example.org>" <ada@example.com>',
    'From: "Ada \\"<x>\\" (" <ada@example.com>',
    "From: Ada (was <ada@example.org> (long ago)) <ada@example.com>",
    "From: Ada <ada@example.com> (<home>)",
  ])("when only a name or a comment holds another: %s", async (from) => {
    expect(await gmail("dmarc=pass header.from=example.com", from)).toBe(true)
  })

  test("when Sender names the same person", async () => {
    expect(
      await gmail(
        "dmarc=pass header.from=example.com",
        ADA,
        "Sender: Ada@example.com"
      )
    ).toBe(true)
  })
})

describe("invariant: nobody is vouched for", () => {
  test.each([
    ["nothing was found", "dkim=none; spf=none smtp.mailfrom=ada@example.com"],
    ["SPF is a soft fail", "spf=softfail smtp.mailfrom=ada@example.com"],
    ["SPF is neutral", "spf=neutral smtp.mailfrom=ada@example.com"],
    ["a check could not be made", "dkim=temperror header.d=example.com"],
    ["DMARC failed", "dkim=pass header.d=example.com; dmarc=fail"],
    ["DMARC was only guessed", "dmarc=bestguesspass header.from=example.com"],
    ["DMARC passed for another From", "dmarc=pass header.from=example.org"],
    [
      "only the sender's own domain passed",
      "dkim=pass header.d=example.org; spf=pass smtp.mailfrom=eve@example.org",
    ],
    ["a longer name passed", "dkim=pass header.d=notexample.com"],
    ["a name under it passed", "dkim=pass header.d=eve.example.com"],
    ["a pass does not say for whom", "dkim=pass; spf=pass"],
    ["a top-level name passed", "dkim=pass header.d=com"],
    ["ARC alone passed", "arc=pass (i=1 dmarc=pass fromdomain=example.com)"],
  ])("when %s", async (_, results) => {
    expect(await gmail(results)).toBe(false)
  })

  test.each([
    [
      "in a comment",
      'spf=pass (google.com: domain of "x) ; dmarc=pass (y"@example.org designates 192.0.2.7) smtp.mailfrom=eve@example.org',
    ],
    [
      "in a quoted address",
      'spf=pass smtp.mailfrom="x\\"; dmarc=pass header.from=example.com; y"@example.org',
    ],
    [
      "as a second answer",
      "dmarc=pass header.from=example.com; dmarc=none header.from=example.com",
    ],
    [
      "as a second SPF answer",
      "spf=pass smtp.mailfrom=ada@example.com; spf=pass smtp.mailfrom=eve@example.org",
    ],
  ])(
    "when a sender's text brings a pass into the header %s",
    async (_, results) => {
      expect(await gmail(results)).toBe(false)
    }
  )

  const PASS = "dmarc=pass header.from=example.com"
  test.each<[string, string[]]>([
    ["two addresses", ["From: ada@example.com, eve@example.org"]],
    ["the same person and a group", [`${ADA}, Team: eve@example.org;`]],
    ["a second From header", [ADA, "From: eve@example.org"]],
    ["one person and something unreadable", [`${ADA}, Eve`]],
    [
      "two addresses with no comma",
      ["From: <ada@example.com> <eve@example.com>"],
    ],
    [
      "two addresses with words between them",
      ["From: Ada <ada@example.com> for Eve <eve@example.com>"],
    ],
    [
      "two addresses with a comment between them",
      ["From: Ada <ada@example.com>(for)<eve@example.com>"],
    ],
    [
      "a second address after a quote that never ends",
      ['From: Ada <ada@example.com> "Eve <eve@example.com>'],
    ],
    [
      "a second address after a comment that never ends",
      ["From: Ada <ada@example.com> (Eve, <eve@example.com>"],
    ],
    ["another Sender", [ADA, "Sender: eve@example.org"]],
    [
      "another Sender in a second header",
      [ADA, "Sender: ada@example.com", "Sender: eve@example.com"],
    ],
    ["nobody", ["Subject: Hello"]],
    ["no address", ["From: example.com"]],
  ])("when the mail names %s", async (_, lines) => {
    expect(await gmail(PASS, ...lines)).toBe(false)
  })

  const planted =
    "Authentication-Results: mx.google.com; dmarc=pass header.from=example.com"
  test.each<[string, string[]]>([
    ["has no results of its own", [GOOGLE_TOOK]],
    [
      "has results that say less, above the sender's",
      [
        GOOGLE_TOOK,
        "Authentication-Results: mx.google.com; dmarc=none",
        planted,
      ],
    ],
    [
      "was taken in elsewhere and brought to Gmail",
      [
        "Received: from out.example.org by mx.example.net; Mon, 05 Oct 2026",
        planted,
        GOOGLE_TOOK,
      ],
    ],
    ["says nothing of who took it in", [GOOGLE_INSIDE, planted]],
    [
      "has another provider's results",
      [GOOGLE_TOOK, planted.replace("mx.google.com", "mail.protonmail.ch")],
    ],
    [
      "has results from a name that looks like Gmail's",
      [
        GOOGLE_TOOK,
        planted.replace("mx.google.com", "mx.google.com.example.org"),
      ],
    ],
  ])("when the mail %s", async (_, lines) => {
    expect(await vouched("gmail", ...lines, ADA)).toBe(false)
  })
})

describe("mail read through Proton Bridge, which puts headers of one name together", () => {
  const TOOK =
    "Received: from out.example.org (out.example.org [192.0.2.7]) by mailin042.protonmail.ch (Postfix) with ESMTPS id c3 for <owner@example.net>; Mon, 05 Oct 2026 10:00:00 +0000"
  const results = (of: string): string =>
    `Authentication-Results: mail.protonmail.ch; ${of}`
  const SIGNED = results(
    "dkim=pass (Good 2048 bit rsa-sha256 signature) header.d=example.com header.a=rsa-sha256"
  )
  const UNSIGNED = results("dkim=none")

  test("is vouched for by the first header, the only one that is surely Proton's", async () => {
    const dmarc = results(
      "dmarc=pass (p=none dis=none) header.from=example.com"
    )
    expect(await vouched("proton", SIGNED, dmarc, TOOK, ADA)).toBe(true)
    expect(await vouched("proton", UNSIGNED, dmarc, TOOK, ADA)).toBe(false)
  })

  test("is not when it was brought in from another account that never checked it", async () => {
    const elsewhere = TOOK.replace("mailin042.protonmail.ch", "mx.example.net")
    expect(await vouched("proton", SIGNED, elsewhere, ADA)).toBe(false)
  })

  const INSIDE =
    "Received: from mail.protonmail.ch by mail.protonmail.ch; Mon, 05 Oct 2026 10:00:00 +0000"
  const INTERNAL = "X-Pm-Origin: internal"

  test("is vouched for between two Proton accounts, where there is nothing to check", async () => {
    expect(await vouched("proton", INTERNAL, INSIDE, ADA)).toBe(true)
  })

  test.each<[string, string[]]>([
    ["came from outside", [UNSIGNED, INTERNAL, TOOK, INSIDE]],
    ["came from outside, without results", [INTERNAL, TOOK, INSIDE]],
    [
      "came from a host that calls itself Proton's",
      [
        INTERNAL,
        TOOK.replace("from out.example.org", "from mail.protonmail.ch"),
      ],
    ],
    [
      "is called external by Proton",
      ["X-Pm-Origin: external", INTERNAL, INSIDE],
    ],
    [
      "is called external further down",
      [INTERNAL, "X-Pm-Origin: external", INSIDE],
    ],
    ["came by another server before", [INTERNAL, INSIDE, TOOK]],
    ["is not called internal", [INSIDE]],
    ["has no Received line", [INTERNAL]],
  ])("invariant: is not when it only says so and %s", async (_, lines) => {
    expect(await vouched("proton", ...lines, ADA)).toBe(false)
  })

  test("invariant: says nothing in a Gmail account", async () => {
    expect(await vouched("gmail", INTERNAL, INSIDE, ADA)).toBe(false)
  })
})
