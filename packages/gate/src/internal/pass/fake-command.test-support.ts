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

/** Made up, in the form each manager makes them, built from parts so no scanner takes one for a real token. */
export const FAKE_OP_TOKEN = `ops_${"fake".repeat(6)}`
export const FAKE_BWS_TOKEN = `0.${"0".repeat(8)}-0000-4000-8000-${"0".repeat(12)}.fake:fake`

export type FakeCall = { args: string[]; env: Record<string, string> }

export type FakeCommand = {
  /** The script, standing in for the maker's command. */
  path: string
  sha256: string
  dir: string
  /** Every call so far, in order, with the environment it was given. */
  calls: () => FakeCall[]
  /** What the script answers: its standard output by command line; any other line fails. */
  setAnswers: (answers: Readonly<Record<string, string>>) => void
  cleanup: () => void
}

/**
 * A script that answers the command lines it is given. It accepts only `token`, in the variable
 * `tokenEnv`, and writes that token and each answer to stderr too, to show that the gate passes
 * none of that on.
 */
export function fakeCommand(
  name: string,
  tokenEnv: string,
  token: string
): FakeCommand {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "eido-pass-")))
  const path = join(dir, name)
  const log = join(dir, "calls.jsonl")
  const answers = join(dir, "answers.json")
  const script = `#!${process.execPath}
const fs = require("node:fs")
const args = process.argv.slice(2)
// macOS adds this to every process.
delete process.env.__CF_USER_TEXT_ENCODING
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, env: process.env }) + "\\n")
const token = process.env[${JSON.stringify(tokenEnv)}]
const answer = JSON.parse(fs.readFileSync(${JSON.stringify(answers)}, "utf8"))[args.join(" ")]
process.stderr.write((token ?? "") + (answer ?? ""))
if (token !== ${JSON.stringify(token)} || answer === undefined) process.exit(1)
process.stdout.write(answer)
`
  writeFileSync(path, script, { mode: 0o700 })
  chmodSync(path, 0o700)
  writeFileSync(answers, "{}")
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
    setAnswers: (next) => writeFileSync(answers, JSON.stringify(next)),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
}
