import { describe, expect, test } from "vitest"
import { raw } from "../proton/memory-source.test-support"
import {
  GMAIL_AUTHSERV_IDS,
  asciiDomain,
  failedChecks,
  parseAuthenticationResults,
  trustedAuthResults,
  vouchedAuthor,
} from "./auth-results"
import type { MailHost } from "./auth-results"
import { parseMessage } from "./parse"
import { computeMailSignals } from "./phishing"

describe("parseAuthenticationResults", () => {
  test("reads the authserv-id and the spf, dkim and dmarc verdicts, lower-cased", () => {
    expect(
      parseAuthenticationResults(
        "MX.Example.com 1; SPF=Pass smtp.mailfrom=a@example.com; dkim=fail header.d=example.com; dmarc=fail action=reject; iprev=pass"
      )
    ).toEqual({
      authservId: "mx.example.com",
      results: { spf: "pass", dkim: "fail", dmarc: "fail" },
    })
  })

  test("a verdict written inside a comment or a quoted reason is not read", () => {
    expect(
      parseAuthenticationResults(
        'mx.example.com; spf=pass (dmarc=fail (nested; dkim=fail)) smtp.mailfrom=a@example.com; dkim=pass reason="x; dmarc=fail"'
      ).results
    ).toEqual({ spf: "pass", dkim: "pass" })
  })

  test("one verifying DKIM signature outweighs a failing one in either order", () => {
    const failFirst =
      "mx.example.com; dkim=fail header.i=@a; dkim=pass header.i=@b"
    const passFirst =
      "mx.example.com; dkim=pass header.i=@b; dkim=fail header.i=@a"
    expect(parseAuthenticationResults(failFirst).results.dkim).toBe("pass")
    expect(parseAuthenticationResults(passFirst).results.dkim).toBe("pass")
  })

  test("a backslash takes the meaning from the character after it", () => {
    expect(
      parseAuthenticationResults(
        String.raw`mx.example.com; spf=pass smtp.mailfrom="a\"b"@example.com; dkim=pass (a \) dkim=fail) header.d=example.com; dmarc=fail`
      ).results
    ).toEqual({ spf: "pass", dkim: "pass", dmarc: "fail" })
  })

  test("an empty value has no verdicts", () => {
    expect(parseAuthenticationResults("")).toEqual({
      authservId: "",
      results: {},
    })
  })
})

describe("trustedAuthResults", () => {
  const trusted = ["mx.example.com"]

  test("reads only the topmost header", () => {
    expect(
      trustedAuthResults(
        ["mx.example.com; dmarc=pass", "mx.example.com; dmarc=fail"],
        trusted
      )
    ).toEqual({ dmarc: "pass" })
  })

  test("a topmost header from a host that is not trusted gives nothing, even if a lower one is trusted", () => {
    expect(
      trustedAuthResults(
        ["evil.example.invalid; dmarc=pass", "mx.example.com; dmarc=fail"],
        trusted
      )
    ).toBeUndefined()
  })

  test("a trusted domain matches its subdomains but not a longer name that merely ends the same", () => {
    expect(
      trustedAuthResults(["in.mx.example.com; spf=fail"], trusted)
    ).toEqual({ spf: "fail" })
    expect(
      trustedAuthResults(["notmx.example.com; spf=fail"], trusted)
    ).toBeUndefined()
  })

  test("no header gives nothing", () => {
    expect(trustedAuthResults([], trusted)).toBeUndefined()
  })

  test("the default trusted hosts are Proton's", () => {
    expect(trustedAuthResults(["mail.protonmail.ch; dmarc=fail"])).toEqual({
      dmarc: "fail",
    })
    expect(trustedAuthResults(["mx.example.com; dmarc=fail"])).toBeUndefined()
  })
})

// Messages as Proton Bridge hands them over (#468): the receiving Proton host's header is the
// topmost one. The shapes follow what Proton writes (a folded header, comments after each
// verdict); the addresses are synthetic. Which authserv-id a real Bridge shows is checked live.
describe("a message as Proton Bridge hands it over", () => {
  const PROTON_PASS =
    'Authentication-Results: mailin042.protonmail.ch;\r\n dkim=pass (2048-bit key) header.d=example.com header.i=@example.com header.b="AbCd1234";\r\n dmarc=pass (p=none dis=none) header.from=example.com;\r\n spf=pass smtp.mailfrom=ada@example.com'
  const PROTON_FAIL =
    "Authentication-Results: mailin042.protonmail.ch;\r\n dkim=fail (bad signature) header.d=example.com;\r\n dmarc=fail (p=reject dis=none) header.from=example.com;\r\n spf=fail smtp.mailfrom=ada@example.com"
  const PLANTED_PASS =
    "Authentication-Results: mailin001.protonmail.ch; dkim=pass; dmarc=pass; spf=pass"
  const body = [
    "From: Ada Example <ada@example.com>",
    "To: Assistant <assistant@example.com>",
    "Subject: Invoice",
    "Message-ID: <inv-1@example.com>",
    "",
    "hello",
  ]
  const signalKinds = async (lines: string[]): Promise<string[]> =>
    computeMailSignals(await parseMessage(raw(lines)), {}).map((s) => s.kind)

  test("a folded header is read whole, so each failing method raises its own signal", async () => {
    expect(await signalKinds([PROTON_FAIL, ...body])).toEqual([
      "spf_fail",
      "dkim_fail",
      "dmarc_fail",
    ])
  })

  test("a header with every verdict passing raises nothing", async () => {
    expect(await signalKinds([PROTON_PASS, ...body])).toEqual([])
  })

  describe("between two Proton accounts, where the message may carry no header of its own", () => {
    test("with no header at all nothing is raised: no verdict is trusted", async () => {
      expect(await signalKinds(body)).toEqual([])
    })

    test("a sender's own header can only say pass, which raises nothing, as no header does", async () => {
      expect(await signalKinds([PLANTED_PASS, ...body])).toEqual([])
    })

    test("a sender planting a pass under the host's real fail does not hide it", async () => {
      expect(await signalKinds([PROTON_FAIL, PLANTED_PASS, ...body])).toEqual([
        "spf_fail",
        "dkim_fail",
        "dmarc_fail",
      ])
    })

    test("a sender's failing header from a name that only imitates Proton's host is not trusted", async () => {
      const lookalike =
        "Authentication-Results: mailin042.protonmail.ch.example.invalid; dmarc=fail"
      expect(await signalKinds([lookalike, ...body])).toEqual([])
      const notProton =
        "Authentication-Results: protonmail.ch.example.com; dmarc=fail"
      expect(await signalKinds([notProton, ...body])).toEqual([])
    })
  })
})

describe("failedChecks", () => {
  const failed = (header: string) =>
    failedChecks([`mx.google.com; ${header}`], GMAIL_AUTHSERV_IDS)

  test.each([
    [
      "after a quoted local part with an escaped quote",
      String.raw`spf=pass smtp.mailfrom="a\"b"@evil.example.org; dmarc=fail`,
    ],
    [
      "after a backslash that its host did not mean as an escape",
      String.raw`spf=pass smtp.mailfrom="a\"; dmarc=fail`,
    ],
    ["before a quote that never ends", 'dmarc=fail reason="the policy'],
  ])("finds a check that failed %s", (_where, header) => {
    expect(failed(header)).toEqual(["dmarc"])
  })

  test("finds none without a header, or in one of another host", () => {
    expect(failedChecks([], GMAIL_AUTHSERV_IDS)).toEqual([])
    expect(
      failedChecks(["mx.example.invalid; dmarc=fail"], GMAIL_AUTHSERV_IDS)
    ).toEqual([])
  })
})

const AUTHOR = "rowan@hill.example"
const vouched = (header: string, author: string | undefined = AUTHOR) =>
  vouchedAuthor(
    {
      ...(author === "" ? {} : { author }),
      headers: [
        { key: "received", value: "by 2002:a05:6602:1:b0:1a2:3b4c with SMTP" },
        {
          key: "authentication-results",
          value: `mx.google.com; ${header}`,
        },
      ],
    },
    "gmail"
  )

describe("invariant: a host vouches for an author only with a check that passed for their domain", () => {
  test.each([
    [
      "what Gmail writes for a domain with a policy",
      'dkim=pass header.i=@hill.example header.s=s1 header.b="AbC/1+="; spf=pass (google.com: domain of rowan@hill.example designates 192.0.2.7 as permitted sender) smtp.mailfrom=rowan@hill.example; dmarc=pass (p=REJECT sp=REJECT dis=NONE) header.from=hill.example',
    ],
    ["DMARC for the domain", "dmarc=pass header.from=hill.example"],
    ["DMARC in other letters", "DMARC=Pass header.from=Hill.Example."],
    [
      "a signature by the domain, where DMARC is not named",
      "dkim=pass header.d=hill.example",
    ],
    [
      "a signature for an address of it, as Gmail names it",
      "dkim=pass header.i=ada@hill.example",
    ],
    [
      "one signature of several",
      "dkim=fail header.d=hill.example; dkim=pass header.d=lake.example; dkim=pass header.d=hill.example",
    ],
    [
      "the envelope sender of the domain",
      "spf=pass smtp.mailfrom=hill.example",
    ],
    [
      "a signature by the domain, where the host says that it has no DMARC policy",
      "dmarc=none (p=none dis=none) header.from=hill.example; dkim=pass header.d=hill.example",
    ],
    [
      "an envelope sender that is quoted as a whole",
      'spf=pass smtp.mailfrom="b+1=2@hill.example"',
    ],
  ])("%s", (_what, header) => {
    expect(vouched(header)).toBe(AUTHOR)
  })

  test("a check of the domain above the author's speaks for it", () => {
    const author = "office@mail.hill.example"
    expect(vouched("dmarc=pass header.from=hill.example", author)).toBe(author)
    expect(vouched("dkim=pass header.d=hill.example", author)).toBe(author)
  })

  test.each([
    ["a header that says nothing", "none"],
    ["DMARC for another domain", "dmarc=pass header.from=evil.example.org"],
    ["DMARC that names no domain", "dmarc=pass"],
    [
      "DMARC that names two",
      "dmarc=pass header.from=hill.example header.from=evil.example.org",
    ],
    [
      "DMARC that failed, whatever else passed",
      "dmarc=fail header.from=hill.example; dkim=pass header.d=hill.example; spf=pass smtp.mailfrom=hill.example",
    ],
    [
      "one DMARC statement of two that failed",
      "dmarc=pass header.from=hill.example; dmarc=fail header.from=hill.example",
    ],
    [
      "a domain that has no DMARC policy, and nothing else that passed",
      "dmarc=none header.from=hill.example; dkim=pass header.d=evil.example.org",
    ],
    [
      "DMARC with no result",
      "dmarc header.from=hill.example; dkim=pass header.d=hill.example",
    ],
    ["a signature of someone else", "dkim=pass header.d=evil.example.org"],
    [
      "a signature of someone else for an address of the domain",
      "dkim=pass header.d=evil.example.org header.i=@hill.example",
    ],
    ["a signature of a domain below", "dkim=pass header.d=shop.hill.example"],
    ["a signature of the top level", "dkim=pass header.d=example"],
    ["a domain that ends the same", "dkim=pass header.d=ill.example"],
    [
      "an envelope sender elsewhere",
      "spf=pass smtp.mailfrom=eve@evil.example.org",
    ],
    ["the name a server greets with", "spf=pass smtp.helo=hill.example"],
    ...["fail", "softfail", "neutral", "none", "temperror", "permerror"].map(
      (result): [string, string] => [
        `checks that came to ${result}`,
        `dkim=${result} header.d=hill.example; spf=${result} smtp.mailfrom=hill.example`,
      ]
    ),
  ])("not %s", (_what, header) => {
    expect(vouched(header)).toBeUndefined()
  })

  test.each([
    [
      "a quoted local part",
      'spf=pass smtp.mailfrom="x; dmarc=pass header.from=hill.example; y"@evil.example.org',
    ],
    [
      "a quoted local part with an escaped quote",
      String.raw`spf=pass smtp.mailfrom="x\"; dmarc=pass header.from=hill.example; y=\""@evil.example.org`,
    ],
    [
      "a local part that names a property",
      'spf=pass smtp.mailfrom="x smtp.mailfrom=a@hill.example"@evil.example.org',
    ],
    [
      "a local part with an address in it",
      'spf=pass smtp.mailfrom="x@hill.example"@evil.example.org',
    ],
    [
      "a comment",
      "spf=pass (domain of dmarc=pass header.from=hill.example) smtp.mailfrom=eve@evil.example.org",
    ],
    [
      "a comment that an address in it ends",
      'spf=pass (google.com: domain of "x); dmarc=pass header.from=hill.example; y=("@evil.example.org) smtp.mailfrom=evil.example.org',
    ],
    [
      "a quote that never ends",
      'dmarc=pass header.from=hill.example reason="x',
    ],
    ["a comment that never ends", "dmarc=pass header.from=hill.example (x"],
    ["a comment that never began", "dmarc=pass header.from=hill.example x)"],
    [
      "a header that ends in a backslash",
      "dmarc=pass header.from=hill.example (x\\",
    ],
  ])("nothing that stands in %s counts", (_where, header) => {
    expect(vouched(header)).toBeUndefined()
  })

  test("a mail without one author has nobody to vouch for", () => {
    expect(vouched("dmarc=pass header.from=hill.example", "")).toBeUndefined()
  })

  test("a domain in another script is told by the name it is registered under", () => {
    for (const checked of ["xn--hgel-0ra.example", "Hügel.example"])
      expect(
        vouched(`dkim=pass header.d=${checked}`, "rowan@hügel.example")
      ).toBe("rowan@xn--hgel-0ra.example")
  })
})

describe("invariant: a domain is only what is written as one", () => {
  const NOT_READ = [
    "hill.example/x",
    "hill.example?x",
    "hill.example#x",
    "hill.example\\x",
    "hill%2eexample",
    "hill.example:80",
    "hill.example,x",
    "hill_.example",
    "hill\u200b.example",
    "hill。example",
    ".hill.example",
    "hill..example",
    "hill.example..",
    "-hill.example",
    "example",
    "127.1",
    "0x7f.1",
    "",
  ]

  test.each(NOT_READ)("“%s” is none", (text) => {
    expect(asciiDomain(text)).toBeUndefined()
  })

  test.each([
    ["hill.example", "hill.example"],
    ["Mail-2.Hill.example", "mail-2.hill.example"],
    ["hügel.example", "xn--hgel-0ra.example"],
    ["3com.example", "3com.example"],
  ])("%s is %s", (text, domain) => {
    expect(asciiDomain(text)).toBe(domain)
  })

  const by: Record<MailHost, (checks: string) => string[]> = {
    gmail: (checks) => [
      "Received: by 2002:a05:6602:1:b0:1a2:3b4c with SMTP id c3; Sun, 10 Jan 2027 09:00:01 -0800",
      `Authentication-Results: mx.google.com; ${checks}`,
    ],
    proton: (checks) => [
      `Authentication-Results: mail.protonmail.ch; ${checks}`,
      "Received: from mx.lake.example by mail.protonmail.ch with ESMTPS id a1",
    ],
  }
  const mail = async (host: MailHost, checks: string, from: string) =>
    parseMessage(
      new TextEncoder().encode(
        [
          ...by[host](checks),
          `From: ${from}`,
          "Subject: Rent",
          "",
          "Hello",
        ].join("\r\n")
      )
    )
  const readBy = async (host: MailHost, checks: string, from: string) =>
    vouchedAuthor(await mail(host, checks, from), host)

  describe.each<MailHost>(["gmail", "proton"])(
    "in a whole mail that %s took",
    (host) => {
      test("each check vouches for the author by a domain that can be read", async () => {
        for (const check of [
          "dmarc=pass header.from=hill.example",
          "dkim=pass header.d=hill.example",
          "dkim=pass header.i=@hill.example",
          "spf=pass smtp.mailfrom=rowan@hill.example",
        ])
          expect(await readBy(host, check, AUTHOR)).toBe(AUTHOR)
      })

      test("a check that names none vouches for nobody", async () => {
        for (const text of NOT_READ)
          for (const property of [
            "dmarc=pass header.from=",
            "dkim=pass header.d=",
            "dkim=pass header.i=@",
            "spf=pass smtp.mailfrom=x@",
          ])
            expect(
              await readBy(host, `${property}${text}`, AUTHOR),
              `${property}${text}`
            ).toBeUndefined()
      })

      test("an author at none has nobody to vouch for them", async () => {
        for (const text of NOT_READ)
          expect(
            await readBy(
              host,
              "dmarc=pass header.from=hill.example",
              `Rowan <rowan@${text}>`
            ),
            text
          ).toBeUndefined()
      })

      test("DMARC that passed for no domain leaves nothing to the other checks", async () => {
        expect(
          await readBy(
            host,
            "dmarc=pass header.from=hill.example/x; dkim=pass header.d=hill.example",
            AUTHOR
          )
        ).toBeUndefined()
      })

      test("a check that failed for no domain has failed", async () => {
        const { authenticationResults } = await mail(
          host,
          "dmarc=fail header.from=hill.example/x",
          AUTHOR
        )
        expect(
          failedChecks(
            authenticationResults,
            host === "gmail" ? GMAIL_AUTHSERV_IDS : undefined
          )
        ).toEqual(["dmarc"])
      })

      test("the author is given with the domain in ASCII form", async () => {
        expect(
          await readBy(
            host,
            "dkim=pass header.d=xn--hgel-0ra.example",
            "Rowan Hill <Rowan@Hügel.example>"
          )
        ).toBe("rowan@xn--hgel-0ra.example")
      })

      test.each([
        "rоwan@hill.example",
        "Kai@hill.example".replace("K", "\u212a"),
      ])(
        "%s has a name with another letter in it, and nobody vouches for it",
        async (from) => {
          expect(
            await readBy(host, "dmarc=pass header.from=hill.example", from)
          ).toBeUndefined()
        }
      )
    }
  )
})

describe("invariant: only what the receiving host itself wrote vouches for an author", () => {
  const results = (id: string, checks: string) =>
    `Authentication-Results: ${id}; ${checks}`
  const by = (host: string) =>
    `Received: from mx.hill.example (mx.hill.example. [192.0.2.7])\r\n by ${host} with ESMTPS id a1 (version=TLS1_3)\r\n for <owner@example.net>; Sun, 10 Jan 2027 09:00:00 -0800`
  const PASS = "dmarc=pass header.from=hill.example"
  const NONE = "dmarc=none header.from=hill.example"
  const SENT = [
    "Received: from desk.hill.example by mx.hill.example with ESMTP id b2",
    "From: Rowan Hill <rowan@hill.example>",
    "Subject: Rent",
    "",
    "Hello",
  ]
  const authorOf = async (host: MailHost, ...top: string[]) =>
    vouchedAuthor(await parseMessage(raw([...top, ...SENT])), host)

  describe("Gmail", () => {
    const GMAIL = [
      "Delivered-To: owner@example.net",
      "Received: by 2002:a05:6602:1:b0:1a2:3b4c with SMTP id c3; Sun, 10 Jan 2027 09:00:01 -0800",
      "X-Received: by 2002:a17:907:1::1 with SMTP id d4; Sun, 10 Jan 2027 09:00:01 -0800",
      `ARC-Authentication-Results: i=1; mx.google.com; ${PASS}`,
      "Return-Path: <rowan@hill.example>",
      by("mx.google.com"),
      "Received-SPF: pass (google.com: domain of rowan@hill.example)",
    ]
    const own = (checks: string) => results("mx.google.com", checks)

    test("is taken by the one header under its own Received headers", async () => {
      expect(await authorOf("gmail", ...GMAIL, own(PASS))).toBe(AUTHOR)
    })

    test.each<[string, string[]]>([
      ["a second header under its own", [...GMAIL, own(NONE), own(PASS)]],
      [
        "a second header right above a Received header",
        [...GMAIL, own(NONE), own(PASS), by("mx.google.com")],
      ],
      ["a header with nothing of Gmail above it", [own(PASS)]],
      [
        "a header under a Received header of another host",
        [...GMAIL, by("mx.evil.example.org"), own(PASS)],
      ],
      [
        "a header under a host whose name only ends the same",
        [by("mx.notgoogle.com"), own(PASS)],
      ],
      [
        "a header under a Received header that names two hosts",
        [
          "Received: from a.example by mx.evil.example.org by mx.google.com",
          own(PASS),
        ],
      ],
      [
        "a header under a host that names Google in a comment",
        ["Received: from a.example (by mx.google.com) with ESMTP", own(PASS)],
      ],
      ["a header of another host", [...GMAIL, results("mx.example.com", PASS)]],
      ["no header", GMAIL],
    ])("does not vouch by %s", async (_what, top) => {
      expect(await authorOf("gmail", ...top)).toBeUndefined()
    })
  })

  describe("Proton", () => {
    const HOST = "mailin042.protonmail.ch"
    const own = (checks: string) => results(HOST, checks)
    const SIGNED = own("dkim=pass (2048-bit key) header.d=hill.example")

    test.each<[string, string[]]>([
      ["one header", [own(PASS), by(HOST)]],
      ["one header for each check", [SIGNED, own(PASS), by(HOST)]],
      [
        "headers under others that Proton adds",
        [
          "Return-Path: <rowan@hill.example>",
          "Delivered-To: owner@example.net",
          SIGNED,
          own(NONE),
          own("spf=pass smtp.mailfrom=lake.example"),
          by("mail.proton.ch"),
        ],
      ],
    ])("vouches by %s right above its Received header", async (_what, top) => {
      expect(await authorOf("proton", ...top)).toBe(AUTHOR)
    })

    test.each<[string, string[]]>([
      ["a check of several that failed", [SIGNED, own("dmarc=fail"), by(HOST)]],
      ["a header under its Received header", [by(HOST), own(PASS)]],
      [
        "a header that came with a mail it said nothing good about",
        [own(NONE), by(HOST), own(PASS), by(HOST)],
      ],
      ["a header with no Received header of its own below", [own(PASS)]],
      [
        "headers that do not reach its Received header",
        [own(NONE), `X-Note: ${HOST}; ${PASS}`, by(HOST)],
      ],
      [
        "headers of two hosts",
        [SIGNED, results("mx.example.com", PASS), by(HOST)],
      ],
      ["a header of another host", [results("mx.google.com", PASS), by(HOST)]],
      ["no header", [by(HOST)]],
    ])("does not vouch by %s", async (_what, top) => {
      expect(await authorOf("proton", ...top)).toBeUndefined()
    })
  })

  test("a check that failed is still seen in the topmost header, wherever that stands", async () => {
    const failing = (id: string) =>
      parseMessage(raw([results(id, "dmarc=fail"), ...SENT]))
    expect(
      failedChecks(
        (await failing("mx.google.com")).authenticationResults,
        GMAIL_AUTHSERV_IDS
      )
    ).toEqual(["dmarc"])
    expect(
      failedChecks((await failing("mail.protonmail.ch")).authenticationResults)
    ).toEqual(["dmarc"])
  })
})
