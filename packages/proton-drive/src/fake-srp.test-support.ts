import { createHash, randomBytes } from "node:crypto"
import { hash } from "bcryptjs"

// The server's half of Proton's SRP, for a password the test knows. The modulus is the one in
// `go-srp`'s own tests (MIT), because the reader takes only a modulus Proton signed.

export const SIGNED_MODULUS = `-----BEGIN PGP SIGNED MESSAGE-----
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

const MODULUS_BYTES = Buffer.from(SIGNED_MODULUS.split("\n")[3] ?? "", "base64")
const int = (data: Uint8Array) =>
  BigInt(`0x${Buffer.from(data).reverse().toString("hex")}`)
const out = (value: bigint) =>
  Buffer.from(value.toString(16).padStart(512, "0"), "hex").reverse()
const N = int(MODULUS_BYTES)

function pow(base: bigint, exponent: bigint): bigint {
  let result = 1n
  let square = base % N
  for (let rest = exponent; rest > 0n; rest >>= 1n) {
    if ((rest & 1n) === 1n) result = (result * square) % N
    square = (square * square) % N
  }
  return result
}

const wide = (...parts: Uint8Array[]) =>
  Buffer.concat(
    [0, 1, 2, 3].map((last) =>
      createHash("sha512")
        .update(Buffer.concat([...parts, Buffer.of(last)]))
        .digest()
    )
  )

const FROM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
const TO = "./ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"

export async function fakeSrpServer(password: string) {
  const salt = randomBytes(10)
  const encoded = [
    ...Buffer.concat([salt, Buffer.from("proton")])
      .toString("base64")
      .replaceAll("=", ""),
  ]
    .map((char) => TO.charAt(FROM.indexOf(char)))
    .join("")
  const crypted = await hash(password, `$2y$10$${encoded}`)
  const verifier = pow(2n, int(wide(Buffer.from(crypted), MODULUS_BYTES)))
  const multiplier = int(wide(out(2n), MODULUS_BYTES)) % N
  const secret = int(randomBytes(255))
  const server = (multiplier * verifier + pow(2n, secret)) % N
  return {
    salt: salt.toString("base64"),
    challenge: () => ({
      Version: 4,
      Modulus: SIGNED_MODULUS,
      ServerEphemeral: out(server).toString("base64"),
    }),
    /** The server's proof when the client's is right; undefined when it is not. */
    verify: (body: unknown): string | undefined => {
      const { ClientEphemeral, ClientProof } = body as {
        ClientEphemeral: string
        ClientProof: string
      }
      const client = Buffer.from(ClientEphemeral, "base64")
      const scramble = int(wide(client, out(server)))
      const shared = out(
        pow((int(client) * pow(verifier, scramble)) % N, secret)
      )
      const proof = Buffer.from(ClientProof, "base64")
      if (!proof.equals(wide(client, out(server), shared))) return undefined
      return wide(client, proof, shared).toString("base64")
    },
  }
}
