import { createHash } from "node:crypto"
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, test } from "vitest"
import { WriteRefusedError } from "../executor"
import {
  SessionBridgeOutcomeUnknownError,
  SessionUnavailableError,
} from "../session-bridge/client"
import {
  MESSAGES_SEND_SCRIPT_PATH,
  MESSAGES_SEND_SCRIPT_SHA256,
  directMessagesSender,
  directSenderFor,
} from "./direct-send"

// The gate's own runner for the send script (the login stack). Every run here is a real child
// process standing in for `osascript`; nothing runs AppleScript.

const SEND = {
  to: "ada@example.invalid",
  service: "iMessage" as const,
  // Text that a shell or AppleScript source would read as more than text.
  text: '-e "quit" $(id)\nsecond line',
  idempotencyKey: "key-1",
}

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "eido-direct-"))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

/** An executable standing in for `osascript`, which records that it ran. */
function fake(body: string): string {
  const path = join(dir, "osascript")
  writeFileSync(path, `#!/bin/sh\ntouch '${dir}/ran'\n${body}\n`)
  chmodSync(path, 0o700)
  return path
}
const ran = () => existsSync(join(dir, "ran"))

// Sends are macOS only, and Windows cannot spawn the fake's shell script.
const spawned = test.skipIf(process.platform === "win32")

describe("the pinned send script", () => {
  test("is the bytes apps/helper pins for the bridge", () => {
    const swift = readFileSync(
      new URL(
        "../../../../../apps/helper/Sources/EidoHelperKit/MessagesSend.swift",
        import.meta.url
      ),
      "utf8"
    )
    expect(swift).toContain(`"${MESSAGES_SEND_SCRIPT_SHA256}"`)
    expect(
      createHash("sha256")
        .update(readFileSync(MESSAGES_SEND_SCRIPT_PATH))
        .digest("hex")
    ).toBe(MESSAGES_SEND_SCRIPT_SHA256)
  })

  test("a changed script is never run", async () => {
    const scriptPath = join(dir, "changed.applescript")
    writeFileSync(
      scriptPath,
      `${readFileSync(MESSAGES_SEND_SCRIPT_PATH, "utf8")}-- changed\n`
    )
    const send = directMessagesSender({ command: fake("exit 0"), scriptPath })
    await expect(send(SEND)).rejects.toThrow(WriteRefusedError)
    await expect(
      directMessagesSender({
        command: fake("exit 0"),
        scriptPath: join(dir, "missing"),
      })(SEND)
    ).rejects.toThrow(WriteRefusedError)
    expect(ran()).toBe(false)
  })
})

describe("directMessagesSender", () => {
  spawned(
    "passes recipient, service and text as arguments and the script on stdin",
    async () => {
      const command = fake(
        `printf '%s\\0' "$@" > '${dir}/argv'\ncat > '${dir}/stdin'\necho sent`
      )
      await directMessagesSender({ command })(SEND)
      expect(readFileSync(join(dir, "argv"), "utf8").split("\0")).toEqual([
        "-",
        SEND.to,
        SEND.service,
        SEND.text,
        "",
      ])
      expect(readFileSync(join(dir, "stdin"))).toEqual(
        readFileSync(MESSAGES_SEND_SCRIPT_PATH)
      )
    },
    30_000
  )

  test("a text holding a NUL is refused before anything runs", async () => {
    const send = directMessagesSender({ command: fake("exit 0") })
    await expect(send({ ...SEND, text: "a\0b" })).rejects.toThrow(
      WriteRefusedError
    )
    expect(ran()).toBe(false)
  })

  spawned.each([
    "execution error: Not authorized to send Apple events to Messages. (-1743)",
    "Not authorized to send Apple events",
  ])(
    "a refused Automation permission is a refusal, nothing sent",
    async (stderr) => {
      const command = fake(`cat >/dev/null\necho "${stderr}" >&2\nexit 1`)
      await expect(
        directMessagesSender({ command })(SEND)
      ).rejects.toMatchObject({ code: "automation_denied" })
    },
    30_000
  )

  spawned.each([
    ["any other failure", "cat >/dev/null\necho 'error -1728' >&2\nexit 1"],
    ["a script over its time limit", "exec sleep 20"],
    [
      "output past the limit",
      "cat >/dev/null\nhead -c 9000 /dev/zero\nexec sleep 20",
    ],
  ])(
    "%s after the start is an unknown outcome",
    async (_name, body) => {
      const send = directMessagesSender({
        command: fake(body),
        timeoutMs: 2_000,
      })
      await expect(send(SEND)).rejects.toThrow(SessionBridgeOutcomeUnknownError)
      expect(ran()).toBe(true)
    },
    30_000
  )

  test("a program that cannot start sent nothing", async () => {
    const send = directMessagesSender({ command: join(dir, "absent") })
    await expect(send(SEND)).rejects.toThrow(SessionUnavailableError)
  }, 30_000)
})

describe("directSenderFor", () => {
  const reader = { socketPath: "/invented/reader.sock", ownerUid: 501 }

  test("gives a sender only where the gate is the owner and has no bridge", () => {
    expect(directSenderFor({ messagesReader: reader }, 501)).toBeDefined()
    // The plane split: the gate is another user, or has the bridge.
    expect(directSenderFor({ messagesReader: reader }, 299)).toBeUndefined()
    expect(
      directSenderFor({ messagesReader: reader, sessionBridge: {} }, 501)
    ).toBeUndefined()
    expect(directSenderFor({}, 501)).toBeUndefined()
  })
})
