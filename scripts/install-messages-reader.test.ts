import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import path from "node:path"
import { afterEach, describe, expect, test } from "vitest"
import { isPlaneSplit } from "./helper-install.ts"
import { stackHere } from "./helper-install.test-support.ts"
import type { ReaderReply } from "../infra/stack/messages-reader-client.ts"
import {
  FULL_DISK_ACCESS_PANE,
  installMessagesReader,
  installReaderBinary,
  type InstallDeps,
} from "./install-messages-reader.ts"

const dirs: string[] = []
function temp(): string {
  // Short on purpose: the reader's socket path under a home here must fit in 104 bytes.
  const dir = mkdtempSync("/tmp/er-")
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true })
})

describe("installReaderBinary", () => {
  function world() {
    const work = temp()
    const source = path.join(work, "built")
    writeFileSync(source, "first build")
    const target = path.join(work, "messages-reader", "eido-messages-reader")
    return { source, target }
  }

  test("installs the build read-only for its owner", () => {
    const { source, target } = world()
    expect(installReaderBinary(source, target)).toBe("installed")
    expect(readFileSync(target, "utf8")).toBe("first build")
    expect(statSync(target).mode & 0o777).toBe(0o500)
  })

  test("leaves the file itself alone when the build is unchanged, so the grant survives", () => {
    const { source, target } = world()
    installReaderBinary(source, target)
    const before = statSync(target).ino
    expect(installReaderBinary(source, target)).toBe("unchanged")
    expect(statSync(target).ino).toBe(before)
  })

  test("replaces a changed build", () => {
    const { source, target } = world()
    installReaderBinary(source, target)
    writeFileSync(source, "second build")
    expect(installReaderBinary(source, target)).toBe("replaced")
    expect(readFileSync(target, "utf8")).toBe("second build")
  })

  test("refuses a directory others can write", () => {
    const { source, target } = world()
    mkdirSync(path.dirname(target))
    chmodSync(path.dirname(target), 0o777)
    expect(() => installReaderBinary(source, target)).toThrow(
      "writable by group or others"
    )
  })
})

const reply = (body: unknown): ReaderReply => ({ kind: "reply", body })
const ready = (contacts: string) =>
  reply({
    ok: true,
    result: {
      fullDiskAccess: true,
      counts: { chats: 1, messages: 1, handles: 1, attachments: 0 },
      contacts,
    },
  })
const READY = ready("granted")
const asked = (contacts: string) => reply({ ok: true, result: { contacts } })
const DENIED = reply({ ok: false, code: "no_full_disk_access" })

function world(
  options: {
    env?: Record<string, string>
    /** What stack.env says; no file when absent. */
    settings?: string
    /** The reader's answers in order; the last one repeats. */
    answers?: ReaderReply[]
    /** The answers to the Contacts request in order; the last one repeats. */
    contacts?: ReaderReply[]
    stackCodes?: number[]
    uid?: number
  } = {}
) {
  const home = temp()
  const source = path.join(home, "built")
  writeFileSync(source, "a build")
  const stackDir = path.join(home, "Library/Application Support/eido-dev")
  const files = new Map<string, string>()
  const commands: string[] = []
  const stack: string[] = []
  const out: string[] = []
  const recorded: string[] = []
  const answers = [...(options.answers ?? [READY])]
  const contacts = [...(options.contacts ?? [asked("granted")])]
  let contactsAsked = 0
  const codes = [...(options.stackCodes ?? [])]
  let now = 0
  let built = 0
  const deps: InstallDeps = {
    agent: {
      uid: options.uid ?? 501,
      home,
      exec: (command, args) => {
        commands.push([command, ...args].join(" "))
        return Promise.resolve({
          code: args[0] === "print" ? 113 : 0,
          stdout: "",
          stderr: "",
        })
      },
      files: {
        exists: (file) => files.has(file),
        read: (file) => files.get(file),
        write: (file, text) => void files.set(file, text),
        remove: (file) => files.delete(file),
        ensurePrivateDir: (dir) => void mkdirSync(dir, { recursive: true }),
      },
      now: () => now,
      sleep: (ms) => {
        now += ms
        return Promise.resolve()
      },
    },
    env: options.env ?? {},
    split: () =>
      isPlaneSplit(
        stackHere({
          env: options.env ?? {},
          ...(options.settings === undefined
            ? {}
            : { settings: options.settings }),
        }).deps
      ),
    build: () => {
      built++
      return source
    },
    doctor: () => {
      const next = answers.length > 1 ? answers.shift() : answers[0]
      return Promise.resolve(next ?? { kind: "absent" })
    },
    askContacts: () => {
      contactsAsked++
      const next = contacts.length > 1 ? contacts.shift() : contacts[0]
      return Promise.resolve(next ?? { kind: "absent" })
    },
    stack: (args) => {
      stack.push(args.join(" "))
      return codes.shift() ?? 0
    },
    record: (binary) => recorded.push(binary),
    out: (line) => out.push(line),
  }
  return {
    deps,
    commands,
    stack,
    out,
    recorded,
    stackDir,
    source,
    codes,
    built: () => built,
    contactsAsked: () => contactsAsked,
  }
}

describe("installMessagesReader", () => {
  test("installs, loads, has eido notice and connects, asking for nothing when access is there", async () => {
    const w = world()
    expect(await installMessagesReader(w.deps)).toBe(0)
    expect(
      readFileSync(
        path.join(w.stackDir, "messages-reader/eido-messages-reader"),
        "utf8"
      )
    ).toBe("a build")
    expect(w.commands.at(-1)).toContain("launchctl bootstrap gui/501")
    expect(w.commands.some((c) => c.startsWith("open"))).toBe(false)
    expect(w.stack).toEqual(["reload", "gate connect messages"])
    expect(w.recorded).toEqual([
      path.join(w.stackDir, "messages-reader/eido-messages-reader"),
    ])
  })

  test("opens the Full Disk Access pane and restarts the reader until it can read", async () => {
    const w = world({ answers: [DENIED, DENIED, READY] })
    expect(await installMessagesReader(w.deps)).toBe(0)
    expect(w.commands).toContain(`open ${FULL_DISK_ACCESS_PANE}`)
    expect(
      w.commands.filter((c) =>
        c.startsWith("launchctl kickstart -k gui/501/com.eido.messages.reader")
      )
    ).toHaveLength(2)
    expect(w.stack).toEqual(["reload", "gate connect messages"])
  })

  test("says so when eido did not start again, and still helps with the grant", async () => {
    const w = world({ stackCodes: [1] })
    expect(await installMessagesReader(w.deps)).toBe(0)
    expect(w.out).toContain(
      "eido did not start again. Run pnpm stack:doctor before going on."
    )
  })

  test("does nothing again when the reader is unchanged and answers", async () => {
    const w = world()
    await installMessagesReader(w.deps)
    w.commands.length = 0
    w.stack.length = 0
    expect(await installMessagesReader(w.deps)).toBe(0)
    expect(w.commands).toEqual([])
    expect(w.stack).toEqual(["gate connect messages"])
  })

  test("restarts the stack for an unchanged reader only when the gate cannot connect", async () => {
    const w = world()
    await installMessagesReader(w.deps)
    w.stack.length = 0
    w.codes.push(1)
    expect(await installMessagesReader(w.deps)).toBe(0)
    expect(w.stack).toEqual([
      "gate connect messages",
      "reload",
      "gate connect messages",
    ])
  })

  test("loads an unchanged reader again when it does not answer", async () => {
    const w = world({ answers: [READY, READY, { kind: "absent" }, READY] })
    await installMessagesReader(w.deps)
    w.commands.length = 0
    expect(await installMessagesReader(w.deps)).toBe(0)
    expect(w.commands.at(-1)).toContain("launchctl bootstrap gui/501")
  })

  test("says before building that a changed reader needs access again, but not at the first install", async () => {
    const w = world()
    await installMessagesReader(w.deps)
    expect(w.out.join("\n")).not.toContain("again")
    w.out.length = 0
    writeFileSync(w.source, "another build")
    const lines: string[][] = []
    const { build } = w.deps
    w.deps.build = () => {
      lines.push([...w.out])
      return build()
    }
    expect(await installMessagesReader(w.deps)).toBe(0)
    expect(lines).toEqual([
      ["If the reader changed, macOS needs Full Disk Access for it again."],
    ])
    expect(w.out.join("\n")).toContain("remove the entry and add it again")
  })

  test("asks for Contacts once access is there, saying what it is for", async () => {
    const w = world({
      answers: [ready("not_asked")],
      contacts: [asked("not_asked"), asked("granted")],
    })
    expect(await installMessagesReader(w.deps)).toBe(0)
    expect(w.contactsAsked()).toBe(2)
    expect(w.out.join("\n")).toContain("names beside numbers")
    expect(w.out.join("\n")).not.toContain("No names")
  })

  test.each([
    ["refuses", [asked("denied")], 1, "Privacy & Security > Contacts"],
    ["does not answer", [asked("not_asked")], 3, "still answer"],
    [
      "has a reader that cannot ask",
      [reply({ ok: false, code: "invalid_request" })],
      1,
      "No names",
    ],
  ])(
    "goes on without names when the owner %s",
    async (_name, contacts, tries, line) => {
      const w = world({ answers: [ready("not_asked")], contacts })
      expect(await installMessagesReader(w.deps)).toBe(0)
      expect(w.contactsAsked()).toBe(tries)
      expect(w.out.join("\n")).toContain(line)
      expect(w.stack).toEqual(["reload", "gate connect messages"])
    }
  )

  test("does not ask for Contacts again after a no", async () => {
    const w = world({ answers: [ready("denied")] })
    expect(await installMessagesReader(w.deps)).toBe(0)
    expect(w.contactsAsked()).toBe(0)
  })

  test("gives up after five minutes without the grant, and connects nothing", async () => {
    const w = world({ answers: [DENIED] })
    expect(await installMessagesReader(w.deps)).toBe(1)
    expect(w.stack).toEqual(["reload"])
    expect(w.out.at(-1)).toContain("No Full Disk Access yet")
  })

  test("stops at once on a chat.db the reader does not know", async () => {
    const w = world({
      answers: [reply({ ok: false, code: "schema_mismatch" })],
    })
    expect(await installMessagesReader(w.deps)).toBe(1)
    expect(w.commands.some((c) => c.startsWith("open"))).toBe(false)
    expect(w.stack).toEqual(["reload"])
  })

  test("points at the reader's log when it never answers", async () => {
    const w = world({ answers: [{ kind: "absent" }] })
    expect(await installMessagesReader(w.deps)).toBe(1)
    expect(w.out.at(-1)).toContain("messages-reader.err.log")
  })

  test("names the connect command when the gate does not come up", async () => {
    const w = world({ stackCodes: [0, 1, 1, 1, 1, 1] })
    expect(await installMessagesReader(w.deps)).toBe(1)
    expect(w.stack).toHaveLength(6)
    expect(w.out.at(-1)).toBe("Then run: pnpm stack:gate connect messages")
  })

  test.each([
    ["the environment", { env: { EIDO_STACK_PLANE: "split" } }],
    ["stack.env", { settings: "EIDO_STACK_PLANE=split\n" }],
  ])(
    "refuses the split plane set in %s before building",
    async (_name, options) => {
      const w = world(options)
      await expect(installMessagesReader(w.deps)).rejects.toThrow("plane")
      expect(w.built()).toBe(0)
      expect(w.commands).toEqual([])
    }
  )

  test("builds nothing while the setting that names the plane is damaged", async () => {
    const w = world({ settings: "EIDO_STACK_PLANE='split\n" })
    await expect(installMessagesReader(w.deps)).rejects.toThrow(
      "EIDO_STACK_PLANE: line 1 cannot be read"
    )
    expect(w.built()).toBe(0)
  })

  test("refuses to run as root", async () => {
    const w = world({ uid: 0 })
    await expect(installMessagesReader(w.deps)).rejects.toThrow("not as root")
    expect(w.built()).toBe(0)
  })
})
