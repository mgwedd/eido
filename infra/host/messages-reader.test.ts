import { describe, expect, it } from "vitest"

import {
  MESSAGES_READER_SOCKET_ENV,
  MESSAGES_READER_UID_ENV,
  checkMessagesReader,
  messagesReaderAgentSteps,
  messagesReaderInstallSteps,
  messagesReaderPaths,
  messagesReaderPlist,
  messagesReaderProgramArguments,
  messagesReaderRemoveSteps,
  messagesReaderSocketDirSteps,
  messagesReaderStopSteps,
  type MessagesReaderInput,
} from "./messages-reader.ts"
import {
  applySteps,
  bridgeSocketAces,
  messagesReaderSocketAces,
  planeLayout,
  planeServices,
  removeSteps,
  type PlaneInput,
  type Step,
} from "./plane.ts"

const HOME = "/Users/owner"
const ROOT = "/Library/Application Support/Eido"
const RUN_DIR = `${HOME}/Library/Application Support/eido-dev/run`
const SOCKET_DIR = `${RUN_DIR}/messages-reader`
const SOCKET = `${SOCKET_DIR}/reader.sock`
const AS_OWNER = "/usr/bin/sudo -n -u owner --"
const GATE_UID = 451
const line = (step: Step) => step.argv.join(" ")

const layout = planeLayout({
  owner: "owner",
  ownerHome: HOME,
  firstId: 451,
  env: {},
})
const paths = layout.messagesReader
const reader: MessagesReaderInput = {
  ownerUid: 501,
  reader: `${HOME}/dev/eido/apps/helper/.build/release/eido-messages-reader`,
}

const input = (over: Partial<PlaneInput> = {}): PlaneInput => ({
  layout,
  checkout: `${HOME}/dev/eido`,
  commit: "abc123",
  node: "/opt/homebrew/bin/node",
  tailnetHost: "mac.example.ts.net",
  settings: {},
  allowlist: { hosts: ["api.example.com"], local: [] },
  messagesReader: reader,
  ...over,
})

describe("the reader's paths", () => {
  it("keeps the binary in a root-owned dir of its own and the socket under the owner's run dir", () => {
    expect(paths).toEqual({
      dir: `${ROOT}/messages-reader`,
      reader: `${ROOT}/messages-reader/eido-messages-reader`,
      socketDir: SOCKET_DIR,
      socket: SOCKET,
      plistDir: `${HOME}/Library/LaunchAgents`,
      plist: `${HOME}/Library/LaunchAgents/com.eido.messages.reader.plist`,
      logDir: `${HOME}/Library/Logs/eido-dev`,
      outLog: `${HOME}/Library/Logs/eido-dev/messages-reader.out.log`,
      errLog: `${HOME}/Library/Logs/eido-dev/messages-reader.err.log`,
    })
  })
})

describe("checkMessagesReader", () => {
  it("accepts the owner's uid with an absolute path", () => {
    expect(() => {
      checkMessagesReader(paths, reader)
    }).not.toThrow()
  })

  it("refuses a uid that is not a non-negative integer", () => {
    for (const ownerUid of [-1, 1.5, Number.NaN]) {
      expect(() => {
        checkMessagesReader(paths, { ...reader, ownerUid })
      }).toThrow("the messages reader needs the owner's numeric user id")
    }
  })

  it("refuses a relative path or one holding a NUL", () => {
    for (const bad of ["eido-messages-reader", "/a\0b"]) {
      expect(() => {
        checkMessagesReader(paths, { ...reader, reader: bad })
      }).toThrow("--messages-reader must be an absolute path")
    }
  })

  it("refuses a socket path a Unix socket cannot bind", () => {
    const long = messagesReaderPaths({
      root: ROOT,
      ownerHome: HOME,
      ownerRunDir: `${RUN_DIR}/${"d".repeat(60)}`,
    })
    expect(() => {
      checkMessagesReader(long, reader)
    }).toThrow(/must be shorter than 104/)
  })

  it("allows a path of 103 bytes and refuses one of 104", () => {
    const at = (bytes: number) => {
      const base = messagesReaderPaths({
        root: ROOT,
        ownerHome: HOME,
        ownerRunDir: "/r",
      })
      const pad = bytes - Buffer.byteLength(base.socket)
      return messagesReaderPaths({
        root: ROOT,
        ownerHome: HOME,
        ownerRunDir: `/r${"d".repeat(pad)}`,
      })
    }
    expect(Buffer.byteLength(at(103).socket)).toBe(103)
    expect(() => {
      checkMessagesReader(at(103), reader)
    }).not.toThrow()
    expect(() => {
      checkMessagesReader(at(104), reader)
    }).toThrow()
  })
})

describe("the reader agent's plist", () => {
  const plist = messagesReaderPlist(paths, GATE_UID)

  it("runs in the owner's graphical session, as the owner, and starts at login", () => {
    expect(plist).toContain(
      "  <key>LimitLoadToSessionType</key>\n  <string>Aqua</string>\n"
    )
    expect(plist).toContain("  <key>RunAtLoad</key>\n  <true/>\n")
    expect(plist).toContain("  <key>KeepAlive</key>\n  <true/>\n")
    expect(plist).not.toContain("<key>UserName</key>")
    expect(plist).toContain("<string>com.eido.messages.reader</string>")
  })

  it("runs the root-owned copy with the socket and the gate's uid", () => {
    expect(messagesReaderProgramArguments(paths, GATE_UID)).toEqual([
      `${ROOT}/messages-reader/eido-messages-reader`,
      "--socket",
      SOCKET,
      "--gate-uid",
      "451",
    ])
    expect(plist).toContain(
      "  <array>\n    <string>/Library/Application Support/Eido/messages-reader/eido-messages-reader</string>\n    <string>--socket</string>\n"
    )
    expect(plist).toContain(
      "    <string>--gate-uid</string>\n    <string>451</string>\n"
    )
  })

  it("passes no secret: the environment holds PATH only", () => {
    const env = plist.slice(
      plist.indexOf("<key>EnvironmentVariables</key>"),
      plist.indexOf("<key>RunAtLoad</key>")
    )
    expect(env).toBe(
      "<key>EnvironmentVariables</key>\n  <dict>\n    <key>PATH</key>\n    <string>/usr/bin:/bin:/usr/sbin:/sbin</string>\n  </dict>\n  "
    )
  })

  it("writes its logs to the owner's private log dir, apart from the bridge's", () => {
    expect(plist).toContain(
      `  <key>StandardOutPath</key>\n  <string>${HOME}/Library/Logs/eido-dev/messages-reader.out.log</string>\n`
    )
    expect(plist).toContain(
      `  <key>StandardErrorPath</key>\n  <string>${HOME}/Library/Logs/eido-dev/messages-reader.err.log</string>\n`
    )
  })
})

describe("the install steps", () => {
  it("copy the binary into a root-owned directory as a real file, replacing anything there", () => {
    expect(messagesReaderInstallSteps(paths, reader).map(line)).toEqual([
      `/usr/bin/install -d -o root -g wheel -m 0755 ${ROOT}/messages-reader`,
      `/bin/rm -f ${paths.reader}`,
      `/usr/bin/install -o root -g wheel -m 0755 ${reader.reader} ${paths.reader}`,
    ])
  })
})

describe("the socket directory steps", () => {
  const aces = [
    { path: "/a", ace: "_eidogate allow search" },
    { path: "/b", ace: "_eidogate allow read,write,file_inherit,only_inherit" },
  ]
  const steps = messagesReaderSocketDirSteps(paths, "owner", aces)

  it("makes the directory 0700 as the owner, then adds each entry, all as the owner", () => {
    expect(steps.map(line)).toEqual([
      `${AS_OWNER} /usr/bin/install -d -m 0700 ${SOCKET_DIR}`,
      `${AS_OWNER} /bin/chmod +a _eidogate allow search /a`,
      `${AS_OWNER} /bin/chmod +a _eidogate allow read,write,file_inherit,only_inherit /b`,
    ])
  })

  it("lets none of them fail", () => {
    expect(steps.some((step) => step.mayFail === true)).toBe(false)
  })
})

describe("the agent steps", () => {
  const steps = messagesReaderAgentSteps(paths, reader, "owner", GATE_UID)

  it("create the agent and log dirs, write the plist, then reload the agent, all as the owner", () => {
    expect(steps.every((step) => line(step).startsWith(AS_OWNER))).toBe(true)
    expect(steps.map(line).filter((text) => !text.includes("sh -eu"))).toEqual([
      `${AS_OWNER} /usr/bin/install -d -m 0755 ${HOME}/Library/LaunchAgents`,
      `${AS_OWNER} /usr/bin/install -d -m 0700 ${HOME}/Library/Logs/eido-dev`,
      `${AS_OWNER} /bin/launchctl bootout gui/501/com.eido.messages.reader`,
      `${AS_OWNER} /bin/launchctl bootstrap gui/501 ${paths.plist}`,
    ])
  })

  it("validates the plist before replacing the old one, and carries the gate's uid in it", () => {
    const write = steps[2]
    expect(write?.argv.slice(9)).toEqual(["sh", paths.plist])
    expect(write?.argv[8]).toContain(
      '/usr/bin/plutil -lint "$tmp"\n/bin/mv -fh "$tmp" "$1"'
    )
    expect(write?.stdin).toBe(messagesReaderPlist(paths, GATE_UID))
  })

  it("tolerates an agent that is not loaded, and nothing else", () => {
    expect(
      steps.map((step) => [
        step.argv.includes("bootout"),
        step.mayFail === true,
      ])
    ).toEqual([
      [false, false],
      [false, false],
      [false, false],
      [true, true],
      [false, false],
    ])
  })
})

describe("the stop and remove steps", () => {
  it("stop the agent, tolerating one that is not loaded, then delete its plist and logs", () => {
    const steps = messagesReaderStopSteps(paths, "owner", 501)
    expect(steps.map((step) => [line(step), step.mayFail === true])).toEqual([
      [
        `${AS_OWNER} /bin/launchctl bootout gui/501/com.eido.messages.reader`,
        true,
      ],
      [
        `${AS_OWNER} /bin/rm -f ${paths.plist} ${paths.outLog} ${paths.errLog}`,
        false,
      ],
    ])
  })

  it("skip the stop, not the file cleanup, when the owner has no uid", () => {
    expect(
      messagesReaderStopSteps(paths, "owner", undefined).map(line)
    ).toEqual([
      `${AS_OWNER} /bin/rm -f ${paths.plist} ${paths.outLog} ${paths.errLog}`,
    ])
  })

  it("delete the socket dir as the owner and the binary dir as root", () => {
    expect(messagesReaderRemoveSteps(paths, "owner").map(line)).toEqual([
      `${AS_OWNER} /bin/rm -rf ${SOCKET_DIR}`,
      `/bin/rm -rf ${ROOT}/messages-reader`,
    ])
  })
})

describe("the socket directory's ACL", () => {
  const aces = messagesReaderSocketAces(layout).map(
    ({ path, ace }) => `${ace} @ ${path}`
  )

  it("lets the gate user search to the directory and inherit read and write on new files only", () => {
    expect(aces).toEqual([
      `_eidogate allow search @ ${SOCKET_DIR}`,
      `_eidogate allow read,write,file_inherit,only_inherit @ ${SOCKET_DIR}`,
    ])
  })

  it("shares no entry with the bridge's, so neither removal takes the other's", () => {
    const bridge = bridgeSocketAces(layout).map(
      ({ path, ace }) => `${ace} @ ${path}`
    )
    expect(aces.filter((entry) => bridge.includes(entry))).toEqual([])
  })
})

describe("the gate daemon's environment", () => {
  it("names the reader's socket and the owner's uid together", () => {
    const { env } = planeServices(input()).gate
    expect(env[MESSAGES_READER_SOCKET_ENV]).toBe(SOCKET)
    expect(env[MESSAGES_READER_UID_ENV]).toBe("501")
  })

  it("is the socket the agent listens on", () => {
    const { env } = planeServices(input()).gate
    const args = messagesReaderProgramArguments(paths, GATE_UID)
    expect(env[MESSAGES_READER_SOCKET_ENV]).toBe(
      args[args.indexOf("--socket") + 1]
    )
  })

  it("carries neither variable when no reader is planned", () => {
    const { env } = planeServices(input({ messagesReader: undefined })).gate
    expect(Object.keys(env).filter((key) => key.includes("MESSAGES"))).toEqual(
      []
    )
  })

  it("is independent of the bridge: the bridge's variables stay out when only the reader is planned", () => {
    const { env } = planeServices(input()).gate
    expect(Object.keys(env).filter((key) => key.includes("BRIDGE"))).toEqual([])
  })

  it("stops the plan on a reader setting the agent could not start with", () => {
    expect(() =>
      planeServices(input({ messagesReader: { ...reader, ownerUid: -1 } }))
    ).toThrow("numeric user id")
  })
})

describe("applySteps with the reader", () => {
  const steps = applySteps(input())
  const all = steps.map(line)
  const at = (text: string) => {
    const found = all.indexOf(text)
    expect(found, text).toBeGreaterThanOrEqual(0)
    return found
  }

  it("creates the socket dir after checking the run dir exists, before any entry names it", () => {
    const create = at(`${AS_OWNER} /usr/bin/install -d -m 0700 ${SOCKET_DIR}`)
    expect(at(`/bin/test -d ${RUN_DIR}`)).toBeLessThan(create)
    expect(create).toBeLessThan(
      at(`${AS_OWNER} /bin/chmod +a _eidogate allow search ${SOCKET_DIR}`)
    )
    expect(create).toBeLessThan(
      at(
        `${AS_OWNER} /bin/chmod +a _eidogate allow read,write,file_inherit,only_inherit ${SOCKET_DIR}`
      )
    )
  })

  it("names only the gate user in the entries on its directory, each once", () => {
    const grants = all.filter(
      (text) =>
        text.startsWith(`${AS_OWNER} /bin/chmod +a`) &&
        text.endsWith(SOCKET_DIR)
    )
    expect(grants).toHaveLength(2)
    expect(grants.every((text) => text.includes(" _eidogate allow "))).toBe(
      true
    )
    expect(new Set(grants).size).toBe(grants.length)
  })

  it("installs the copy before the agent starts and gives the agent the gate account's uid", () => {
    const copy = at(
      `/usr/bin/install -o root -g wheel -m 0755 ${reader.reader} ${paths.reader}`
    )
    const boot = at(
      `${AS_OWNER} /bin/launchctl bootstrap gui/501 ${paths.plist}`
    )
    expect(copy).toBeLessThan(boot)
    const write = steps.find((step) => step.stdin?.includes("--gate-uid"))
    expect(write?.stdin).toContain(
      "<string>--gate-uid</string>\n    <string>451</string>"
    )
  })

  it("loads the agent last, after every ACL entry it relies on", () => {
    expect(line(steps.at(-1) as Step)).toBe(
      `${AS_OWNER} /bin/launchctl bootstrap gui/501 ${paths.plist}`
    )
    const lastAcl = Math.max(
      ...all.flatMap((text, index) =>
        text.startsWith(`${AS_OWNER} /bin/chmod +a`) ? [index] : []
      )
    )
    expect(lastAcl).toBeLessThan(all.length - 1)
  })

  it("makes no reader step when the reader is not planned", () => {
    const none = applySteps(input({ messagesReader: undefined })).map(line)
    expect(none.filter((text) => /messages/.test(text))).toEqual([])
  })
})

describe("removeSteps with the reader", () => {
  const accounts = {
    users: new Map([["owner", 501]]),
    groups: new Map<string, number>(),
  }
  const removal = removeSteps(layout, accounts)
  const removed = removal.map(line)
  const at = (text: string) => {
    const found = removed.indexOf(text)
    expect(found, text).toBeGreaterThanOrEqual(0)
    return found
  }

  it("stops the agent before deleting its plist", () => {
    const stop = `${AS_OWNER} /bin/launchctl bootout gui/501/com.eido.messages.reader`
    expect(removal[at(stop)]?.mayFail).toBe(true)
    expect(at(stop)).toBeLessThan(
      at(
        `${AS_OWNER} /bin/rm -f ${paths.plist} ${paths.outLog} ${paths.errLog}`
      )
    )
  })

  it("takes back every entry the apply added, tolerating absence, before deleting the socket dir", () => {
    const added = applySteps(input())
      .filter(
        (step) =>
          line(step).startsWith(`${AS_OWNER} /bin/chmod +a `) &&
          line(step).endsWith(SOCKET_DIR)
      )
      .map((step) => step.argv.slice(7))
    expect(added).toHaveLength(2)
    for (const [ace, path] of added) {
      const drop = removal.find(
        (step) => line(step) === `${AS_OWNER} /bin/chmod -a ${ace} ${path}`
      )
      expect(drop?.mayFail, `${String(ace)} @ ${String(path)}`).toBe(true)
    }
    expect(
      at(`${AS_OWNER} /bin/chmod -a _eidogate allow search ${SOCKET_DIR}`)
    ).toBeLessThan(at(`${AS_OWNER} /bin/rm -rf ${SOCKET_DIR}`))
  })

  it("deletes the binary directory as root", () => {
    expect(removed).toContain(`/bin/rm -rf ${paths.dir}`)
  })

  it("never deletes the stack's shared log dir", () => {
    expect(removal.some((step) => step.argv.includes(paths.logDir))).toBe(false)
  })
})
