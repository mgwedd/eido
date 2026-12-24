import { describe, expect, it } from "vitest"
import { validateConnectorManifest } from "./manifest"
import { manifestFacts } from "./manifest-facts"
import { REVIEWED_MANIFESTS } from "./reviewed-manifests"

function gmail() {
  const checked = validateConnectorManifest(
    structuredClone(REVIEWED_MANIFESTS["gmail"])
  )
  if (!checked.ok) throw new Error(checked.errors.join("; "))
  return checked.value
}

describe("manifestFacts", () => {
  it("names operations, routes, hosts and scopes in one line each", () => {
    const facts = manifestFacts(gmail())
    expect(facts).toEqual(
      expect.arrayContaining([
        "send",
        "send: POST gmail.googleapis.com/gmail/v1/users/me/messages/send",
        'send: defaultTier "approval"',
        "network: POST oauth2.googleapis.com/token and below",
        "sign-in: https://www.googleapis.com/auth/gmail.modify",
      ])
    )
  })

  it.each([
    [
      "a new host",
      (m: ReturnType<typeof gmail>) =>
        m.egress.hosts.push({
          host: "mail.example.com",
          methods: ["POST"],
          pathPrefixes: ["/in"],
        }),
      "network: POST mail.example.com/in and below",
    ],
    [
      "a new scope",
      (m: ReturnType<typeof gmail>) => m.auth.scopes.push("extra.scope"),
      "sign-in: extra.scope",
    ],
    [
      "another tier",
      (m: ReturnType<typeof gmail>) => {
        const send = m.operations.find((op) => op.name === "send")
        if (send !== undefined) send.defaultTier = "auto"
      },
      'send: defaultTier "auto"',
    ],
  ])("shows %s", (_, change, fact) => {
    const before = new Set(manifestFacts(gmail()))
    const changed = gmail()
    change(changed)
    const added = manifestFacts(changed).filter((line) => !before.has(line))
    expect(added).toEqual([fact])
  })

  it("shows a change at the end of a line too long to show whole", () => {
    const long = (last: string) => {
      const manifest = gmail()
      manifest.operations[0]?.authScopes?.push(
        ...Array.from({ length: 40 }, (_, n) => `synthetic.scope.${String(n)}`),
        last
      )
      return manifestFacts(manifest)
    }
    const before = long("one")
    const after = long("two")
    expect(after).not.toEqual(before)
    expect(after.every((fact) => fact.length <= 500)).toBe(true)
  })

  it("says nothing of a new version or description alone", () => {
    expect(
      manifestFacts({ ...gmail(), version: 99, description: "Other words" })
    ).toEqual(manifestFacts(gmail()))
  })
})
