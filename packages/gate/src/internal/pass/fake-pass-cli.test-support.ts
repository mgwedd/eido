import { createHash } from "node:crypto"
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

/** The token the fake accepts. */
export const FAKE_TOKEN = "pst_fake-token::fake-key-0123456789"

export type FakeCall = { args: string[]; env: Record<string, string> }

export type FakePass = {
  /** The script, standing in for `pass-cli`. */
  path: string
  sha256: string
  dir: string
  /** Every call so far, in order, with the environment it was given. */
  calls: () => FakeCall[]
  /** Field values by `shareId/itemId/field`. */
  setFields: (fields: Readonly<Record<string, string>>) => void
  /** Drops the session, as Proton does after two hours. */
  expire: () => void
  cleanup: () => void
}

/**
 * A script that answers like `pass-cli` for the four commands the gate uses: `login`,
 * `vault list`, `item list` and `item view`. It writes the token and any value it knows to
 * stderr too, to show that the gate passes none of that on.
 */
export function fakePass(): FakePass {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "eido-pass-")))
  const path = join(dir, "pass-cli")
  const log = join(dir, "calls.jsonl")
  const fields = join(dir, "fields.json")
  const live = join(dir, "live")
  const script = `#!${process.execPath}
const fs = require("node:fs")
const args = process.argv.slice(2)
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, env: process.env }) + "\\n")
const token = process.env.PROTON_PASS_PERSONAL_ACCESS_TOKEN
const live = ${JSON.stringify(live)}
const session = process.env.PROTON_PASS_SESSION_DIR + "/session"
const flag = (name) => args.find((a) => a.startsWith("--" + name + "="))?.slice(name.length + 3)
const fail = () => { process.stderr.write("failed " + (token ?? "")); process.exit(1) }
if (args[0] === "login") {
  if (token !== ${JSON.stringify(FAKE_TOKEN)}) fail()
  fs.writeFileSync(session, "s")
  fs.writeFileSync(live, "1")
  process.exit(0)
}
if (!fs.existsSync(session) || !fs.existsSync(live)) fail()
const values = JSON.parse(fs.readFileSync(${JSON.stringify(fields)}, "utf8"))
if (args[0] === "vault") {
  process.stdout.write(values.vaults ?? JSON.stringify({ vaults: [{ name: "eido", vault_id: "v", share_id: "share-1" }, { name: "odd" }] }))
} else if (args[1] === "list") {
  process.stdout.write(values.items ?? JSON.stringify({ items: [{ id: "item-1", share_id: "share-1", title: "Lumo API", item_type: "login", state: "Active" }, { id: "item-2", title: "  " }, { title: "no id" }] }))
} else {
  const value = values[flag("share-id") + "/" + flag("item-id") + "/" + flag("field")]
  if (value === undefined) fail()
  process.stderr.write(value)
  if (value === "(hang)") setInterval(() => {}, 1000)
  else process.stdout.write(value + "\\n")
}
`
  writeFileSync(path, script, { mode: 0o700 })
  chmodSync(path, 0o700)
  writeFileSync(fields, "{}")
  return {
    path,
    dir,
    sha256: createHash("sha256").update(script).digest("hex"),
    calls: () =>
      existsSync(log)
        ? readFileSync(log, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line) as FakeCall)
        : [],
    setFields: (values) => writeFileSync(fields, JSON.stringify(values)),
    expire: () => rmSync(live, { force: true }),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
}
