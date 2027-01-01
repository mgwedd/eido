import { describe, expect, test } from "vitest"
import { raw } from "../proton/memory-source.test-support"
import { parseAuthenticationResults, trustedAuthResults } from "./auth-results"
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

  test("reads one header for each method, each only for what none above it says", () => {
    expect(
      trustedAuthResults(
        [
          "mx.example.com; dkim=pass",
          "mx.example.com; dmarc=fail",
          "mx.example.com; dkim=fail; dmarc=pass",
          "evil.example.invalid; spf=fail",
          "mx.example.com; spf=fail",
        ],
        trusted
      )
    ).toEqual({ dkim: "pass", dmarc: "fail" })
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
