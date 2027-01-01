import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest"
import { InMemoryVault } from "../vault/vault"
import {
  BRIDGE_PASSWORD_KEY,
  MAX_MESSAGE_BYTES,
  createProtonBridge,
  imapOptions,
  parseFallbackId,
  rawSha256,
  smtpOptions,
} from "./bridge"
import type { EntryPage, ProtonBridge } from "./bridge"
import type { BridgeConfig } from "./config"
import { BridgeError } from "./errors"
import { closedPort, rawMessage, startFakeBridge } from "./fake-bridge"
import { createTestCertificate } from "./test-certificate"
import type {
  FakeBridge,
  FakeBridgeOptions,
  FakeMailbox,
  FakeMessage,
} from "./fake-bridge"

const USER = "assistant@example.invalid"
const PASSWORD = "synthetic-bridge-password-3c9e"

const opened: FakeBridge[] = []
afterEach(async () => {
  await Promise.all(opened.splice(0).map((fake) => fake.close()))
})

function config(fake: Pick<FakeBridge, "imapPort" | "smtpPort">): BridgeConfig {
  return {
    host: "127.0.0.1",
    imapPort: fake.imapPort,
    smtpPort: fake.smtpPort,
    tls: "none",
    username: USER,
    searchFolders: ["INBOX", "Archive"],
  }
}

async function start(
  options: Partial<FakeBridgeOptions> = {},
  /** The vault's password; null leaves the vault empty. */
  password: string | null = PASSWORD
): Promise<{ fake: FakeBridge; bridge: ProtonBridge; vault: InMemoryVault }> {
  const fake = await startFakeBridge({
    username: USER,
    password: PASSWORD,
    ...options,
  })
  opened.push(fake)
  const vault = new InMemoryVault()
  if (password !== null) await vault.set(BRIDGE_PASSWORD_KEY, password)
  return {
    fake,
    vault,
    bridge: createProtonBridge({ config: config(fake), vault }),
  }
}

function box(
  uidValidity: number,
  messages: { uid: number; raw: Buffer; reportedSize?: number }[]
): FakeMailbox {
  const last = messages.at(-1)?.uid ?? 0
  return {
    uidValidity,
    uidNext: last + 1,
    messages: messages.map((message) => ({ ...message, flags: [] })),
  }
}

const first = rawMessage({
  messageId: "<first@example.invalid>",
  subject: "One",
  body: "lorem",
})
const second = rawMessage({
  messageId: "<second@example.invalid>",
  subject: "Two",
  body: "ipsum",
  references: "<first@example.invalid>",
  replyTo: "Desk <desk@example.invalid>",
  cc: "Carol <carol@example.invalid>, dave@example.invalid",
})

function mailboxes(): Record<string, FakeMailbox> {
  return {
    INBOX: box(1700000001, [
      { uid: 3, raw: first },
      { uid: 7, raw: second },
    ]),
    Drafts: box(1700000002, []),
    Trash: box(1700000003, []),
    Archive: { ...box(1700000004, []), listFlags: [] },
    Folders: { ...box(1700000005, []), listFlags: ["\\Noselect"] },
  }
}

/** Every client command that could flag, expunge or remove mail. */
function destructive(commands: readonly string[]): string[] {
  return commands.filter((command) =>
    /^(UID )?(EXPUNGE|STORE|CLOSE|DELETE)\b|\\Deleted/i.test(command)
  )
}

describe("connection options", () => {
  const base: BridgeConfig = {
    host: "127.0.0.1",
    imapPort: 1143,
    smtpPort: 1025,
    tls: "starttls",
    certificatePem: "synthetic certificate",
    certificateSha256: "a".repeat(64),
    username: USER,
    searchFolders: ["INBOX"],
  }

  it("requires STARTTLS and the pinned certificate on both protocols", () => {
    expect(imapOptions(base, PASSWORD)).toMatchObject({
      host: "127.0.0.1",
      port: 1143,
      secure: false,
      doSTARTTLS: true,
      tls: { rejectUnauthorized: true, ca: "synthetic certificate" },
      logger: false,
    })
    expect(smtpOptions(base, PASSWORD)).toMatchObject({
      host: "127.0.0.1",
      port: 1025,
      secure: false,
      requireTLS: true,
      ignoreTLS: false,
      tls: { rejectUnauthorized: true, ca: "synthetic certificate" },
      name: "localhost",
      logger: false,
      disableFileAccess: true,
      disableUrlAccess: true,
    })
  })

  it("uses implicit TLS and verifies the certificate in tls mode", () => {
    const tls = { ...base, tls: "tls" as const }
    expect(imapOptions(tls, PASSWORD)).toMatchObject({
      secure: true,
      doSTARTTLS: false,
      tls: { rejectUnauthorized: true },
    })
    expect(smtpOptions(tls, PASSWORD)).toMatchObject({
      secure: true,
      requireTLS: false,
      ignoreTLS: false,
    })
  })

  it("keeps clear-text mode only for direct test fixtures", () => {
    const none = { ...base, tls: "none" as const }
    expect(imapOptions(none, PASSWORD)).toMatchObject({
      secure: false,
      doSTARTTLS: false,
    })
    expect(smtpOptions(none, PASSWORD)).toMatchObject({
      secure: false,
      requireTLS: false,
      ignoreTLS: true,
    })
  })
})

describe("certificate pinning against an implicit-TLS fake Bridge", () => {
  let pinned: ReturnType<typeof createTestCertificate>
  let other: ReturnType<typeof createTestCertificate>
  // createTestCertificate runs openssl synchronously, twice here. On a loaded windows-latest
  // runner that exceeded Vitest's 10 s hook default (#898); the budget bounds a hang, not a speed.
  beforeAll(() => {
    pinned = createTestCertificate()
    other = createTestCertificate()
  }, 60_000)
  afterAll(() => {
    pinned.cleanup()
    other.cleanup()
  })

  async function bridgeFor(
    cert: ReturnType<typeof createTestCertificate>,
    expectedSha256 = pinned.sha256
  ) {
    const fake = await startFakeBridge({
      username: USER,
      password: PASSWORD,
      implicitTls: { cert: cert.cert, key: cert.key },
    })
    opened.push(fake)
    const trust: boolean[] = []
    const vault = new InMemoryVault()
    await vault.set(BRIDGE_PASSWORD_KEY, PASSWORD)
    const bridge = createProtonBridge({
      config: {
        host: "127.0.0.1",
        imapPort: fake.imapPort,
        smtpPort: fake.smtpPort,
        tls: "tls",
        certificatePem: pinned.cert,
        certificateSha256: expectedSha256,
        username: USER,
        searchFolders: ["INBOX"],
      },
      vault,
      onCertificate: (trusted) => trust.push(trusted),
    })
    return { fake, bridge, trust }
  }

  it("connects through the pinned certificate on IMAP and SMTP", async () => {
    const { fake, bridge } = await bridgeFor(pinned)
    expect(await bridge.listFolders()).toContain("INBOX")
    await bridge.send({ to: ["guest@example.invalid"], text: "synthetic" })
    expect(fake.imapCommands).toContain("LOGIN <redacted>")
    expect(fake.smtpCommands.some((line) => line.startsWith("AUTH"))).toBe(true)
  })

  it("refuses a peer whose trusted certificate does not match the configured fingerprint", async () => {
    const { fake, bridge } = await bridgeFor(pinned, other.sha256)
    await expect(bridge.listFolders()).rejects.toMatchObject({
      code: "handshake_failed",
    })
    expect(fake.imapLines.some((line) => line.includes("LOGIN"))).toBe(false)
  })

  it("refuses a different certificate before IMAP LOGIN or SMTP AUTH", async () => {
    const { fake, bridge } = await bridgeFor(other)
    await expect(bridge.listFolders()).rejects.toMatchObject({
      code: "handshake_failed",
    })
    await expect(
      bridge.send({ to: ["guest@example.invalid"], text: "synthetic" })
    ).rejects.toMatchObject({ code: "handshake_failed" })
    expect(fake.imapLines.some((line) => line.includes("LOGIN"))).toBe(false)
    expect(fake.smtpLines.some((line) => line.startsWith("AUTH"))).toBe(false)
  })

  it("says whether Bridge still shows the pinned certificate", async () => {
    const same = await bridgeFor(pinned)
    await same.bridge.listFolders()
    expect(same.trust).toEqual([true])
    const changed = await bridgeFor(other)
    await expect(changed.bridge.listFolders()).rejects.toThrow()
    expect(changed.trust).toEqual([false])
    const unpinned = await bridgeFor(pinned, other.sha256)
    await expect(unpinned.bridge.listFolders()).rejects.toThrow()
    expect(unpinned.trust).toEqual([false])
  })
})

describe("certificate pinning against a STARTTLS fake Bridge", () => {
  let pinned: ReturnType<typeof createTestCertificate>
  let other: ReturnType<typeof createTestCertificate>
  // createTestCertificate runs openssl synchronously, twice here. On a loaded windows-latest
  // runner that exceeded Vitest's 10 s hook default (#898); the budget bounds a hang, not a speed.
  beforeAll(() => {
    pinned = createTestCertificate()
    other = createTestCertificate()
  }, 60_000)
  afterAll(() => {
    pinned.cleanup()
    other.cleanup()
  })

  async function bridgeFor(
    cert: ReturnType<typeof createTestCertificate>,
    expectedSha256 = pinned.sha256
  ) {
    const fake = await startFakeBridge({
      username: USER,
      password: PASSWORD,
      starttls: { cert: cert.cert, key: cert.key },
    })
    opened.push(fake)
    const vault = new InMemoryVault()
    await vault.set(BRIDGE_PASSWORD_KEY, PASSWORD)
    const bridge = createProtonBridge({
      config: {
        host: "127.0.0.1",
        imapPort: fake.imapPort,
        smtpPort: fake.smtpPort,
        tls: "starttls",
        certificatePem: pinned.cert,
        certificateSha256: expectedSha256,
        username: USER,
        searchFolders: ["INBOX"],
      },
      vault,
    })
    return { fake, bridge }
  }

  it("upgrades with STARTTLS before IMAP LOGIN and SMTP AUTH, then works", async () => {
    const { fake, bridge } = await bridgeFor(pinned)
    expect(await bridge.listFolders()).toContain("INBOX")
    await bridge.send({ to: ["guest@example.invalid"], text: "synthetic" })
    expect(fake.sent).toHaveLength(1)
    const imapStart = fake.imapCommands.indexOf("STARTTLS")
    const imapLogin = fake.imapCommands.indexOf("LOGIN <redacted>")
    expect(imapStart).toBeGreaterThanOrEqual(0)
    expect(imapLogin).toBeGreaterThan(imapStart)
    const smtpStart = fake.smtpCommands.indexOf("STARTTLS")
    const smtpAuth = fake.smtpCommands.findIndex((line) =>
      line.startsWith("AUTH")
    )
    expect(smtpStart).toBeGreaterThanOrEqual(0)
    expect(smtpAuth).toBeGreaterThan(smtpStart)
  })

  it("refuses a different certificate after STARTTLS, before IMAP LOGIN or SMTP AUTH", async () => {
    const { fake, bridge } = await bridgeFor(other)
    await expect(bridge.listFolders()).rejects.toMatchObject({
      code: "handshake_failed",
    })
    await expect(
      bridge.send({ to: ["guest@example.invalid"], text: "synthetic" })
    ).rejects.toMatchObject({ code: "handshake_failed" })
    expect(fake.imapCommands).toContain("STARTTLS")
    expect(fake.smtpCommands).toContain("STARTTLS")
    expect(fake.imapLines.some((line) => line.includes("LOGIN"))).toBe(false)
    expect(fake.smtpLines.some((line) => line.startsWith("AUTH"))).toBe(false)
    expect(fake.sent).toEqual([])
  })

  it("refuses a trusted certificate whose fingerprint is not the pin, before LOGIN or AUTH", async () => {
    const { fake, bridge } = await bridgeFor(pinned, other.sha256)
    await expect(bridge.listFolders()).rejects.toMatchObject({
      code: "handshake_failed",
    })
    await expect(
      bridge.send({ to: ["guest@example.invalid"], text: "synthetic" })
    ).rejects.toMatchObject({ code: "handshake_failed" })
    expect(fake.imapLines.some((line) => line.includes("LOGIN"))).toBe(false)
    expect(fake.smtpLines.some((line) => line.startsWith("AUTH"))).toBe(false)
  })
})

describe("parseFallbackId", () => {
  it("splits core's fallback id, keeping colons in the folder", () => {
    expect(parseFallbackId("proton:Folders/a:b:1700000001:42")).toEqual({
      folder: "Folders/a:b",
      uidValidity: "1700000001",
      uid: 42,
    })
  })

  it.each([
    "<a@example.invalid>",
    "proton:INBOX:1:0",
    "proton:INBOX:x:1",
    "proton::1:2",
  ])("rejects %j", (id) => {
    expect(parseFallbackId(id)).toBeUndefined()
  })
})

describe("reads against the fake Bridge", () => {
  it("lists, selects and fetches a mailbox through modified UTF-7 paths", async () => {
    const folder = "Entwürfe & Arbeit"
    const { bridge, fake } = await start({
      mailboxes: {
        ...mailboxes(),
        [folder]: box(1700000042, [{ uid: 4, raw: first }]),
      },
    })

    expect(await bridge.listFolders()).toContain(folder)
    expect(await bridge.folderState(folder)).toEqual({
      uidValidity: "1700000042",
      uidNext: 5,
    })
    expect(await bridge.fetchRaw(folder, 1, 10)).toEqual({
      messages: [{ uid: 4, raw: first }],
      skipped: [],
    })
    expect(
      fake.imapCommands.some(
        (command) => command.startsWith("EXAMINE") && command.includes("&APw-")
      )
    ).toBe(true)
  })

  it("lists selectable folders only", async () => {
    const { bridge } = await start({ mailboxes: mailboxes() })
    expect((await bridge.listFolders()).sort()).toEqual([
      "Archive",
      "Drafts",
      "INBOX",
      "Trash",
    ])
  })

  it("returns a folder's UIDVALIDITY and UIDNEXT, and undefined for an unknown folder", async () => {
    const { bridge } = await start({ mailboxes: mailboxes() })
    expect(await bridge.folderState("INBOX")).toEqual({
      uidValidity: "1700000001",
      uidNext: 8,
    })
    expect(await bridge.folderState("Nowhere")).toBeUndefined()
  })

  it("fetches raw bytes from fromUid, ascending, within the limit, read-only", async () => {
    const { bridge, fake } = await start({ mailboxes: mailboxes() })
    const page = await bridge.fetchRaw("INBOX", 1, 1)
    expect(page).toEqual({ messages: [{ uid: 3, raw: first }], skipped: [] })
    const rest = await bridge.fetchRaw("INBOX", 4, 10)
    expect(rest).toEqual({ messages: [{ uid: 7, raw: second }], skipped: [] })
    expect(await bridge.fetchRaw("INBOX", 8, 10)).toEqual({
      messages: [],
      skipped: [],
    })
    expect(fake.imapCommands.filter((c) => c.startsWith("SELECT"))).toEqual([])
    expect(
      fake.imapCommands.filter((c) => c.startsWith("EXAMINE"))
    ).toHaveLength(3)
  })

  it("delivers the headers a receiving host added, topmost first and unchanged", async () => {
    const authenticated = rawMessage({
      messageId: "<auth@example.com>",
      subject: "Signed",
      body: "lorem",
      received: [
        'Authentication-Results: mailin042.protonmail.ch;\r\n dkim=pass (2048-bit key) header.d=example.com header.b="AbCd";\r\n dmarc=pass (p=none dis=none) header.from=example.com',
        "Authentication-Results: relay.example.com; spf=pass",
      ],
    })
    const { bridge } = await start({
      mailboxes: { INBOX: box(1700000001, [{ uid: 1, raw: authenticated }]) },
    })

    const page = await bridge.fetchRaw("INBOX", 1, 10)

    const text = page?.messages[0]?.raw.toString("utf8") ?? ""
    expect(text.split("\r\n").slice(0, 5)).toEqual([
      "Authentication-Results: mailin042.protonmail.ch;",
      ' dkim=pass (2048-bit key) header.d=example.com header.b="AbCd";',
      " dmarc=pass (p=none dis=none) header.from=example.com",
      "Authentication-Results: relay.example.com; spf=pass",
      "From: Sender <sender@example.invalid>",
    ])
  })

  it("returns undefined for an unknown folder without opening it", async () => {
    const { bridge, fake } = await start({ mailboxes: mailboxes() })
    expect(await bridge.fetchRaw("Nowhere", 1, 10)).toBeUndefined()
    expect(fake.imapCommands.some((c) => c.startsWith("EXAMINE"))).toBe(false)
  })

  it("skips a message over the per-message cap and stops at the page budget", async () => {
    const big = Buffer.concat([
      first,
      Buffer.alloc(MAX_MESSAGE_BYTES + 1 - first.length, 0x61),
    ])
    const half = Buffer.concat([first, Buffer.alloc(17 * 1024 * 1024, 0x62)])
    const { bridge } = await start({
      mailboxes: {
        INBOX: box(1700000001, [
          { uid: 1, raw: big },
          { uid: 2, raw: first },
          { uid: 3, raw: half },
          { uid: 4, raw: half },
        ]),
        Drafts: box(1700000002, []),
        Trash: box(1700000003, []),
      },
    })
    const page = await bridge.fetchRaw("INBOX", 1, 10)
    // UID 1 is over 25 MiB; UID 4 would take the page past 32 MiB, so the page ends at UID 3.
    expect(page?.skipped).toEqual([1])
    expect(page?.messages.map((message) => message.uid)).toEqual([2, 3])
    expect(page?.messages[1]?.raw.length).toBe(half.length)
  })

  it("counts the real bytes of a message whose size Bridge omits toward the page cap", async () => {
    const half = Buffer.concat([first, Buffer.alloc(17 * 1024 * 1024, 0x62)])
    const { bridge } = await start({
      omitSize: true,
      mailboxes: {
        INBOX: box(1700000001, [
          { uid: 1, raw: half },
          { uid: 2, raw: half },
        ]),
        Drafts: box(1700000002, []),
        Trash: box(1700000003, []),
      },
    })
    const page = await bridge.fetchRaw("INBOX", 1, 10)
    // Both count as 0 by report, but 17 MiB twice passes 32 MiB: the page ends before UID 2.
    expect(page?.messages.map((message) => message.uid)).toEqual([1])
    const next = await bridge.fetchRaw("INBOX", 2, 10)
    expect(next?.messages.map((message) => message.uid)).toEqual([2])
  })

  it("does not report a later skipped UID past a message stopped by the real-byte budget", async () => {
    const half = Buffer.concat([first, Buffer.alloc(17 * 1024 * 1024, 0x62)])
    const big = Buffer.concat([
      first,
      Buffer.alloc(MAX_MESSAGE_BYTES + 1 - first.length, 0x61),
    ])
    const { bridge } = await start({
      mailboxes: {
        INBOX: box(1700000001, [
          { uid: 1, raw: half },
          { uid: 2, raw: half, reportedSize: 0 },
          { uid: 3, raw: big },
        ]),
        Drafts: box(1700000002, []),
        Trash: box(1700000003, []),
      },
    })
    const page = await bridge.fetchRaw("INBOX", 1, 10)
    expect(page?.messages.map((message) => message.uid)).toEqual([1])
    expect(page?.skipped).toEqual([])
    const next = await bridge.fetchRaw("INBOX", 2, 10)
    expect(next?.messages.map((message) => message.uid)).toEqual([2])
    expect(next?.skipped).toEqual([3])
  })

  it("skips a message over the per-message cap whose size Bridge omits", async () => {
    const big = Buffer.concat([
      first,
      Buffer.alloc(MAX_MESSAGE_BYTES + 1 - first.length, 0x61),
    ])
    const { bridge } = await start({
      omitSize: true,
      mailboxes: {
        INBOX: box(1700000001, [
          { uid: 1, raw: big },
          { uid: 2, raw: first },
        ]),
        Drafts: box(1700000002, []),
        Trash: box(1700000003, []),
      },
    })
    const page = await bridge.fetchRaw("INBOX", 1, 10)
    expect(page?.skipped).toEqual([1])
    expect(page?.messages).toEqual([{ uid: 2, raw: first }])
  })

  it("opens at most the configured number of sessions for parallel reads and refuses the rest", async () => {
    const fake = await startFakeBridge({
      username: USER,
      password: PASSWORD,
      mailboxes: mailboxes(),
      fetchDelayMs: 150,
    })
    opened.push(fake)
    const vault = new InMemoryVault()
    await vault.set(BRIDGE_PASSWORD_KEY, PASSWORD)
    const bridge = createProtonBridge({
      config: config(fake),
      vault,
      maxConcurrentReads: 2,
    })
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () => bridge.fetchRaw("INBOX", 1, 10))
    )
    const refused = results.filter(
      (result) =>
        result.status === "rejected" &&
        result.reason instanceof BridgeError &&
        result.reason.code === "busy"
    )
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(2)
    expect(refused).toHaveLength(3)
    expect(fake.imapSessions.peak).toBe(2)
    // The slots are free again once those reads end.
    expect((await bridge.fetchRaw("INBOX", 1, 10))?.messages).toHaveLength(2)
  })

  it("runs one mail read at a time by default, across read kinds", async () => {
    const fake = await startFakeBridge({
      username: USER,
      password: PASSWORD,
      mailboxes: mailboxes(),
      fetchDelayMs: 150,
    })
    opened.push(fake)
    const vault = new InMemoryVault()
    await vault.set(BRIDGE_PASSWORD_KEY, PASSWORD)
    const bridge = createProtonBridge({ config: config(fake), vault })
    const [page, folders, state] = await Promise.allSettled([
      bridge.fetchRaw("INBOX", 1, 10),
      bridge.listFolders(),
      bridge.folderState("INBOX"),
    ])
    expect(page.status).toBe("fulfilled")
    expect(folders).toMatchObject({ status: "rejected" })
    expect(state).toMatchObject({ status: "rejected" })
    expect(fake.imapSessions.peak).toBe(1)
  })

  it("frees the read slot when a read fails", async () => {
    const { bridge, vault } = await start({ mailboxes: mailboxes() })
    await vault.set(BRIDGE_PASSWORD_KEY, "")
    await expect(bridge.listFolders()).rejects.toMatchObject({
      code: "auth_failed",
    })
    await vault.set(BRIDGE_PASSWORD_KEY, PASSWORD)
    await expect(bridge.listFolders()).resolves.toContain("INBOX")
  })

  it("finds a message by Message-ID in the search folders, with its envelope", async () => {
    const { bridge } = await start({ mailboxes: mailboxes() })
    const found = await bridge.find("<second@example.invalid>")
    expect(found).toMatchObject({
      folder: "INBOX",
      uid: 7,
      raw: second,
      messageId: "<second@example.invalid>",
      references: "<first@example.invalid>",
      subject: "Two",
      from: [{ name: "Sender", address: "sender@example.invalid" }],
      replyTo: [{ name: "Desk", address: "desk@example.invalid" }],
      to: [{ name: "Owner", address: "owner@example.invalid" }],
      cc: [
        { name: "Carol", address: "carol@example.invalid" },
        { address: "dave@example.invalid" },
      ],
    })
  })

  it("names messages by their envelopes and leaves out one that is not there", async () => {
    const { bridge } = await start({ mailboxes: mailboxes() })
    const found = await bridge.summaries([
      "<second@example.invalid>",
      "<nobody@example.invalid>",
    ])
    expect([...found.keys()]).toEqual(["<second@example.invalid>"])
    expect(found.get("<second@example.invalid>")).toMatchObject({
      subject: "Two",
      from: "Sender <sender@example.invalid>",
    })
  })

  it("matches the exact Message-ID, not a substring of another one", async () => {
    const { bridge } = await start({ mailboxes: mailboxes() })
    expect(await bridge.locate("second@example")).toBeUndefined()
    expect(await bridge.locate("<nobody@example.invalid>")).toBeUndefined()
  })

  it("locates core's fallback id only while the folder's UIDVALIDITY matches", async () => {
    const { bridge } = await start({ mailboxes: mailboxes() })
    expect(await bridge.locate("proton:INBOX:1700000001:3")).toEqual({
      folder: "INBOX",
      uid: 3,
    })
    expect(await bridge.locate("proton:INBOX:1600000000:3")).toBeUndefined()
    expect(await bridge.locate("proton:Nowhere:1700000001:3")).toBeUndefined()
    expect(await bridge.find("proton:INBOX:1700000001:5")).toBeUndefined()
  })

  it("does not locate a fallback id whose UID the folder does not hold", async () => {
    const { bridge } = await start({ mailboxes: mailboxes() })
    expect(await bridge.locate("proton:INBOX:1700000001:5")).toBeUndefined()
  })

  it("locates one message that is in several folders, and none when another has its id", async () => {
    const { bridge, fake } = await start({
      mailboxes: {
        ...mailboxes(),
        Archive: box(1700000004, [{ uid: 1, raw: first }]),
      },
    })
    const id = "<first@example.invalid>"
    expect(await bridge.locate(id)).toEqual({ folder: "INBOX", uid: 3 })
    const other = rawMessage({ messageId: id, subject: "One", body: "other" })
    fake.mailboxes
      .get("Archive")
      ?.messages.push({ uid: 2, raw: other, flags: [] })
    await expect(bridge.locate(id)).rejects.toMatchObject({
      code: "id_shared",
    })
  })

  it("locates no message by a fallback id that another has as its Message-ID", async () => {
    const id = "proton:INBOX:1700000001:3"
    const { bridge } = await start({
      mailboxes: {
        ...mailboxes(),
        Archive: box(1700000004, [
          {
            uid: 1,
            raw: rawMessage({ messageId: id, subject: "One", body: "other" }),
          },
        ]),
      },
    })
    await expect(bridge.locate(id)).rejects.toMatchObject({
      code: "id_shared",
    })
  })

  it("with a hash, finds only the message with exactly those bytes", async () => {
    const copy = rawMessage({
      messageId: "<first@example.invalid>",
      subject: "One",
      body: "planted",
    })
    const { bridge } = await start({
      mailboxes: {
        INBOX: box(1700000001, [
          { uid: 3, raw: first },
          { uid: 5, raw: copy },
        ]),
      },
    })
    expect(await bridge.find("<first@example.invalid>")).toMatchObject({
      uid: 3,
    })
    expect(
      await bridge.find("<first@example.invalid>", rawSha256(copy))
    ).toMatchObject({ uid: 5, raw: copy })
    expect(
      await bridge.find("proton:INBOX:1700000001:3", rawSha256(copy))
    ).toBeUndefined()
    expect(
      await bridge.find("<first@example.invalid>", "0f".repeat(32))
    ).toBeUndefined()
  })

  it("hashes raw bytes as lowercase hex SHA-256", () => {
    // SHA-256 of "abc" (FIPS 180-2, appendix B.1).
    expect(rawSha256(Buffer.from("abc"))).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    )
  })
})

describe("listFlags against the fake Bridge", () => {
  const OCTOBER = new Date("2026-10-01T00:00:00.000Z")
  const flagged = (
    uid: number,
    raw: Buffer,
    flags: string[] = [],
    received = "2026-10-19"
  ) => ({ uid, raw, flags, received })

  it("lists ids and read states since the day, newest first, and changes nothing", async () => {
    const messages = [
      flagged(2, first, ["\\Seen"], "2026-09-30"),
      flagged(3, first, ["\\Seen"], "2026-10-01"),
      flagged(7, second, ["\\Flagged"]),
    ]
    const { fake, bridge } = await start({
      mailboxes: { INBOX: { uidValidity: 17, uidNext: 8, messages } },
    })
    const before = structuredClone(messages.map((message) => message.flags))

    expect(await bridge.listFlags("INBOX", OCTOBER)).toEqual({
      messages: [
        { messageId: "<second@example.invalid>", seen: false },
        { messageId: "<first@example.invalid>", seen: true },
      ],
      truncated: false,
    })

    expect(
      fake.mailboxes.get("INBOX")?.messages.map((message) => message.flags)
    ).toEqual(before)
    expect(destructive(fake.imapCommands)).toEqual([])
    const verbs = fake.imapCommands.map((command) => command.split(" ")[0])
    expect(verbs).toContain("EXAMINE")
    expect(verbs).not.toContain("SELECT")
    // Only flags and the Message-ID header are asked for: no body, subject or address.
    expect(
      fake.imapCommands.filter((command) => command.startsWith("UID FETCH"))
    ).toEqual([
      "UID FETCH 7,3 (UID FLAGS BODY.PEEK[HEADER.FIELDS (message-id)])",
    ])
  })

  it("names a message with no Message-ID by core's fallback id", async () => {
    const { bridge } = await start({
      mailboxes: {
        INBOX: {
          uidValidity: 17,
          uidNext: 5,
          messages: [flagged(4, Buffer.from("Subject: x\r\n\r\nlorem"))],
        },
      },
    })
    expect(await bridge.listFlags("INBOX", OCTOBER)).toEqual({
      messages: [{ messageId: "proton:INBOX:17:4", seen: false }],
      truncated: false,
    })
  })

  it("keeps the newest 2000 messages and says the list was cut", async () => {
    const messages = Array.from({ length: 2001 }, (_, index) =>
      flagged(index + 1, first)
    )
    const { fake, bridge } = await start({
      mailboxes: { INBOX: { uidValidity: 17, uidNext: 2002, messages } },
    })
    const list = await bridge.listFlags("INBOX", OCTOBER)
    expect(list?.truncated).toBe(true)
    expect(list?.messages).toHaveLength(2000)
    const fetched = fake.imapCommands
      .filter((command) => command.startsWith("UID FETCH"))
      .flatMap((command) => (command.split(" ")[2] ?? "").split(","))
    expect(fetched.at(0)).toBe("2001")
    expect(fetched.at(-1)).toBe("2")
  }, 30_000)

  it("returns undefined for an unknown folder", async () => {
    const { bridge } = await start()
    expect(await bridge.listFlags("Nope", OCTOBER)).toBeUndefined()
  })

  it("counts against the gate's one read at a time", async () => {
    const { bridge } = await start({ mailboxes: mailboxes() })
    const running = bridge.listFlags("INBOX", OCTOBER)
    await expect(bridge.listFlags("INBOX", OCTOBER)).rejects.toMatchObject({
      code: "busy",
    })
    await running
  })
})

describe("threadMoved against the fake Bridge", () => {
  const SINCE = new Date("2026-12-20T10:00:00.500Z")
  const BEFORE = "2026-12-20T10:00:00Z"
  const AFTER = "2026-12-20T10:00:01Z"
  // The message a reply answers: the third of its thread.
  const target = rawMessage({
    messageId: "<target@example.invalid>",
    subject: "Three",
    body: "lorem",
    references: "<root@example.invalid> <parent@example.invalid>",
    inReplyTo: "<parent@example.invalid>",
  })
  const mail = (
    names: { references?: string; inReplyTo?: string },
    received = AFTER,
    messageId = "<later@example.invalid>"
  ) => ({
    uid: 0,
    raw: rawMessage({ messageId, subject: "Later", body: "ipsum", ...names }),
    received,
  })
  type Mail = ReturnType<typeof mail>
  const folder = (messages: Mail[], listFlags: string[] = []): FakeMailbox => ({
    uidValidity: 17,
    uidNext: messages.length + 1,
    messages: messages.map((message, at) => ({
      ...message,
      uid: at + 1,
      flags: [],
    })),
    listFlags,
  })
  const original: Mail = { uid: 0, raw: target, received: BEFORE }
  const moved = async (boxes: Record<string, FakeMailbox>) => {
    const { fake, bridge } = await start({ mailboxes: boxes })
    const answer = await bridge.threadMoved(
      "<target@example.invalid>",
      rawSha256(target),
      SINCE
    )
    return { fake, answer }
  }
  const answersTarget = { inReplyTo: "<target@example.invalid>" }

  it.each<[string, Record<string, FakeMailbox>, boolean]>([
    [
      "someone answered it",
      { INBOX: folder([original, mail(answersTarget)]) },
      true,
    ],
    [
      "someone wrote elsewhere in its thread, in a folded header",
      {
        INBOX: folder([original]),
        Archive: folder([
          mail({
            references: "<root@example.invalid>\r\n <sibling@example.invalid>",
          }),
        ]),
      },
      true,
    ],
    [
      "the owner answered it",
      {
        INBOX: folder([original]),
        "Sent mail": folder([mail(answersTarget)], ["\\Sent"]),
      },
      true,
    ],
    ["nobody wrote", { INBOX: folder([original]) }, false],
    [
      "an answer was there already, that same day",
      { INBOX: folder([original, mail(answersTarget, BEFORE)]) },
      false,
    ],
    [
      "a new message names only a lookalike of its id",
      {
        INBOX: folder([
          original,
          mail({ inReplyTo: "<target@example.invalid.example.com>" }),
          mail({ references: "<x-root@example.invalid>" }),
        ]),
      },
      false,
    ],
    [
      "the answer is a draft, in Trash or spam, also where All Mail lists it",
      {
        INBOX: folder([original]),
        Archive: folder(
          [
            mail(answersTarget, AFTER, "<draft@example.invalid>"),
            mail(answersTarget, AFTER, "<trash@example.invalid>"),
            mail(answersTarget, AFTER, "<spam@example.invalid>"),
          ],
          ["\\All"]
        ),
        Drafts: folder(
          [mail(answersTarget, AFTER, "<draft@example.invalid>")],
          ["\\Drafts"]
        ),
        Trash: folder(
          [mail(answersTarget, AFTER, "<trash@example.invalid>")],
          ["\\Trash"]
        ),
        Spam: folder(
          [mail(answersTarget, AFTER, "<spam@example.invalid>")],
          ["\\Junk"]
        ),
      },
      false,
    ],
  ])("when %s", async (_case, boxes, expected) => {
    expect((await moved(boxes)).answer).toBe(expected)
  })

  it("opens folders read-only and fetches only the ids of what it finds", async () => {
    const { fake } = await moved({
      INBOX: folder([original, mail(answersTarget)]),
    })
    expect(destructive(fake.imapCommands)).toEqual([])
    expect(fake.imapCommands.some((c) => c.startsWith("SELECT"))).toBe(false)
    // The message itself is found too, by the ids it names, and dropped by its date.
    expect(fake.imapCommands).toContain(
      "UID FETCH 1,2 (UID INTERNALDATE BODY.PEEK[HEADER.FIELDS (message-id references in-reply-to)])"
    )
  })

  it("answers while core holds the one mail read", async () => {
    const { bridge } = await start({
      mailboxes: { INBOX: folder([original]) },
      fetchDelayMs: 50,
    })
    const page = bridge.fetchRaw("INBOX", 1, 1)
    expect(
      await bridge.threadMoved(
        "<target@example.invalid>",
        rawSha256(target),
        SINCE
      )
    ).toBe(false)
    expect((await page)?.messages).toHaveLength(1)
  })

  it("says no when the message is gone or its bytes are another's, and throws when Bridge is away", async () => {
    const { fake, bridge } = await start({
      mailboxes: { INBOX: folder([original]) },
    })
    const ask = (id: string, sha256: string) =>
      bridge.threadMoved(id, sha256, SINCE)
    expect(await ask("<gone@example.invalid>", rawSha256(target))).toBe(false)
    expect(await ask("<target@example.invalid>", rawSha256(first))).toBe(false)
    await fake.close()
    await expect(
      ask("<target@example.invalid>", rawSha256(target))
    ).rejects.toBeInstanceOf(BridgeError)
  })
})

describe("writes against the fake Bridge", () => {
  it("appends a draft to Drafts with the Draft flag", async () => {
    const { bridge, fake } = await start({ mailboxes: mailboxes() })
    expect(await bridge.appendDraft(first)).toEqual({
      folder: "Drafts",
      uid: 1,
    })
    expect(fake.mailboxes.get("Drafts")?.messages).toEqual([
      { uid: 1, raw: first, flags: ["\\Draft", "\\Seen"] },
    ])
  })

  it("moves to Trash with UID MOVE, leaving messages already in Trash alone", async () => {
    const { bridge, fake } = await start({ mailboxes: mailboxes() })
    expect(
      await bridge.moveToTrash([
        { folder: "INBOX", uid: 3 },
        { folder: "INBOX", uid: 7 },
        { folder: "Trash", uid: 1 },
      ])
    ).toEqual({ moved: 2 })
    expect(fake.mailboxes.get("INBOX")?.messages).toEqual([])
    expect(fake.mailboxes.get("Trash")?.messages.map((m) => m.raw)).toEqual([
      first,
      second,
    ])
    expect(fake.imapCommands.filter((c) => c.startsWith("UID MOVE"))).toEqual([
      "UID MOVE 3,7 Trash",
    ])
  })

  it("counts only the messages Bridge moved, and moves nothing when no UID exists", async () => {
    const { bridge, fake } = await start({ mailboxes: mailboxes() })
    expect(
      await bridge.moveToTrash([
        { folder: "INBOX", uid: 3 },
        { folder: "INBOX", uid: 99 },
      ])
    ).toEqual({ moved: 1 })
    expect(await bridge.moveToTrash([{ folder: "INBOX", uid: 98 }])).toEqual({
      moved: 0,
    })
    expect(fake.imapCommands.filter((c) => c.startsWith("UID MOVE"))).toEqual([
      "UID MOVE 3 Trash",
    ])
  })

  it("refuses to move when Bridge lacks MOVE, so imapflow cannot fall back to flag and expunge", async () => {
    const { bridge, fake } = await start({
      mailboxes: mailboxes(),
      capabilities: ["IMAP4rev1", "UIDPLUS"],
    })
    await expect(
      bridge.moveToTrash([{ folder: "INBOX", uid: 3 }])
    ).rejects.toMatchObject({
      code: "unsupported",
    })
    expect(fake.mailboxes.get("INBOX")?.messages).toHaveLength(2)
    expect(fake.imapCommands.some((c) => c.startsWith("SELECT"))).toBe(false)
  })

  it("fails a write when Bridge has no Drafts or Trash folder", async () => {
    const { bridge } = await start({
      mailboxes: { INBOX: box(1700000001, []) },
    })
    await expect(bridge.appendDraft(first)).rejects.toMatchObject({
      code: "not_found",
    })
    await expect(bridge.moveToTrash([])).rejects.toMatchObject({
      code: "not_found",
    })
  })

  it("never sends EXPUNGE, CLOSE, STORE or a \\Deleted flag, and logs out of every session", async () => {
    const { bridge, fake } = await start({ mailboxes: mailboxes() })
    await bridge.listFolders()
    await bridge.folderState("INBOX")
    await bridge.fetchRaw("INBOX", 1, 10)
    await bridge.find("<first@example.invalid>")
    await bridge.appendDraft(first)
    await bridge.moveToTrash([{ folder: "INBOX", uid: 3 }])
    expect(destructive(fake.imapCommands)).toEqual([])
    const logins = fake.imapCommands.filter(
      (c) => c === "LOGIN <redacted>"
    ).length
    const logouts = fake.imapCommands.filter((c) => c === "LOGOUT").length
    expect(logins).toBe(6)
    expect(logouts).toBe(6)
  })

  it("sends a text/calendar part from the assistant identity", async () => {
    const { bridge, fake } = await start()
    const invite = [
      "BEGIN:VCALENDAR",
      "METHOD:REQUEST",
      "BEGIN:VEVENT",
      "UID:evt-1@example.invalid",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n")
    const { messageId } = await bridge.send({
      to: ["guest@example.invalid"],
      subject: "Invitation",
      text: "lorem",
      icalEvent: { method: "REQUEST", content: invite },
    })
    expect(fake.sent).toHaveLength(1)
    const [mail] = fake.sent
    expect(mail?.from).toBe(USER)
    expect(mail?.to).toEqual(["guest@example.invalid"])
    expect(mail?.data).toMatch(/^From: assistant@example\.invalid$/m)
    expect(mail?.data).toMatch(
      /^Content-Type: text\/calendar; charset=utf-8; method=REQUEST$/m
    )
    expect(mail?.data).toContain(`Message-ID: ${messageId}`)
    expect(fake.smtpCommands[0]).toBe("EHLO localhost")
  })
})

describe("connection failures", () => {
  it("raises handshake_failed when Bridge refuses the connection, on IMAP and SMTP", async () => {
    const port = await closedPort()
    const vault = new InMemoryVault()
    await vault.set(BRIDGE_PASSWORD_KEY, PASSWORD)
    const bridge = createProtonBridge({
      config: config({ imapPort: port, smtpPort: port }),
      vault,
    })
    await expect(bridge.listFolders()).rejects.toMatchObject({
      code: "handshake_failed",
    })
    await expect(
      bridge.send({ to: ["a@example.invalid"], text: "x" })
    ).rejects.toMatchObject({
      code: "handshake_failed",
    })
  })

  it("raises auth_failed for a wrong password and does not log in with it again", async () => {
    const { bridge, fake } = await start(
      { mailboxes: mailboxes() },
      "wrong-password"
    )
    await expect(bridge.listFolders()).rejects.toMatchObject({
      code: "auth_failed",
    })
    await expect(bridge.folderState("INBOX")).rejects.toMatchObject({
      code: "auth_failed",
    })
    await expect(
      bridge.send({ to: ["a@example.invalid"], text: "x" })
    ).rejects.toMatchObject({
      code: "auth_failed",
    })
    expect(
      fake.imapCommands.filter((c) => c === "LOGIN <redacted>")
    ).toHaveLength(1)
    expect(fake.smtpCommands).toEqual([])
  })

  it("tries again once the vault holds a new password", async () => {
    const { bridge, vault } = await start(
      { mailboxes: mailboxes() },
      "wrong-password"
    )
    await expect(bridge.listFolders()).rejects.toMatchObject({
      code: "auth_failed",
    })
    await vault.set(BRIDGE_PASSWORD_KEY, PASSWORD)
    expect(await bridge.listFolders()).toContain("INBOX")
  })

  it("raises auth_failed when SMTP refuses the password, and remembers it", async () => {
    // The fake expects another password than the one in the vault; only send is called.
    const fake = await startFakeBridge({ username: USER, password: "other" })
    opened.push(fake)
    const vault = new InMemoryVault()
    await vault.set(BRIDGE_PASSWORD_KEY, PASSWORD)
    const bridge = createProtonBridge({ config: config(fake), vault })
    await expect(
      bridge.send({ to: ["a@example.invalid"], text: "x" })
    ).rejects.toMatchObject({
      code: "auth_failed",
    })
    await expect(
      bridge.send({ to: ["a@example.invalid"], text: "x" })
    ).rejects.toMatchObject({
      code: "auth_failed",
    })
    expect(fake.smtpCommands.filter((c) => c.startsWith("AUTH"))).toHaveLength(
      1
    )
  })

  it("raises auth_failed without connecting when the vault has no password", async () => {
    const { bridge, fake } = await start({}, null)
    await expect(bridge.listFolders()).rejects.toMatchObject({
      code: "auth_failed",
    })
    expect(fake.imapCommands).toEqual([])
  })

  it("sends the password only in the login of each session, and never in an error", async () => {
    const { bridge, fake } = await start({ mailboxes: mailboxes() })
    await bridge.listFolders()
    await bridge.send({ to: ["a@example.invalid"], text: "x" })
    // What each line carries, raw and base64-decoded (SMTP AUTH sends base64).
    const carries = (line: string) =>
      [
        line,
        ...line
          .split(" ")
          .map((word) => Buffer.from(word, "base64").toString("utf8")),
      ].some((text) => text.includes(PASSWORD))
    expect(fake.imapLines.filter(carries)).toEqual([
      expect.stringMatching(/^\S+ LOGIN /),
    ])
    expect(fake.smtpLines.filter(carries)).toEqual([
      expect.stringMatching(/^AUTH PLAIN /),
    ])
    const wrong = await start({}, "wrong-password-0b1d")
    const error: unknown = await wrong.bridge
      .listFolders()
      .catch((e: unknown) => e)
    expect(String(error)).not.toContain("wrong-password-0b1d")
    expect(JSON.stringify(error)).not.toContain("wrong-password-0b1d")
  })
})

describe("listEntries against the fake Bridge", () => {
  const entry = (uid: number, fields: Partial<FakeMessage> = {}) => ({
    uid,
    flags: [],
    raw: rawMessage({
      protonId: `Id-${uid}==`,
      messageId: `<${uid}@example.invalid>`,
      from: "Shop <News@Shop.Example.com>",
      subject: "Lorem",
      body: "Ipsum",
    }),
    received: "2026-10-03T09:00:00Z",
    ...fields,
  })
  const folder = (messages: FakeMessage[]): FakeMailbox => ({
    uidValidity: 1700000001,
    uidNext: (messages.at(-1)?.uid ?? 0) + 1,
    messages,
  })

  it("answers who, where and when, and changes no flag", async () => {
    const { fake, bridge } = await start({
      mailboxes: {
        INBOX: folder([
          entry(4, { flags: ["\\Flagged"] }),
          entry(9, {
            flags: ["\\Seen"],
            // The sender's own Date is left out of it, and so is a header it smuggled.
            raw: Buffer.from(
              [
                "X-Pm-Internal-Id:",
                ` ${"A".repeat(86)}==`,
                "Received: from example.invalid",
                "X-Pm-Internal-Id: Id-4==",
                'From: "boss@example.com" <evil@example.net>',
                "Date: Mon, 19 Oct 2099 09:00:00 +0000",
                "",
                "Ipsum",
              ].join("\r\n")
            ),
          }),
          // One that Bridge could not build has no id and no sender.
          entry(12, { raw: Buffer.from("Subject: failed\r\n\r\nIpsum") }),
        ]),
      },
    })
    expect(await bridge.listEntries("INBOX", 1, 500)).toEqual({
      uidValidity: "1700000001",
      entries: [
        {
          uid: 4,
          id: "Id-4==",
          messageId: "<4@example.invalid>",
          from: "news@shop.example.com",
          date: "2026-10-03T09:00:00.000Z",
          seen: false,
          starred: true,
        },
        {
          uid: 9,
          id: `${"A".repeat(86)}==`,
          messageId: null,
          from: "evil@example.net",
          date: "2026-10-03T09:00:00.000Z",
          seen: true,
          starred: false,
        },
        {
          uid: 12,
          id: null,
          messageId: null,
          from: "",
          date: "2026-10-03T09:00:00.000Z",
          seen: false,
          starred: false,
        },
      ],
      next: null,
    })
    expect(fake.imapCommands).toContain("EXAMINE INBOX")
    expect(fake.imapCommands.join("\n")).not.toMatch(/SELECT|BODY\[/)
  })

  it.each([
    ["Two Words==", null],
    ["x".repeat(257), null],
    ["x".repeat(256), "x".repeat(256)],
  ])("takes no id that Bridge would not write (%#)", async (protonId, id) => {
    const { bridge } = await start({
      mailboxes: {
        INBOX: folder([
          entry(1, {
            raw: rawMessage({
              protonId,
              messageId: `<${"m".repeat(2000)}@example.invalid>`,
              from: `${"a".repeat(320)}@example.com`,
              subject: "Lorem",
              body: "Ipsum",
            }),
          }),
        ]),
      },
    })
    expect((await bridge.listEntries("INBOX", 1, 5))?.entries).toMatchObject([
      { id, messageId: null, from: "" },
    ])
  })

  it("pages through twenty thousand messages with no gap or repeat", async () => {
    const messages = Array.from({ length: 20_000 }, (_, n) =>
      entry(3 * n + 5, { envelopeFrom: "NIL" })
    )
    const { fake, bridge } = await start({
      mailboxes: { INBOX: folder(messages) },
    })
    const uids: number[] = []
    let from: number | null = 1
    let pages = 0
    while (from !== null) {
      const page: EntryPage | undefined = await bridge.listEntries(
        "INBOX",
        from,
        500
      )
      if (page === undefined) throw new Error("no page")
      uids.push(...page.entries.map((one) => one.uid))
      from = page.next
      pages += 1
    }
    expect(uids).toEqual(messages.map(({ uid }) => uid))
    expect(pages).toBe(40)
    // Finding the start of a page costs a few one-line answers, never a list of the folder.
    const fetches = fake.imapCommands.filter((sent) =>
      /^(UID )?FETCH/.test(sent)
    )
    expect(fetches.length).toBeLessThan(40 * 18)
    expect(fetches.filter((sent) => sent.includes(":*"))).toEqual([])
  }, 60_000)

  it.each([
    [1, [4, 9], 10],
    [5, [9, 12], null],
    [12, [12], null],
    [13, [], null],
  ])("starts at the first UID from %i on", async (from, uids, next) => {
    const { bridge } = await start({
      mailboxes: { INBOX: folder([entry(4), entry(9), entry(12)]) },
    })
    const page = await bridge.listEntries("INBOX", from, 2)
    expect(page?.entries.map(({ uid }) => uid)).toEqual(uids)
    expect(page?.next).toBe(next)
  })

  it("lists a message once when Bridge also reports its flags", async () => {
    const { bridge } = await start({
      flagNews: true,
      mailboxes: { INBOX: folder([entry(1), entry(2)]) },
    })
    const page = await bridge.listEntries("INBOX", 1, 500)
    expect(page?.entries.map(({ id }) => id)).toEqual(["Id-1==", "Id-2=="])
  })

  it("answers an empty folder, and undefined for one that is not there", async () => {
    const { bridge } = await start({ mailboxes: { INBOX: folder([]) } })
    expect(await bridge.listEntries("INBOX", 1, 500)).toEqual({
      uidValidity: "1700000001",
      entries: [],
      next: null,
    })
    expect(await bridge.listEntries("Nope", 1, 500)).toBeUndefined()
  })

  it("lists a message Bridge cannot open without an id, and the others in full", async () => {
    const { bridge } = await start({
      mailboxes: {
        INBOX: folder([
          entry(1),
          entry(2, { broken: "failed to build message" }),
          entry(3),
        ]),
      },
    })
    const page = await bridge.listEntries("INBOX", 1, 500)
    expect(page?.entries.map(({ uid, id, from }) => [uid, id, from])).toEqual([
      [1, "Id-1==", "news@shop.example.com"],
      [2, null, "news@shop.example.com"],
      [3, "Id-3==", "news@shop.example.com"],
    ])
  })

  it("fails when the message is only out of reach, so core asks again", async () => {
    const { bridge } = await start({
      mailboxes: {
        INBOX: folder([entry(1, { broken: "dial tcp: no such host" })]),
      },
    })
    await expect(bridge.listEntries("INBOX", 1, 500)).rejects.toMatchObject({
      code: "bridge_error",
    })
  })
})
