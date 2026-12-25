import { createHash, generateKeyPairSync, sign as signWith } from "node:crypto"
import { readFileSync } from "node:fs"

// Makes the database in fixtures/access whole. The files hold what the gate from before the access
// rules hashed and signed, as text, and a name in double braces for each hash, key, signature and
// random value, so that nothing in them looks like a secret. This module hashes and signs those
// same texts the way that gate did. It uses nothing of the gate's own code, so that a change of how
// the gate hashes or signs shows as a database it no longer trusts.

export type Fields = Readonly<Record<string, unknown>>
export const isFields = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value)
export function fields(value: unknown): Fields {
  if (!isFields(value)) throw new Error("not an object")
  return value
}

const fixture = (name: string) =>
  readFileSync(
    new URL(`../../../../../fixtures/access/${name}`, import.meta.url),
    "utf8"
  )
const sha256 = (data: string | Buffer) =>
  createHash("sha256").update(data).digest()
const quoted = (text: string) => text.replaceAll("'", "''")

function wholeDatabase() {
  const file = fields(JSON.parse(fixture("before-access-rules.json")))
  const texts = fields(file["texts"])
  const { rpId, origin } = fields(file["site"])
  const passkey = generateKeyPairSync("ec", { namedCurve: "P-256" })
  // The hash of the site, "the owner was there and was checked", and a counter of zero.
  const authenticator = Buffer.concat([
    sha256(String(rpId)),
    Buffer.from([5, 0, 0, 0, 0]),
  ])
  const client = (name: string) =>
    JSON.stringify({
      type: "webauthn.get",
      challenge: sha256(value(`challenge ${name}`)).toString("base64url"),
      origin,
      crossOrigin: false,
    })

  const made = new Map<string, string>([
    ["passkey", Buffer.from("owner's passkey").toString("base64url")],
    [
      "public key",
      passkey.publicKey
        .export({ type: "spki", format: "der" })
        .toString("base64url"),
    ],
    ["authenticator", authenticator.toString("base64url")],
  ])
  function make(name: string): string {
    if (Object.hasOwn(texts, name)) return JSON.stringify(filled(texts[name]))
    const cut = name.indexOf(" ")
    const of = name.slice(cut + 1)
    switch (name.slice(0, cut)) {
      case "sha256":
        return sha256(value(of)).toString("hex")
      case "nonce":
        return sha256(name).toString("base64url")
      case "client":
        return Buffer.from(client(of)).toString("base64url")
      case "signature":
        return signWith(
          "sha256",
          Buffer.concat([authenticator, sha256(client(of))]),
          passkey.privateKey
        ).toString("base64url")
      default:
        throw new Error(`the fixture names ${name}, which it does not hold`)
    }
  }
  /** What a name stands for. A signature is another one each time, so each is made once. */
  function value(name: string): string {
    const known = made.get(name)
    if (known !== undefined) return known
    const text = make(name)
    made.set(name, text)
    return text
  }
  const fill = (text: string) =>
    text.replace(/\{\{([^{}]+)\}\}/g, (_, name: string) => value(name))
  const filled = (json: unknown): unknown =>
    JSON.parse(JSON.stringify(json), (_, one: unknown) =>
      typeof one === "string" ? fill(one) : one
    )

  /** The log's rows are the texts that gate hashed to chain them, in the order of its columns. */
  const log = () =>
    Object.keys(texts)
      .filter((name) => name.startsWith("row "))
      .map((name) => {
        const row: unknown = JSON.parse(value(name))
        const columns = (Array.isArray(row) ? row : []).map((column) =>
          typeof column === "number" ? column : `'${quoted(String(column))}'`
        )
        return `INSERT INTO "audit_log" VALUES (${columns.join(", ")});`
      })
      .join("\n")
  const sql = fixture("before-access-rules.sql")
    .replace("{{log}}", log)
    .replace(/\{\{([^{}]+)\}\}/g, (_, name: string) => quoted(value(name)))
  return { file, sql, record: JSON.stringify(filled(file["record"])) }
}

/** `sql` makes the database, `record` is what the store held, `file` the calls and their answers. */
export const BEFORE_RULES = wholeDatabase()
