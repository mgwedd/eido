import { describe, expect, it } from "vitest"
import { computeKeyPassword, getSrp } from "./srp.ts"

// The signed modulus and the server's value are the public test vector of Proton's `go-srp`. The
// expected proofs were made with Proton's own web library from the same input and the same
// "random" bytes, so a match shows that both compute the same thing.

const MODULUS = `-----BEGIN PGP SIGNED MESSAGE-----
Hash: SHA256

W2z5HBi8RvsfYzZTS7qBaUxxPhsfHJFZpu3Kd6s1JafNrCCH9rfvPLrfuqocxWPgWDH2R8neK7PkNvjxto9TStuY5z7jAzWRvFWN9cQhAKkdWgy0JY6ywVn22+HFpF4cYesHrqFIKUPDMSSIlWjBVmEJZ/MusD44ZT29xcPrOqeZvwtCffKtGAIjLYPZIEbZKnDM1Dm3q2K/xS5h+xdhjnndhsrkwm9U9oyA2wxzSXFL+pdfj2fOdRwuR5nW0J2NFrq3kJjkRmpO/Genq1UW+TEknIWAb6VzJJJA244K/H8cnSx2+nSNZO3bbo6Ys228ruV9A8m6DhxmS+bihN3ttQ==
-----BEGIN PGP SIGNATURE-----
Version: ProtonMail
Comment: https://protonmail.com

wl4EARYIABAFAlwB1j0JEDUFhcTpUY8mAAD8CgEAnsFnF4cF0uSHKkXa1GIa
GO86yMV4zDZEZcDSJo0fgr8A/AlupGN9EdHlsrZLmTA1vhIx+rOgxdEff28N
kvNM7qIK
=q6vu
-----END PGP SIGNATURE-----`
const SERVER =
  "l13IQSVFBEV0ZZREuRQ4ZgP6OpGiIfIjbSDYQG3Yp39FkT2B/k3n1ZhwqrAdy+qvPPFq/le0b7UDtayoX4aOTJihoRvifas8Hr3icd9nAHqd0TUBbkZkT6Iy6UpzmirCXQtEhvGQIdOLuwvy+vZWh24G2ahBM75dAqwkP961EJMh67/I5PA5hJdQZjdPT5luCyVa7BS1d9ZdmuR0/VCjUOdJbYjgtIH7BQoZs+KacjhUN8gybu+fsycvTK3eC+9mCN2Y6GdsuCMuR3pFB0RF9eKae7cA6RbJfF1bjm0nNfWLXzgKguKBOeF3GEAsnCgK68q82/pq9etiUDizUlUBcA=="
const SALT = "yKlc5/CvObfoiw=="
/** The bytes standing in for the client's random secret. */
const FIXED = Uint8Array.from({ length: 256 }, (_, index) =>
  index === 255 ? 1 : (index * 7 + 3) & 255
)
const proofs = (change: {
  version?: number
  modulus?: string
  server?: string
  salt?: string
}) =>
  getSrp(
    change.version ?? 4,
    change.modulus ?? MODULUS,
    change.server ?? SERVER,
    change.salt ?? SALT,
    "abc123",
    () => FIXED
  )

describe("getSrp", () => {
  it("gives the proofs Proton's own library gives", async () => {
    expect(await proofs({})).toEqual({
      clientEphemeral:
        "/RAmLN+p4T8oDHkzEtZoMgITrfgAQwpd2X6Rz4dXKAZRnlQQpiX43av+wskljfbJ0HajT6p8hjq4OUrvjPg92uQLu8Bam3xkHX90UHV5nUWP/mebA2pRuRnpOVlsW0NM7Gco7c0M9MuRrdguR4Z5DinXnHPgKN9O6zqEgPjrqH4bhQ7ME8NPwtP6vfizHn/zByak0lCQu3Vn9BKYDq9teJFD5UDGNvvPBvz4axAF0mKLO8T5hfzdvO4sNnla7Mh7yptWv6JEnTWtcpVRI9jOWFMiaYaQqTZF0/eFiRrldSb0ggnQqGCxL2H9QQj1jTqQdPPLN8TtMrZutaZwcyafOg==",
      clientProof:
        "905pCwZAeSyKdp3TqMqCn9H4UStGVK/+FhJmu4ZTqDghLpgyja/Z0/BX62Nj6cyVZ4iPVW8i9M18xjO/qxnQmgC5eRTDWpfV/nw70dhH2f108UYlfRbsIy3GNo6neWkmOKZX2b/18mowaCMN4AxnHEXZgUmK+q/nGBm/QEMm/jEgSsHOAAExe7dPHleRX/OFCeuJ7tWCKrBOYZnn3fIdxFzB/wld/VBAZnG8S6/dhQ3pFRQTBzvDTA2JN1w+QOeF1od6AQ5MZqYZcmb9Qk9FK9/3XY4RiF98akygvkJeT5GN41ICCtNHgGOSe+2aFXIntAk48PBzzSuBktbVsTleFQ==",
      expectedServerProof:
        "OBIxy+nSlkC8k4Zmlllqs4YJL0mQ9JEo7jol7IOpY7KJjLW+0ClQodwSkvxg9PhWIIXW9jDFD8SZCHh+6cGFZJrWEUcT2zBdft6EKY7uT7eeMkVmIshv1xUtNrIELakhgkw2eziDrQw16eeE0080Umbhw1dYlxPOfXD/x3jNY5au8zwV5STE/pXnJpYLbVSdRjBHStCwQisQZCa7HbIxfyi1F+lsUOJr2WWfwAj3ICiiQ6avk7wH+2KLJLOY2e04To605eaRAgzIYcB3beORL0YySH7GFOLfxOxfM5G1VNUxvVrfhcVzF7mvOVKZODKGgCABdkVjdvkzJAYcIMGFfw==",
    })
  })

  it("makes a new secret each time when none is given", async () => {
    const run = () => getSrp(4, MODULUS, SERVER, SALT, "abc123")
    const [one, two] = await Promise.all([run(), run()])
    expect(one.clientEphemeral).not.toBe(two.clientEphemeral)
  })

  it("refuses a modulus that Proton did not sign", async () => {
    await expect(
      proofs({ modulus: MODULUS.replace("W2z5", "W2z6") })
    ).rejects.toThrow()
  })

  it.each([
    ["zero", Buffer.alloc(256)],
    ["one", Buffer.concat([Buffer.of(1), Buffer.alloc(255)])],
    ["past the modulus", Buffer.alloc(256, 255)],
    ["short", Buffer.alloc(32, 7)],
  ])("refuses a server value that is %s", async (_name, value) => {
    await expect(proofs({ server: value.toString("base64") })).rejects.toThrow(
      "out of range"
    )
  })

  it("refuses an old version, and a salt of another length", async () => {
    await expect(proofs({ version: 2 })).rejects.toThrow("old kind")
    await expect(proofs({ salt: "AAAA" })).rejects.toThrow("16 bytes")
  })
})

describe("computeKeyPassword", () => {
  it("gives what Proton's own library gives", async () => {
    expect(
      await computeKeyPassword("link-password", "AAsWISw3Qk1YY255hI+apQ==")
    ).toBe("zvyADzDTxJ.gcfLFU8H3L5fCi03JxVW")
  })
})
