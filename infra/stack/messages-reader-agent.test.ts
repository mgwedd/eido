import { describe, expect, it } from "vitest"

import type { EventKitAgentDeps } from "./eventkit-helper-agent.ts"
import {
  kickstartReaderArgs,
  loadMessagesReaderAgent,
  loginReaderPlist,
  loginReaderPaths,
  readerAccess,
  readerAgentIsCurrent,
  readerContacts,
} from "./messages-reader-agent.ts"
import type { ReaderReply } from "./messages-reader-client.ts"

const STACK = "/home/u/Library/Application Support/eido-dev"

function deps(uid = 501) {
  const calls: string[] = []
  const files = new Map<string, string>()
  const value: EventKitAgentDeps = {
    uid,
    home: "/home/u",
    exec: (command, args) => {
      calls.push(`${command} ${args.join(" ")}`)
      // `print` fails: nothing is loaded yet.
      return Promise.resolve({
        code: args[0] === "print" ? 113 : 0,
        stdout: "",
        stderr: "",
      })
    },
    files: {
      exists: (path) => files.has(path),
      read: (path) => files.get(path),
      write: (path, text) => {
        calls.push(`write ${path}`)
        files.set(path, text)
      },
      remove: (path) => files.delete(path),
      ensurePrivateDir: (path) => calls.push(`private ${path}`),
    },
    now: () => 0,
    sleep: () => Promise.resolve(),
  }
  return { calls, files, value }
}

describe("the login stack's reader agent", () => {
  it("runs the stack's own binary with the owner as the gate, and says so", () => {
    const plist = loginReaderPlist(loginReaderPaths(STACK, "/home/u"), 501)
    const args = [...plist.matchAll(/^ {4}<string>(.*)<\/string>$/gm)]
      .map((match) => match[1])
      .slice(0, 6)
    expect(args).toEqual([
      `${STACK}/messages-reader/eido-messages-reader`,
      "--socket",
      `${STACK}/run/messages-reader/reader.sock`,
      "--gate-uid",
      "501",
      "--gate-is-owner",
    ])
    expect(plist).toContain("<string>com.eido.messages.reader</string>")
    expect(plist).toContain("<key>KeepAlive</key>")
  })

  it("makes the socket's directory private before launchd starts the reader", async () => {
    const d = deps()
    await loadMessagesReaderAgent(d.value, STACK)
    const plist = "/home/u/Library/LaunchAgents/com.eido.messages.reader.plist"
    expect(d.calls).toEqual([
      `private ${STACK}/run/messages-reader`,
      "private /home/u/Library/Logs/eido-dev",
      "launchctl print gui/501/com.eido.messages.reader",
      `write ${plist}`,
      `launchctl bootstrap gui/501 ${plist}`,
    ])
  })

  it("knows its own plist from a missing or different one", async () => {
    const d = deps()
    expect(readerAgentIsCurrent(d.value, STACK)).toBe(false)
    const { plist } = await loadMessagesReaderAgent(d.value, STACK)
    expect(readerAgentIsCurrent(d.value, STACK)).toBe(true)
    d.files.set(plist, "<plist/>")
    expect(readerAgentIsCurrent(d.value, STACK)).toBe(false)
  })

  it("refuses a stack directory too deep for a Unix socket, before loading anything", async () => {
    const d = deps()
    await expect(
      loadMessagesReaderAgent(d.value, `/home/u/${"d".repeat(90)}`)
    ).rejects.toThrow("Unix socket path")
    expect(d.calls).toEqual([])
  })

  it("restarts the reader in the owner's gui domain", () => {
    expect(kickstartReaderArgs(501)).toEqual([
      "kickstart",
      "-k",
      "gui/501/com.eido.messages.reader",
    ])
  })
})

describe("readerAccess", () => {
  const reply = (body: unknown): ReaderReply => ({ kind: "reply", body })
  const counts = { chats: 1, messages: 2, handles: 3, attachments: 4 }

  it.each([
    [
      "access",
      reply({ ok: true, result: { fullDiskAccess: true, counts } }),
      "ready",
    ],
    [
      "no access in the answer",
      reply({ ok: true, result: { fullDiskAccess: false, counts: null } }),
      "no_full_disk_access",
    ],
    [
      "a refusal for no access",
      reply({ ok: false, code: "no_full_disk_access" }),
      "no_full_disk_access",
    ],
    [
      "an unknown chat.db",
      reply({ ok: false, code: "schema_mismatch" }),
      "schema_mismatch",
    ],
    [
      "another refusal",
      reply({ ok: false, code: "not_permitted" }),
      "unreachable",
    ],
    ["a foreign envelope", reply({ ok: "yes" }), "schema_mismatch"],
    ["a foreign result", reply({ ok: true, result: {} }), "schema_mismatch"],
    ["no socket", { kind: "absent" }, "unreachable"],
  ] as const)("reads %s", (_name, answer, access) => {
    expect(readerAccess(answer)).toBe(access)
  })
})

describe("readerContacts", () => {
  const reply = (body: unknown): ReaderReply => ({ kind: "reply", body })
  const counts = { chats: 1, messages: 2, handles: 3, attachments: 4 }
  const doctor = { fullDiskAccess: true, counts }

  it.each([
    [
      "a doctor answer",
      reply({ ok: true, result: { ...doctor, contacts: "denied" } }),
      "denied",
    ],
    [
      "an ask_contacts answer",
      reply({ ok: true, result: { contacts: "granted" } }),
      "granted",
    ],
    ["an older reader", reply({ ok: true, result: doctor }), undefined],
    ["a refusal", reply({ ok: false, code: "invalid_request" }), undefined],
    ["no socket", { kind: "absent" }, undefined],
  ] as const)("reads %s", (_name, answer, contacts) => {
    expect(readerContacts(answer)).toBe(contacts)
  })
})
